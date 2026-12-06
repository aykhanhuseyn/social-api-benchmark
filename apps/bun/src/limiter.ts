/**
 * Admission control for CPU- and memory-heavy work (image rendering, uploads, PDF export).
 *
 * Without it, overload builds an unbounded backlog: every request that waits for a sharp/libvips
 * thread holds its pixel buffers, the process reaches the container memory limit (1 GiB, no swap),
 * the kernel thrashes on page reclaim and the whole process (even /health) stops answering.
 * A Limiter bounds the work in progress (`maxActive`) and the queue in front of it (`maxQueue`
 * entries, at most `maxWaitMs` each). A request that cannot be admitted gets a fast 503; a request
 * whose client has gone (`req.signal`) leaves the queue and its work is never started.
 */
import { HttpError } from "./http.ts";

interface Waiter {
  /** false once granted, timed out or aborted. */
  live: boolean;
  grant: () => void;
}

const busy = (): HttpError => new HttpError("unavailable", "server busy, try again later");

export class Limiter {
  private active = 0;
  private queued = 0;
  /** FIFO, consumed from `head`; dead entries are skipped and the array is trimmed as it drains. */
  private queue: Waiter[] = [];
  private head = 0;

  constructor(
    readonly maxActive: number,
    readonly maxQueue: number,
    readonly maxWaitMs: number,
  ) {}

  /** Runs `fn` when a slot is free. Throws 503 `unavailable` when the queue is full or the wait times out. */
  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw busy();
    if (this.active < this.maxActive && this.queued === 0) this.active++;
    else await this.enqueue(signal);
    try {
      // The client may have left while we waited: do not start work that nobody will read.
      if (signal.aborted) throw busy();
      return await fn();
    } finally {
      this.release();
    }
  }

  private enqueue(signal: AbortSignal): Promise<void> {
    if (this.queued >= this.maxQueue) return Promise.reject(busy());
    return new Promise<void>((resolve, reject) => {
      const leave = (): void => {
        if (!w.live) return;
        w.live = false;
        this.queued--;
        clearTimeout(timer);
        signal.removeEventListener("abort", leave);
        reject(busy());
      };
      const w: Waiter = {
        live: true,
        grant: () => {
          w.live = false;
          clearTimeout(timer);
          signal.removeEventListener("abort", leave);
          resolve();
        },
      };
      const timer = setTimeout(leave, this.maxWaitMs);
      signal.addEventListener("abort", leave, { once: true });
      this.queue.push(w);
      this.queued++;
    });
  }

  private release(): void {
    while (this.head < this.queue.length) {
      const w = this.queue[this.head++]!;
      if (!w.live) continue;
      this.queued--;
      this.trim();
      w.grant(); // the slot passes to this waiter; `active` is unchanged
      return;
    }
    this.trim();
    this.active--;
  }

  private trim(): void {
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    } else if (this.head >= 1024) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }
}

// Per worker process (2 workers on 2 vCPU). Queued requests hold almost no memory (their bodies
// stay in the socket); active ones hold pixel buffers / upload bodies, so `maxActive` bounds memory.

/** Identicon and activity chart: DB lookup + PNG encode on the sharp thread pool. */
export const renderLimiter = new Limiter(8, 256, 2000);
/** Media and avatar uploads: body (<= 5 MiB) + decode/resize + S3 put. The body is read only after admission. */
export const uploadLimiter = new Limiter(8, 64, 5000);
/** PDF export: data queries + layout on the single PDF worker thread. */
export const pdfLimiter = new Limiter(2, 64, 3000);
