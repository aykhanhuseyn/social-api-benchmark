package bench.social.config;

import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Small pool of platform threads for CPU-heavy work (bcrypt, image decode/encode, PDF).
 *
 * <p>Virtual threads are not preempted. A 70 ms bcrypt on a virtual thread would hold one of
 * the two carrier threads and stall every other request. The calling virtual thread parks on
 * the future (it does not hold a carrier) and the OS time-slices the CPU work.
 *
 * <p>Overload: the queue is unbounded on purpose, like the other implementations (Go goroutines,
 * Bun / libuv thread pool). A queued task only holds references to data its request already holds
 * (password bytes, an upload limited by {@code Uploads}, a post list), so the queue adds no memory
 * of its own; the number of waiting tasks is bounded by the number of open requests. A full,
 * bounded queue would only turn latency into errors. No task submits work to this pool, and no
 * caller holds a DB connection or transaction while it waits, so there is no deadlock or pool
 * starvation.
 */
public final class CpuPool implements AutoCloseable {

    private final ExecutorService executor;

    public CpuPool(int threads) {
        AtomicInteger n = new AtomicInteger();
        this.executor = Executors.newFixedThreadPool(threads, r -> {
            Thread t = new Thread(r, "cpu-" + n.incrementAndGet());
            t.setDaemon(true);
            return t;
        });
    }

    public <T> T call(Callable<T> task) {
        Future<T> f = executor.submit(task);
        try {
            return f.get();
        } catch (InterruptedException e) {
            f.cancel(true);
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        } catch (ExecutionException e) {
            Throwable c = e.getCause();
            if (c instanceof RuntimeException re) {
                throw re;
            }
            if (c instanceof Error err) {
                throw err;
            }
            throw new IllegalStateException(c);
        }
    }

    @Override
    public void close() {
        executor.shutdownNow();
    }
}
