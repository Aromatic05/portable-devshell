import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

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

const defaultFail = (message: string): Error => new TypeError(message);

export function isMissing(error: unknown): error is NodeJS.ErrnoException {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
    );
}

export async function syncDirectory(dirPath: string): Promise<void> {
    if (process.platform === "win32") return;
    const handle = await open(dirPath, "r");
    try {
        await handle.sync();
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM") {
            throw error;
        }
    } finally {
        await handle.close();
    }
}

export async function atomicWriteFile(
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
        if (options?.beforeRename !== undefined) {
            await options.beforeRename(temporaryPath);
        }
        await rename(temporaryPath, path);
    } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
    }
    if (options?.syncDir !== false) await syncDirectory(dir);
}

export async function atomicWriteJson(
    path: string,
    value: unknown,
    options?: AtomicWriteJsonOptions,
): Promise<void> {
    const serialized = JSON.stringify(value, null, options?.spaces);
    const body = options?.trailingNewline === false ? serialized : `${serialized}\n`;
    await atomicWriteFile(path, body, options);
}

export async function assertPlainDirectory(
    path: string,
    label = "Path",
    fail: (message: string) => Error = defaultFail,
): Promise<void> {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw fail(`${label} must be a plain directory, not a symlink.`);
    }
}

export async function assertPlainFile(
    path: string,
    label = "Path",
    fail: (message: string) => Error = defaultFail,
): Promise<void> {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
        throw fail(`${label} must be a regular file, not a symlink.`);
    }
}

export function resolveContainedPath(
    root: string,
    relativePath: string,
    label = "Path",
): string {
    if (isAbsolute(relativePath)) {
        throw new TypeError(`${label} must be relative to ${root}.`);
    }
    const resolved = resolve(root, relativePath);
    const rel = relative(root, resolved);
    if (
        rel === "" ||
        (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    ) {
        return resolved;
    }
    throw new TypeError(`${label} must stay inside ${root}.`);
}

export function normalizeBasePath(
    value: string,
    options?: {
        readonly allowRoot?: boolean;
        readonly label?: string;
        readonly trim?: boolean;
    },
): string {
    const normalized = options?.trim ? value.trim() : value;
    const allowRoot = options?.allowRoot ?? false;
    const label = options?.label ?? "Control web basePath";
    if (!normalized.startsWith("/") || (!allowRoot && normalized === "/")) {
        throw new TypeError(
            `${label} must be an absolute${allowRoot ? "" : " non-root"} path.`,
        );
    }
    return normalized === "/" ? "/" : normalized.replace(/\/+$/u, "");
}
