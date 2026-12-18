import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { access, chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Errors } from "./Errors.js";
import type { InputFail } from "./Input.js";

export interface AtomicWriteFileOptions {
    readonly beforeRename?: (temporaryPath: string) => Promise<void>;
    readonly ensureDir?: boolean;
    readonly mode?: number;
    readonly syncDir?: boolean;
}

export interface AtomicWriteJsonOptions extends AtomicWriteFileOptions {
    readonly spaces?: number;
    readonly trailingNewline?: boolean;
}

const defaultFail: InputFail = (message) => new TypeError(message);

export const Fs = Object.freeze({
    async syncDirectory(dirPath: string): Promise<void> {
        if (process.platform === "win32") return;
        const handle = await open(dirPath, "r");
        try {
            await handle.sync();
        } catch (error) {
            const code = Errors.code(error);
            if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM") throw error;
        } finally {
            await handle.close();
        }
    },
    async atomicWrite(
        path: string,
        content: string | Uint8Array,
        options?: AtomicWriteFileOptions,
    ): Promise<void> {
        const dir = dirname(path);
        if (options?.ensureDir) await mkdir(dir, { mode: 0o700, recursive: true });
        const mode = options?.mode ?? 0o600;
        const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
        const handle = await open(temporaryPath, "wx", mode);
        try {
            if (typeof content === "string") await handle.writeFile(content, "utf8");
            else await handle.writeFile(content);
            await handle.sync();
            if (process.platform !== "win32") await chmod(temporaryPath, mode);
        } catch (error) {
            await handle.close().catch(() => undefined);
            await rm(temporaryPath, { force: true }).catch(() => undefined);
            throw error;
        }
        await handle.close();
        try {
            if (options?.beforeRename !== undefined) await options.beforeRename(temporaryPath);
            await rename(temporaryPath, path);
        } catch (error) {
            await rm(temporaryPath, { force: true }).catch(() => undefined);
            throw error;
        }
        if (options?.syncDir !== false) await Fs.syncDirectory(dir);
    },
    async atomicWriteJson(
        path: string,
        value: unknown,
        options?: AtomicWriteJsonOptions,
    ): Promise<void> {
        const serialized = JSON.stringify(value, null, options?.spaces);
        const body = options?.trailingNewline === false ? serialized : `${serialized}\n`;
        await Fs.atomicWrite(path, body, options);
    },
    async assertPlainDirectory(
        path: string,
        label = "Path",
        fail: InputFail = defaultFail,
    ): Promise<void> {
        const metadata = await lstat(path);
        if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
            throw fail(`${label} must be a plain directory, not a symlink.`);
        }
    },
    async assertPlainFile(
        path: string,
        label = "Path",
        fail: InputFail = defaultFail,
    ): Promise<void> {
        const metadata = await lstat(path);
        if (metadata.isSymbolicLink() || !metadata.isFile()) {
            throw fail(`${label} must be a regular file, not a symlink.`);
        }
    },
    resolveContained(
        root: string,
        relativePath: string,
        label = "Path",
        scopeLabel = root,
    ): string {
        if (isAbsolute(relativePath))
            throw new TypeError(`${label} must be relative to ${scopeLabel}.`);
        const resolved = resolve(root, relativePath);
        const rel = relative(root, resolved);
        if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
            return resolved;
        throw new TypeError(`${label} escapes ${scopeLabel}.`);
    },
    async exists(path: string): Promise<boolean> {
        try {
            await access(path);
            return true;
        } catch {
            return false;
        }
    },
    isDirectory(path: string): boolean {
        try {
            return statSync(path).isDirectory();
        } catch {
            return false;
        }
    },
    isReadableFile(path: string): boolean {
        try {
            accessSync(path, fsConstants.R_OK);
            return true;
        } catch {
            return false;
        }
    },
    async readOptional(path: string): Promise<string | undefined> {
        try {
            return await readFile(path, "utf8");
        } catch (error) {
            if (Errors.isEnoent(error)) return undefined;
            throw error;
        }
    },
});
