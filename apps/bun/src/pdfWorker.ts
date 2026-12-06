/** Worker thread that renders export PDFs, so pdfkit's synchronous layout does not block the event loop. */
import { buildExportPdf, type PdfJob, type PdfResult } from "./pdf.ts";

declare const self: Worker;

self.onmessage = async (e: MessageEvent<PdfJob>) => {
  const job = e.data;
  try {
    const pdf = await buildExportPdf(job.user, job.posts, job.generatedAt);
    const bytes = new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength).slice();
    const msg: PdfResult = { id: job.id, ok: true, pdf: bytes };
    self.postMessage(msg, [bytes.buffer]);
  } catch (err) {
    const msg: PdfResult = { id: job.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    self.postMessage(msg);
  }
};
