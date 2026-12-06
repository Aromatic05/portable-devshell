import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 64;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export class WebFetchCache {
    constructor(workDir, options = {}) {
        this.cacheDir = join(workDir, "cache");
        this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
        this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
        this.maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
    }

    #key(url, variant = "default") {
        return createHash("sha256").update(`${variant}\0${url}`).digest("hex").slice(0, 32);
    }

    async get(url, variant = "default") {
        const entryDir = join(this.cacheDir, this.#key(url, variant));
        try {
            const raw = JSON.parse(await readFile(join(entryDir, "entry.json"), "utf8"));
            if (!raw || typeof raw.expiresAt !== "number" || Date.now() > raw.expiresAt) {
                await rm(entryDir, { recursive: true, force: true }).catch(() => {});
                return undefined;
            }
            const markdown = await readFile(join(entryDir, "content.md"), "utf8");
            const sourceBytes = raw.sourceFile
                ? await readFile(join(entryDir, raw.sourceFile))
                : undefined;
            return {
                meta: raw.meta,
                markdown,
                sourceBytes,
                sourceFilename: raw.sourceFilename,
            };
        } catch {
            return undefined;
        }
    }

    async set(url, variant, record, ttlMs = this.ttlMs) {
        if (ttlMs <= 0) return;
        await mkdir(this.cacheDir, { recursive: true });
        const key = this.#key(url, variant);
        const entryDir = join(this.cacheDir, key);
        await rm(entryDir, { recursive: true, force: true }).catch(() => {});
        await mkdir(entryDir, { recursive: true });
        let sourceFile;
        if (record.sourceBytes && record.sourceFilename) {
            sourceFile = `source-${record.sourceFilename.replace(/[^A-Za-z0-9._-]/g, "_")}`;
            await writeFile(join(entryDir, sourceFile), record.sourceBytes);
        }
        await writeFile(join(entryDir, "content.md"), record.markdown, "utf8");
        await writeFile(
            join(entryDir, "entry.json"),
            JSON.stringify({
                expiresAt: Date.now() + ttlMs,
                savedAt: Date.now(),
                sourceFile,
                sourceFilename: record.sourceFilename,
                meta: record.meta,
            }),
            "utf8",
        );
        await this.#prune().catch(() => {});
    }

    async clear() {
        await rm(this.cacheDir, { recursive: true, force: true }).catch(() => {});
    }

    async #prune() {
        const dirs = await readdir(this.cacheDir, { withFileTypes: true }).catch(() => []);
        const entries = [];
        for (const entry of dirs) {
            if (!entry.isDirectory()) continue;
            const full = join(this.cacheDir, entry.name);
            try {
                const raw = JSON.parse(await readFile(join(full, "entry.json"), "utf8"));
                if (Date.now() > raw.expiresAt) {
                    await rm(full, { recursive: true, force: true });
                    continue;
                }
                const files = await readdir(full);
                let bytes = 0;
                for (const name of files) {
                    bytes += (await stat(join(full, name))).size;
                }
                entries.push({ full, savedAt: raw.savedAt ?? 0, bytes });
            } catch {
                await rm(full, { recursive: true, force: true }).catch(() => {});
            }
        }
        entries.sort((left, right) => right.savedAt - left.savedAt);
        let keptBytes = 0;
        for (let i = 0; i < entries.length; i += 1) {
            const item = entries[i];
            if (i >= this.maxEntries || keptBytes + item.bytes > this.maxTotalBytes) {
                await rm(item.full, { recursive: true, force: true }).catch(() => {});
            } else {
                keptBytes += item.bytes;
            }
        }
    }
}
