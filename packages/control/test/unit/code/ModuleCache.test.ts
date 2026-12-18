import assert from "node:assert/strict";
import test from "node:test";

import { QuickJsModuleCache } from "../../../src/code/runtime/ModuleCache.ts";

test("QuickJS keeps a small warm module and retires oversized memory only after all leases drain", async () => {
    const cache = new QuickJsModuleCache();
    const first = await cache.acquire();
    const initialBytes = first.module.getWasmMemory().buffer.byteLength;
    first.release();
    const large = await cache.acquire();
    const concurrent = await cache.acquire();
    try {
        assert.equal(large.module, first.module);
        assert.equal(concurrent.module, large.module);
        const runtime = large.module.newRuntime();
        try {
            runtime.setMemoryLimit(64 * 1024 * 1024);
            const vm = runtime.newContext();
            try {
                const value = vm.unwrapResult(
                    vm.evalCode(
                        "(() => { const bytes = new Uint8Array(40 * 1024 * 1024); bytes.fill(1); return bytes.length; })()",
                    ),
                );
                try {
                    assert.equal(vm.getNumber(value), 40 * 1024 * 1024);
                } finally {
                    value.dispose();
                }
            } finally {
                vm.dispose();
            }
        } finally {
            runtime.dispose();
        }
        assert.ok(large.module.getWasmMemory().buffer.byteLength > initialBytes * 2);
        large.release();
        const additional = await cache.acquire();
        try {
            assert.equal(additional.module, concurrent.module);
        } finally {
            additional.release();
        }
    } finally {
        large.release();
        concurrent.release();
    }
    const next = await cache.acquire();
    try {
        assert.notEqual(next.module, large.module);
        assert.equal(next.module.getWasmMemory().buffer.byteLength, initialBytes);
    } finally {
        next.release();
    }
});

test("QuickJS immediately detaches a failed-cleanup generation for new callers while letting existing borrowers finish", async () => {
    const cache = new QuickJsModuleCache();
    const first = await cache.acquire();
    const second = await cache.acquire();
    try {
        first.release(true);
        const third = await cache.acquire();
        try {
            assert.notEqual(third.module, first.module);
            assert.equal(second.module, first.module);
        } finally {
            third.release();
        }
    } finally {
        first.release();
        second.release();
    }
    const next = await cache.acquire();
    try {
        assert.notEqual(next.module, first.module);
    } finally {
        next.release();
    }
});
