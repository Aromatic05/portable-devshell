import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { WarmProcessPool, type WarmProcessHandle } from "../src/index.js";

class FakeWarmHandle implements WarmProcessHandle {
    readonly id: string;
    alive = true;
    closedCount = 0;
    throwOnClose = false;

    constructor(id: string) {
        this.id = id;
    }

    isAlive(): boolean {
        return this.alive;
    }

    async close(): Promise<void> {
        this.closedCount += 1;
        this.alive = false;
        if (this.throwOnClose) {
            throw new Error(`close failed for ${this.id}`);
        }
    }
}

describe("WarmProcessPool", () => {
    it("hits on matching live fingerprint and grants exclusive ownership on take", async () => {
        const pool = new WarmProcessPool<FakeWarmHandle>({ idleTtlMs: 5_000, maxSize: 4 });
        const h1 = new FakeWarmHandle("h1");

        pool.release("thread-1", "fp-a", h1);
        assert.equal(pool.size, 1);

        const taken = pool.take("thread-1", "fp-a");
        assert.equal(taken, h1);
        assert.equal(pool.size, 0);

        // Second take while checked out misses
        assert.equal(pool.take("thread-1", "fp-a"), undefined);
        assert.equal(h1.closedCount, 0);

        await pool.disposeAll();
    });

    it("evicts and closes stale handle on fingerprint mismatch", async () => {
        const pool = new WarmProcessPool<FakeWarmHandle>({ idleTtlMs: 5_000 });
        const h1 = new FakeWarmHandle("h1");

        pool.release("thread-1", "fp-old", h1);
        const taken = pool.take("thread-1", "fp-new");

        assert.equal(taken, undefined);
        assert.equal(pool.size, 0);
        assert.equal(h1.closedCount, 1);

        await pool.disposeAll();
    });

    it("evicts and closes dead handles on take and immediately closes dead handles on release", async () => {
        const pool = new WarmProcessPool<FakeWarmHandle>({ idleTtlMs: 5_000 });
        const h1 = new FakeWarmHandle("h1");
        pool.release("thread-1", "fp-a", h1);
        h1.alive = false;

        assert.equal(pool.take("thread-1", "fp-a"), undefined);
        assert.equal(pool.size, 0);
        assert.equal(h1.closedCount, 1);

        const h2 = new FakeWarmHandle("h2");
        h2.alive = false;
        pool.release("thread-2", "fp-b", h2);
        assert.equal(pool.size, 0);
        assert.equal(h2.closedCount, 1);

        await pool.disposeAll();
    });

    it("expires idle handles after idleTtlMs", async () => {
        const pool = new WarmProcessPool<FakeWarmHandle>({ idleTtlMs: 25 });
        const h1 = new FakeWarmHandle("h1");

        pool.release("thread-1", "fp-a", h1);
        assert.equal(pool.size, 1);

        await new Promise((resolve) => setTimeout(resolve, 60));

        assert.equal(pool.size, 0);
        assert.equal(h1.closedCount, 1);
        assert.equal(pool.take("thread-1", "fp-a"), undefined);

        await pool.disposeAll();
    });

    it("evicts the oldest idle handle (LRU) when exceeding maxSize", async () => {
        const pool = new WarmProcessPool<FakeWarmHandle>({ idleTtlMs: 5_000, maxSize: 2 });
        const h1 = new FakeWarmHandle("h1");
        const h2 = new FakeWarmHandle("h2");
        const h3 = new FakeWarmHandle("h3");

        pool.release("k1", "fp", h1);
        pool.release("k2", "fp", h2);
        // Touch k1 (take + release) so k2 becomes the oldest idle handle
        assert.equal(pool.take("k1", "fp"), h1);
        pool.release("k1", "fp", h1);

        pool.release("k3", "fp", h3);

        assert.equal(pool.size, 2);
        assert.equal(h2.closedCount, 1);
        assert.equal(h1.closedCount, 0);
        assert.equal(h3.closedCount, 0);
        assert.equal(pool.take("k2", "fp"), undefined);
        assert.equal(pool.take("k1", "fp"), h1);
        assert.equal(pool.take("k3", "fp"), h3);

        await pool.disposeAll();
    });

    it("supports explicit evict and disposeAll cleanly even when close throws", async () => {
        const pool = new WarmProcessPool<FakeWarmHandle>({ idleTtlMs: 5_000 });
        const h1 = new FakeWarmHandle("h1");
        const h2 = new FakeWarmHandle("h2");
        const h3 = new FakeWarmHandle("h3");
        h2.throwOnClose = true;

        pool.release("k1", "fp", h1);
        pool.release("k2", "fp", h2);
        pool.release("k3", "fp", h3);

        await pool.evict("k1");
        assert.equal(h1.closedCount, 1);
        assert.equal(pool.size, 2);

        await assert.doesNotReject(async () => pool.disposeAll());
        assert.equal(pool.size, 0);
        assert.equal(h2.closedCount, 1);
        assert.equal(h3.closedCount, 1);

        // Releasing after disposeAll closes immediately instead of pooling
        const h4 = new FakeWarmHandle("h4");
        pool.release("k4", "fp", h4);
        assert.equal(pool.size, 0);
        assert.equal(h4.closedCount, 1);
    });
});
