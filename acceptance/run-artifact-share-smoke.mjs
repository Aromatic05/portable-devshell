import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcceptanceFixture, runCli } from "./AcceptanceSupport.mjs";

const fixture = await createAcceptanceFixture();
const instance = "aromatic-pc";
const cli = (args) => runCli(args, fixture.env);
const artifact = (args) => JSON.parse(cli(["artifact", ...args]).stdout);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
    cli(["start"]);
    cli(["instance", "start", instance]);
    const expected = await readFile(join(fixture.workspace, "README.md"));
    const share = artifact(["share", instance, "path:./README.md", "--workspace", fixture.workspace,
        "--expires-in", "600", "--max-downloads", "2"]);
    const current = () => {
        const shares = artifact(["shares"]);
        assert.equal(shares.length, 1, "retrieving a URL must never create another Share");
        assert.equal(shares[0].shareId, share.shareId);
        assert.equal(shares[0].url, "[redacted]");
        return shares[0];
    };
    const waitForCount = async (count) => {
        const deadline = Date.now() + 10_000;
        do {
            const record = current();
            if (record.downloadCount === count) return record;
            assert.ok(record.downloadCount < count, "download quota was overcounted");
            await delay(100);
        } while (Date.now() < deadline);
        assert.fail("download count did not reach " + count);
    };
    const get = async (url, status, bytes, headers = {}) => {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
        assert.equal(response.status, status);
        const received = Buffer.from(await response.arrayBuffer());
        if (bytes !== undefined) assert.deepEqual(received, bytes);
    };
    const reveal = () => artifact(["share-url", share.shareId]);

    assert.deepEqual(reveal(), { shareId: share.shareId, url: share.url });
    assert.deepEqual(reveal(), { shareId: share.shareId, url: share.url });
    assert.equal(current().downloadCount, 0);
    const head = await fetch(share.url, { method: "HEAD", signal: AbortSignal.timeout(10_000) });
    assert.equal(head.status, 200);
    await get(share.url, 416, undefined, { Range: "bytes=" + (expected.length + 1) + "-" });
    await get(share.url, 206, expected.subarray(0, 3), { Range: "bytes=0-2" });
    assert.equal(current().downloadCount, 0);
    await get(share.url, 206, expected.subarray(3), { Range: "bytes=3-" });
    assert.equal((await waitForCount(1)).state, "active");

    cli(["instance", "stop", instance]);
    cli(["stop"]);
    cli(["start"]);
    cli(["instance", "start", instance]);
    assert.equal(current().downloadCount, 1);
    const recovered = reveal();
    assert.deepEqual(recovered, { shareId: share.shareId, url: share.url });
    await get(recovered.url, 200, expected);
    assert.equal((await waitForCount(2)).state, "exhausted");
    await get(share.url, 410);
    assert.notEqual(runCli(["artifact", "share-url", share.shareId], fixture.env,
        { allowFailure: true }).status, 0);
    assert.equal(current().downloadCount, 2);
    console.log("Artifact Share: existing URL, redacted listing, Range accounting, durable restart, and exhaustion verified against real Control and Worker.");
} finally {
    await fixture.cleanup();
}
