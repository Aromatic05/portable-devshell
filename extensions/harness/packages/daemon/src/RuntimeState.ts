import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface HarnessRuntimeState {
    readonly pid: number;
    readonly host: string;
    readonly port: number;
    readonly url: string;
    readonly wsUrl: string;
    readonly rpcUrl: string;
    readonly token?: string;
    readonly dataDir: string;
    readonly startedAt: string;
}

export function getRuntimeStatePath(dataDir: string): string {
    return join(dataDir, "runtime.json");
}

export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return code === "EPERM";
    }
}

export async function writeRuntimeState(
    dataDir: string,
    state: HarnessRuntimeState,
): Promise<string> {
    await mkdir(dataDir, { recursive: true });
    const targetPath = getRuntimeStatePath(dataDir);
    const tempPath = `${targetPath}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, targetPath);
    await chmod(targetPath, 0o600).catch(() => undefined);
    return targetPath;
}

function isValidRuntimeState(value: unknown): value is HarnessRuntimeState {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const obj = value as Record<string, unknown>;
    return (
        typeof obj.pid === "number" &&
        Number.isInteger(obj.pid) &&
        typeof obj.host === "string" &&
        typeof obj.port === "number" &&
        Number.isInteger(obj.port) &&
        typeof obj.url === "string" &&
        typeof obj.wsUrl === "string" &&
        typeof obj.rpcUrl === "string" &&
        typeof obj.startedAt === "string"
    );
}

export async function readRuntimeState(dataDir: string): Promise<HarnessRuntimeState | undefined> {
    const filePath = getRuntimeStatePath(dataDir);
    let raw: string;
    try {
        raw = await readFile(filePath, "utf8");
    } catch {
        return undefined;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        await unlink(filePath).catch(() => undefined);
        return undefined;
    }

    if (!isValidRuntimeState(parsed)) {
        await unlink(filePath).catch(() => undefined);
        return undefined;
    }

    if (!isProcessAlive(parsed.pid)) {
        await unlink(filePath).catch(() => undefined);
        return undefined;
    }

    return parsed;
}

export async function removeRuntimeState(dataDir: string, expectedPid?: number): Promise<void> {
    const filePath = getRuntimeStatePath(dataDir);
    if (expectedPid !== undefined) {
        try {
            const raw = await readFile(filePath, "utf8");
            const parsed = JSON.parse(raw) as unknown;
            if (isValidRuntimeState(parsed) && parsed.pid !== expectedPid) {
                return;
            }
        } catch {
            // File missing or corrupt; safe to skip/remove
        }
    }
    await unlink(filePath).catch(() => undefined);
}
