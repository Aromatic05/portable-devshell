import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

import { isRecord } from "@portable-devshell/harness-driver-core";

import { writeAtomicJson0600 } from "./services/UsageQuotaManager.js";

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
export const getRuntimeStatePath = (dataDir: string): string => join(dataDir, "runtime.json");
export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
    }
}
export async function writeRuntimeState(
    dataDir: string,
    state: HarnessRuntimeState,
): Promise<string> {
    const target = getRuntimeStatePath(dataDir);
    await writeAtomicJson0600(target, state);
    return target;
}
const isValidState = (v: unknown): v is HarnessRuntimeState =>
    isRecord(v) &&
    typeof v.pid === "number" &&
    Number.isInteger(v.pid) &&
    typeof v.host === "string" &&
    typeof v.port === "number" &&
    Number.isInteger(v.port) &&
    typeof v.url === "string" &&
    typeof v.wsUrl === "string" &&
    typeof v.rpcUrl === "string" &&
    typeof v.startedAt === "string";
export async function readRuntimeState(dataDir: string): Promise<HarnessRuntimeState | undefined> {
    const filePath = getRuntimeStatePath(dataDir);
    let parsed: unknown;
    try {
        parsed = JSON.parse(await readFile(filePath, "utf8"));
    } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            await unlink(filePath).catch(() => undefined);
        }
        return undefined;
    }
    if (!isValidState(parsed) || !isProcessAlive(parsed.pid)) {
        await unlink(filePath).catch(() => undefined);
        return undefined;
    }
    return parsed;
}
export async function removeRuntimeState(dataDir: string, expectedPid?: number): Promise<void> {
    const filePath = getRuntimeStatePath(dataDir);
    if (expectedPid !== undefined) {
        try {
            const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
            if (isValidState(parsed) && parsed.pid !== expectedPid) return;
        } catch {
            // missing or corrupt
        }
    }
    await unlink(filePath).catch(() => undefined);
}
