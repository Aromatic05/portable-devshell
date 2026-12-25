import { writeFile } from "node:fs/promises";

const DEFAULT_MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;

const [url, output, maxBytesArg] = process.argv.slice(2);
if (url === undefined || output === undefined) {
    process.stderr.write("Usage: DownloadWorker <url> <output> [maxBytes]\n");
    process.exitCode = 2;
} else {
    try {
        const maxBytes =
            maxBytesArg === undefined ? DEFAULT_MAX_DOWNLOAD_BYTES : Number(maxBytesArg);
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
            throw new RangeError("Download byte limit must be a positive integer.");
        }
        const response = await fetch(url, {
            headers: { "user-agent": "portable-devshell-access" },
            redirect: "follow",
            signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Download exceeds maximum allowed size of ${maxBytes} bytes.`);
        }
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        if (response.body !== null) {
            for await (const chunk of response.body) {
                totalBytes += chunk.byteLength;
                if (totalBytes > maxBytes) {
                    throw new Error(`Download exceeds maximum allowed size of ${maxBytes} bytes.`);
                }
                chunks.push(chunk);
            }
        }
        await writeFile(output, Buffer.concat(chunks, totalBytes), {
            mode: 0o600,
        });
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
