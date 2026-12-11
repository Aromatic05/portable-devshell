import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import {
    chmod,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { createGzip, gzipSync } from "node:zlib";

import {
    ensureExtractedPiWebStandalone,
    extractTarGzArchive,
} from "../../src/provider/pi/render/PiWebArchive.ts";
const { createDeterministicTarGz } = (await import(
    new URL("../../../../scripts/package-agent.mjs", import.meta.url).href,
)) as {
    createDeterministicTarGz(
        sourceDir: string,
        outputFile: string,
    ): Promise<void>;
};

const TAR_BLOCK_SIZE = 512;

function buildRawTarHeader(options: {
    checksumOverride?: number;
    mode?: number;
    name: string;
    prefix?: string;
    size?: number;
    typeflag: string;
}): Buffer {
    const header = Buffer.alloc(TAR_BLOCK_SIZE);
    header.write(options.name, 0, Math.min(100, Buffer.byteLength(options.name)), "utf8");
    const mode = options.mode ?? (options.typeflag === "5" ? 0o755 : 0o644);
    header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    const size = options.size ?? 0;
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(options.typeflag, 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (options.prefix) {
        header.write(
            options.prefix,
            345,
            Math.min(155, Buffer.byteLength(options.prefix)),
            "utf8",
        );
    }

    let sum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
        sum += header[i]!;
    }
    const finalChecksum = options.checksumOverride ?? sum;
    header.write(`${finalChecksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return header;
}

function padTarPayload(data: Buffer): Buffer {
    const remainder = data.length % TAR_BLOCK_SIZE;
    if (remainder === 0) return data;
    return Buffer.concat([data, Buffer.alloc(TAR_BLOCK_SIZE - remainder)]);
}

function buildTarGz(
    entries: Array<{
        checksumOverride?: number;
        data?: Buffer;
        mode?: number;
        name: string;
        prefix?: string;
        sizeOverride?: number;
        typeflag: string;
    }>,
): Buffer {
    const chunks: Buffer[] = [];
    for (const entry of entries) {
        const data = entry.data ?? Buffer.alloc(0);
        chunks.push(
            buildRawTarHeader({
                checksumOverride: entry.checksumOverride,
                mode: entry.mode,
                name: entry.name,
                prefix: entry.prefix,
                size: entry.sizeOverride ?? data.length,
                typeflag: entry.typeflag,
            }),
        );
        if (data.length > 0) {
            chunks.push(padTarPayload(data));
        }
    }
    chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2));
    return gzipSync(Buffer.concat(chunks));
}

test("PiWebArchive does not import node:child_process (sandbox-safe)", async () => {
    const sourcePath = fileURLToPath(
        new URL("../../src/provider/pi/render/PiWebArchive.ts", import.meta.url),
    );
    const source = await readFile(sourcePath, "utf8");
    assert.equal(source.includes("child_process"), false);
});

test("createDeterministicTarGz and extractTarGzArchive round-trip long >120-char paths, nested node_modules, UTF-8 names, and executable bits", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-archive-rt-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const sourceDir = join(root, "source");
    const longDir = join(
        sourceDir,
        "node_modules",
        "@earendil-works",
        "very-long-package-segment-alpha",
        "deeply-nested-subdirectory-beta",
        "another-segment-gamma-0123456789",
    );
    const longFile = join(
        longDir,
        "extremely-long-module-filename-exceeding-120-characters-in-total.mjs",
    );
    const sdkFile = join(
        sourceDir,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "index.js",
    );
    const wasmFile = join(
        sourceDir,
        "node_modules",
        "quickjs-wasi",
        "quickjs.wasm",
    );
    const execScript = join(sourceDir, "bin", "run-helper.sh");
    const utf8File = join(sourceDir, "assets", "café-图标.txt");

    await mkdir(longDir, { recursive: true });
    await mkdir(
        join(sourceDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist"),
        { recursive: true },
    );
    await mkdir(join(sourceDir, "node_modules", "quickjs-wasi"), {
        recursive: true,
    });
    await mkdir(join(sourceDir, "bin"), { recursive: true });
    await mkdir(join(sourceDir, "assets"), { recursive: true });

    await writeFile(join(sourceDir, "server.js"), "console.log('ready');\n", "utf8");
    await writeFile(longFile, "export const longPath = true;\n", "utf8");
    await writeFile(sdkFile, "export const sdk = 1;\n", "utf8");
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    await writeFile(wasmFile, wasmBytes);
    await writeFile(execScript, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(execScript, 0o755);
    await writeFile(utf8File, "hello utf-8\n", "utf8");

    const archiveA = join(root, "archive-a.tar.gz");
    const archiveB = join(root, "archive-b.tar.gz");
    await createDeterministicTarGz(sourceDir, archiveA);
    await createDeterministicTarGz(sourceDir, archiveB);

    const bytesA = await readFile(archiveA);
    const bytesB = await readFile(archiveB);
    assert.deepEqual(bytesA, bytesB, "archive packing must be byte-deterministic");

    const extracted = join(root, "extracted");
    await extractTarGzArchive(archiveA, extracted);

    assert.equal(
        await readFile(join(extracted, "server.js"), "utf8"),
        "console.log('ready');\n",
    );
    const extractedLongFile = join(
        extracted,
        "node_modules",
        "@earendil-works",
        "very-long-package-segment-alpha",
        "deeply-nested-subdirectory-beta",
        "another-segment-gamma-0123456789",
        "extremely-long-module-filename-exceeding-120-characters-in-total.mjs",
    );
    assert.ok(
        extractedLongFile.length - extracted.length > 120,
        "test fixture relative path should exceed 120 characters",
    );
    assert.equal(
        await readFile(extractedLongFile, "utf8"),
        "export const longPath = true;\n",
    );
    assert.equal(
        await readFile(
            join(
                extracted,
                "node_modules",
                "@earendil-works",
                "pi-coding-agent",
                "dist",
                "index.js",
            ),
            "utf8",
        ),
        "export const sdk = 1;\n",
    );
    assert.deepEqual(
        await readFile(
            join(extracted, "node_modules", "quickjs-wasi", "quickjs.wasm"),
        ),
        wasmBytes,
    );
    assert.equal(
        await readFile(join(extracted, "assets", "café-图标.txt"), "utf8"),
        "hello utf-8\n",
    );

    if (process.platform !== "win32") {
        const execStat = await stat(join(extracted, "bin", "run-helper.sh"));
        assert.equal(execStat.mode & 0o111, 0o111, "executable mode bits must be preserved");
    }
});

test("extractTarGzArchive supports GNU LongLink ('L') extended path headers", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-gnulong-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const longRelPath =
        "nested/gnu-long-link-directory-0123456789/another-very-long-segment-abcdefghij/target-module-file-exceeding-100-bytes.js";
    assert.ok(longRelPath.length > 110);

    const archiveBytes = buildTarGz([
        {
            data: Buffer.from(`${longRelPath}\0`, "utf8"),
            name: "././@LongLink",
            typeflag: "L",
        },
        {
            data: Buffer.from("export const gnu = true;\n", "utf8"),
            name: longRelPath.slice(0, 100),
            typeflag: "0",
        },
    ]);

    const dest = join(root, "out");
    const archive = join(root, "gnu.tar.gz");
    await writeFile(archive, archiveBytes);
    await extractTarGzArchive(archive, dest);
    assert.equal(
        await readFile(join(dest, ...longRelPath.split("/")), "utf8"),
        "export const gnu = true;\n",
    );
});

test("extractTarGzArchive rejects symlinks, hardlinks, device nodes, FIFOs, traversal, and malformed headers", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-security-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const rejectedCases: Array<{
        archive: Buffer;
        label: string;
        pattern: RegExp;
    }> = [
        {
            archive: buildTarGz([{ name: "link", typeflag: "2" }]),
            label: "symlink",
            pattern: /Unsupported tar entry type/u,
        },
        {
            archive: buildTarGz([{ name: "hardlink", typeflag: "1" }]),
            label: "hardlink",
            pattern: /Unsupported tar entry type/u,
        },
        {
            archive: buildTarGz([{ name: "chardev", typeflag: "3" }]),
            label: "char device",
            pattern: /Unsupported tar entry type/u,
        },
        {
            archive: buildTarGz([{ name: "blockdev", typeflag: "4" }]),
            label: "block device",
            pattern: /Unsupported tar entry type/u,
        },
        {
            archive: buildTarGz([{ name: "pipe", typeflag: "6" }]),
            label: "FIFO",
            pattern: /Unsupported tar entry type/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "/etc/passwd", typeflag: "0" },
            ]),
            label: "absolute path",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "../escape.js", typeflag: "0" },
            ]),
            label: "parent traversal",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "a/../../escape.js", typeflag: "0" },
            ]),
            label: "nested parent traversal",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "./server.js", typeflag: "0" },
            ]),
            label: "dot segment",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "a//b.js", typeflag: "0" },
            ]),
            label: "empty path segment",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "a\\..\\b.js", typeflag: "0" },
            ]),
            label: "backslash escape",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("x"), name: "C:/evil.js", typeflag: "0" },
            ]),
            label: "Windows drive prefix",
            pattern: /Unsafe tar entry path/u,
        },
        {
            archive: buildTarGz([
                {
                    checksumOverride: 12345,
                    data: Buffer.from("x"),
                    name: "bad-checksum.js",
                    typeflag: "0",
                },
            ]),
            label: "bad header checksum",
            pattern: /Invalid tar header/u,
        },
        {
            archive: buildTarGz([
                { data: Buffer.from("a"), name: "dup.js", typeflag: "0" },
                { data: Buffer.from("b"), name: "dup.js", typeflag: "0" },
            ]),
            label: "duplicate file entry",
            pattern: /Duplicate tar file entry/u,
        },
        {
            archive: buildTarGz([
                {
                    data: Buffer.from("12 path=abc\n", "utf8"),
                    name: "PaxHeader/dangling",
                    typeflag: "x",
                },
            ]),
            label: "dangling PAX header",
            pattern: /Dangling extended tar header/u,
        },
    ];

    for (const [index, testCase] of rejectedCases.entries()) {
        const dest = join(root, `case-${index}`);
        const archivePath = join(root, `case-${index}.tar.gz`);
        await writeFile(archivePath, testCase.archive);
        await assert.rejects(
            () => extractTarGzArchive(archivePath, dest),
            testCase.pattern,
            `expected rejection for ${testCase.label}`,
        );
    }
});

test("ensureExtractedPiWebStandalone caches by SHA-256, handles concurrent calls, and prunes stale hashes", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-cache-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const sourceV1 = join(root, "src-v1");
    await mkdir(sourceV1, { recursive: true });
    await writeFile(join(sourceV1, "server.js"), "console.log('v1');\n", "utf8");
    const archiveV1 = join(root, "pi-web-v1.tar.gz");
    await createDeterministicTarGz(sourceV1, archiveV1);
    const v1Hash = createHash("sha256")
        .update(await readFile(archiveV1))
        .digest("hex");

    const cacheRoot = join(root, "cache");

    // Concurrent extraction calls for the same archive must both succeed cleanly.
    const [firstDir, concurrentDir] = await Promise.all([
        ensureExtractedPiWebStandalone({ archivePath: archiveV1, cacheRoot }),
        ensureExtractedPiWebStandalone({ archivePath: archiveV1, cacheRoot }),
    ]);
    assert.equal(firstDir, concurrentDir);
    assert.equal(firstDir, join(cacheRoot, v1Hash.slice(0, 24)));
    assert.equal(
        await readFile(join(firstDir, "server.js"), "utf8"),
        "console.log('v1');\n",
    );
    assert.equal(
        (await readFile(join(firstDir, ".pi-web-ready"), "utf8")).trim(),
        v1Hash,
    );

    // Place a sentinel file inside the extracted dir and verify subsequent call is a fast cache hit.
    const sentinel = join(firstDir, ".cache-hit-sentinel");
    await writeFile(sentinel, "cached", "utf8");
    const cachedDir = await ensureExtractedPiWebStandalone({
        archivePath: archiveV1,
        cacheRoot,
    });
    assert.equal(cachedDir, firstDir);
    assert.equal(await readFile(sentinel, "utf8"), "cached");

    // New archive version extracts to a new hash dir and prunes the stale v1 hash dir.
    const sourceV2 = join(root, "src-v2");
    await mkdir(sourceV2, { recursive: true });
    await writeFile(join(sourceV2, "server.js"), "console.log('v2');\n", "utf8");
    const archiveV2 = join(root, "pi-web-v2.tar.gz");
    await createDeterministicTarGz(sourceV2, archiveV2);
    const v2Hash = createHash("sha256")
        .update(await readFile(archiveV2))
        .digest("hex");

    const v2Dir = await ensureExtractedPiWebStandalone({
        archivePath: archiveV2,
        cacheRoot,
    });
    assert.equal(v2Dir, join(cacheRoot, v2Hash.slice(0, 24)));
    assert.notEqual(v2Dir, firstDir);
    assert.equal(
        await readFile(join(v2Dir, "server.js"), "utf8"),
        "console.log('v2');\n",
    );
    const remainingEntries = await readdir(cacheRoot);
    assert.deepEqual(remainingEntries, [v2Hash.slice(0, 24)]);
});

test("Pi Web cold cache extracts an archive larger than the sandbox external memory limit", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-memory-"));
    t.after(() => rm(root, { force: true, recursive: true }));

    const limit = 128 * 1024 * 1024;
    const assetSize = limit + 1024 * 1024;
    const archivePath = join(root, "pi-web.tar.gz");
    const server = Buffer.from("export {};\n");
    function* tarChunks(): Generator<Buffer> {
        yield buildRawTarHeader({ name: "server.js", size: server.length, typeflag: "0" });
        yield padTarPayload(server);
        yield buildRawTarHeader({ name: "asset.bin", size: assetSize, typeflag: "0" });
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        for (let offset = 0; offset < assetSize; offset += chunk.length) {
            yield chunk;
        }
        yield Buffer.alloc(TAR_BLOCK_SIZE * 2);
    }
    await pipeline(tarChunks(), createGzip(), createWriteStream(archivePath));

    const worker = new Worker(`
        const { parentPort, workerData } = require("node:worker_threads");
        const { getHeapStatistics } = require("node:v8");
        const { moduleUrl, ...options } = workerData;
        async function run() {
            const { ensureExtractedPiWebStandalone } = await import(moduleUrl);
            let peak = 0;
            const sample = () => { peak = Math.max(peak, getHeapStatistics().external_memory); };
            const timer = setInterval(sample, 5);
            try {
                const directory = await ensureExtractedPiWebStandalone(options);
                sample();
                parentPort.postMessage({ directory, peak });
            } finally {
                clearInterval(timer);
            }
        }
        void run();
    `, {
        eval: true,
        workerData: {
            archivePath,
            cacheRoot: join(root, "cold-cache"),
            moduleUrl: new URL("../../src/provider/pi/render/PiWebArchive.ts", import.meta.url).href,
        },
    });
    t.after(async () => { await worker.terminate(); });
    const [{ directory, peak }] = await once(worker, "message") as [{ directory: string; peak: number }];
    assert.equal(await readFile(join(directory, "server.js"), "utf8"), server.toString());
    assert.equal((await stat(join(directory, "asset.bin"))).size, assetSize);
    assert.ok(peak < limit, `Worker external memory: ${(peak / 1024 ** 2).toFixed(1)} MiB (limit 128 MiB)`);
});

test("a truncated Pi Web gzip stream is not published to the cache", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-truncated-"));
    t.after(() => rm(root, { force: true, recursive: true }));

    const archive = buildTarGz([
        { name: "server.js", typeflag: "0", data: Buffer.from("export {};\n") },
    ]);
    const archivePath = join(root, "truncated.tar.gz");
    await writeFile(archivePath, archive.subarray(0, -8));

    const cacheRoot = join(root, "cache");
    await assert.rejects(() => ensureExtractedPiWebStandalone({ archivePath, cacheRoot }));
    assert.deepEqual(await readdir(cacheRoot), []);
});

test("ensureExtractedPiWebStandalone rejects archives missing server.js and cleans staging", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-piweb-missing-srv-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });

    const source = join(root, "src");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "other.js"), "export {};\n", "utf8");
    const archive = join(root, "missing-server.tar.gz");
    await createDeterministicTarGz(source, archive);

    const cacheRoot = join(root, "cache");
    await assert.rejects(
        () => ensureExtractedPiWebStandalone({ archivePath: archive, cacheRoot }),
        /missing server\.js/u,
    );
    const entries = await readdir(cacheRoot);
    assert.deepEqual(entries, []);
});
