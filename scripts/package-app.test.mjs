import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { sha256File } from "./sha256-file.mjs";

const script = fileURLToPath(new URL("./package-app.mjs", import.meta.url));

test("application packaging rejects a target other than the native host", () => {
    const host = `${process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
    const target = host === "linux-x64" ? "linux-arm64" : "linux-x64";
    const result = spawnSync(process.execPath, [script, "--target", target], {
        encoding: "utf8",
    });

    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.includes(target), true);
    assert.equal(result.stderr.includes(host), true);
});

test("application archive checksum matches a one-shot digest across read chunks", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "devshell-checksum-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const archive = join(directory, "app.tar.gz");
    const bytes = Buffer.alloc(512 * 1024 + 13);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;

    await writeFile(archive, bytes);

    const expected = createHash("sha256").update(bytes).digest("hex");
    assert.equal(await sha256File(archive), expected);
    await assert.rejects(sha256File(join(directory, "missing.tar.gz")), {
        code: "ENOENT",
    });
});
