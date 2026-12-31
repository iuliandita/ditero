package io.ditero.app;

import java.io.InterruptedIOException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/** One outstanding page delivery. Only the socket reader waits for credit. */
final class NativeSocketFlow {
    private static final AtomicLong SEQUENCE = new AtomicLong();
    // Close before Zero's downstream send deadline (see zero-protocol-pin.test.ts).
    static final long PAGE_DELIVERY_TIMEOUT_MS = 8000;
    private final long waitNanos;
    private long outstanding;
    private boolean stopped;

    NativeSocketFlow() {
        this(PAGE_DELIVERY_TIMEOUT_MS);
    }

    NativeSocketFlow(long waitMillis) {
        waitNanos = TimeUnit.MILLISECONDS.toNanos(waitMillis);
    }

    synchronized long sent() {
        outstanding = SEQUENCE.incrementAndGet();
        return outstanding;
    }

    synchronized void acknowledge(long sequence) {
        if (sequence == outstanding) {
            outstanding = 0;
            notifyAll();
        }
    }

    synchronized void stop() {
        stopped = true;
        notifyAll();
    }

    synchronized void awaitCredit() throws InterruptedIOException {
        long deadline = System.nanoTime() + waitNanos;
        while (!stopped && outstanding != 0) {
            long remaining = deadline - System.nanoTime();
            if (remaining <= 0) throw new Stalled();
            try {
                TimeUnit.NANOSECONDS.timedWait(this, remaining);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new InterruptedIOException("socket reader interrupted");
            }
        }
    }

    static final class Stalled extends InterruptedIOException {
        Stalled() {
            super("page delivery stalled");
        }
    }
}
