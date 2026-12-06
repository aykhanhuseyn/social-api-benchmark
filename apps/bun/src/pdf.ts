/** PDF export (SPEC §7.5) with pdfkit and the built-in Helvetica font. */
import PDFDocument from "pdfkit";

export interface ExportUser {
  username: string;
  display_name: string;
  bio: string;
  follower_count: number;
  following_count: number;
  post_count: number;
}

export interface ExportPost {
  body: string;
  created_at: Date;
  like_count: number;
  comment_count: number;
}

/** Helvetica (WinAnsi) covers Latin-1 only: replace every other code point with '?'. */
function latin1(s: string): string {
  return s.replace(/[^\u0000-ÿ]/gu, "?");
}

export function buildExportPdf(user: ExportUser, posts: ExportPost[], generatedAt: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 50, bottom: 50, left: 50, right: 50 },
      info: { Title: latin1(`Social export: @${user.username}`), Producer: "social-bun", Creator: "social-bun" },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const width = doc.page.width - 100;
    doc.font("Helvetica").fillColor("black");
    doc.fontSize(18).text(latin1(`Social export: @${user.username}`), { width });
    doc.moveDown(0.5);
    doc.fontSize(11);
    for (const line of [
      `Display name: ${user.display_name}`,
      `Bio: ${user.bio}`,
      `Followers: ${user.follower_count}`,
      `Following: ${user.following_count}`,
      `Posts: ${user.post_count}`,
      `Generated: ${generatedAt}`,
    ]) {
      doc.text(latin1(line), { width });
    }
    doc.moveDown(1);
    doc.fontSize(14).text("Recent posts", { width });
    doc.moveDown(0.5);
    for (const p of posts) {
      const ts = p.created_at.toISOString();
      const meta = `${ts.slice(0, 10)} ${ts.slice(11, 16)} UTC · ${p.like_count} likes · ${p.comment_count} comments`;
      doc.fontSize(9).fillColor("#6b7280").text(meta, { width });
      doc.fontSize(11).fillColor("black").text(latin1(p.body), { width });
      doc.moveDown(0.5);
    }
    doc.end();
  });
}

// ------------------------------------------------------------------ worker thread offload

export interface PdfJob {
  id: number;
  user: ExportUser;
  posts: ExportPost[];
  generatedAt: string;
}

export type PdfResult = { id: number; ok: true; pdf: Uint8Array } | { id: number; ok: false; error: string };

interface Pending {
  resolve: (b: Uint8Array) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A job that is not done in this time means the thread is stuck: it is replaced. */
const JOB_TIMEOUT_MS = 30_000;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

/** Terminates the current thread and fails every queued job (a new thread starts on the next job). */
function resetWorker(err: Error): void {
  const w = worker;
  worker = null;
  if (w !== null) w.terminate();
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

function getWorker(): Worker {
  if (worker !== null) return worker;
  const w = new Worker(new URL("./pdfWorker.ts", import.meta.url).href);
  w.onmessage = (e: MessageEvent<PdfResult>) => {
    const r = e.data;
    const p = pending.get(r.id);
    if (p === undefined) return;
    pending.delete(r.id);
    clearTimeout(p.timer);
    if (r.ok) p.resolve(r.pdf);
    else p.reject(new Error(`pdf render failed: ${r.error}`));
  };
  w.onerror = (e: ErrorEvent) => {
    if (worker === w) resetWorker(new Error(`pdf worker crashed: ${e.message}`));
  };
  w.onmessageerror = () => {
    if (worker === w) resetWorker(new Error("pdf worker message could not be decoded"));
  };
  w.unref();
  worker = w;
  return w;
}

/** Renders the export PDF on a worker thread (one per process, jobs are queued). */
export function renderExportPdf(user: ExportUser, posts: ExportPost[], generatedAt: string): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => resetWorker(new Error("pdf render timed out")), JOB_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    const job: PdfJob = { id, user, posts, generatedAt };
    getWorker().postMessage(job);
  });
}
