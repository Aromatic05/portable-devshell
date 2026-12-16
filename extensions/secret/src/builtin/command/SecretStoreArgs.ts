import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { CliCommandIo } from "@portable-devshell/extension/cli";

const MAX_STDIN_BYTES = 1024 * 1024;

export interface ParsedSshSpec {
    readonly host: string;
    readonly remotePath: string;
}

export function parseSshSpec(raw: string): ParsedSshSpec {
    const colon = raw.indexOf(":");
    if (colon <= 0 || colon === raw.length - 1) {
        throw new TypeError(
            "--ssh requires <host>:<remote_path> (for example prod-jump:/etc/app/deploy.key).",
        );
    }
    const host = raw.slice(0, colon);
    const remotePath = raw.slice(colon + 1);
    if (host.startsWith("-")) {
        throw new TypeError("SSH host cannot start with '-'.");
    }
    return { host, remotePath };
}

export function parsePositiveNumber(raw: string, flag: string): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        throw new TypeError(`${flag} requires a positive number.`);
    }
    return value;
}

export function parseFileMode(raw: string): number {
    if (!/^0?[0-7]{3}$/u.test(raw)) {
        throw new TypeError("--mode requires an octal permission such as 0600 or 0400.");
    }
    const mode = Number.parseInt(raw, 8);
    if (mode === 0 || (mode & ~0o600) !== 0) {
        throw new TypeError("--mode must not be wider than 0600 (allowed: 0400 or 0600).");
    }
    return mode;
}

export function parseTransport(raw: string): "auto" | "sftp" | "ssh-pipe" {
    if (raw === "auto" || raw === "sftp" || raw === "ssh-pipe") {
        return raw;
    }
    throw new TypeError("--transport must be one of auto, sftp, or ssh-pipe.");
}

export async function readAllStdin(
    io: CliCommandIo | undefined,
    signal: AbortSignal,
): Promise<Uint8Array> {
    if (io === undefined) {
        throw new Error("Standard input is unavailable; pass --file or --ssh.");
    }
    await io.requestInput({ raw: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const chunk = await io.readInput();
            if (chunk !== undefined && chunk.byteLength > 0) chunks.push(chunk);
            signal.throwIfAborted();
            if (chunk === undefined || chunk.byteLength === 0) break;
            total += chunk.byteLength;
            if (total > MAX_STDIN_BYTES) {
                throw new Error(
                    `Secret stdin input exceeds maximum limit of ${MAX_STDIN_BYTES} bytes.`,
                );
            }
        }
        const result = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return result;
    } finally {
        for (const chunk of chunks) chunk.fill(0);
    }
}

export function requireSecretStore(
    store:
        | ((request: ExtensionJsonValue) => Promise<ExtensionJsonValue>)
        | undefined,
): (request: ExtensionJsonValue) => Promise<ExtensionJsonValue> {
    if (store === undefined) {
        throw new Error("Context secret store is unavailable in this runtime.");
    }
    return store;
}
