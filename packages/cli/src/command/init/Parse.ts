import { CliRenderError } from "../../app/Failure.js";

export const INIT_PRESETS = [
    "local-coding",
    "remote-mcp",
    "minimal",
] as const;
export type InitPreset = (typeof INIT_PRESETS)[number];

export const INIT_SANDBOX_OPTIONS = ["auto", "off"] as const;
export type InitSandboxOption = (typeof INIT_SANDBOX_OPTIONS)[number];

export const INIT_CLIENT_KINDS = [
    "claude",
    "cursor",
    "codex",
    "gemini",
    "openai",
] as const;
export type InitClientKind = (typeof INIT_CLIENT_KINDS)[number];

export interface CliInitCommand {
    client?: InitClientKind;
    kind: "init";
    noDoctor?: boolean;
    preset?: InitPreset;
    sandbox?: InitSandboxOption;
    yes?: boolean;
}

export function parseInitCommand(args: readonly string[]): CliInitCommand {
    let client: InitClientKind | undefined;
    let noDoctor = false;
    let preset: InitPreset | undefined;
    let sandbox: InitSandboxOption | undefined;
    let yes = false;

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "--yes" || arg === "-y" || arg === "--non-interactive") {
            yes = true;
            continue;
        }
        if (arg === "--no-doctor") {
            noDoctor = true;
            continue;
        }
        if (arg === "--preset") {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("-")) {
                throw CliRenderError.usage(
                    `init --preset requires one of: ${INIT_PRESETS.join(", ")}`,
                );
            }
            preset = parsePreset(value);
            index += 1;
            continue;
        }
        if (arg.startsWith("--preset=")) {
            preset = parsePreset(arg.slice("--preset=".length));
            continue;
        }
        if (arg === "--sandbox") {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("-")) {
                throw CliRenderError.usage(
                    `init --sandbox requires one of: ${INIT_SANDBOX_OPTIONS.join(", ")}`,
                );
            }
            sandbox = parseSandbox(value);
            index += 1;
            continue;
        }
        if (arg.startsWith("--sandbox=")) {
            sandbox = parseSandbox(arg.slice("--sandbox=".length));
            continue;
        }
        if (arg === "--client") {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("-")) {
                throw CliRenderError.usage(
                    `init --client requires one of: ${INIT_CLIENT_KINDS.join(", ")}`,
                );
            }
            client = parseClient(value);
            index += 1;
            continue;
        }
        if (arg.startsWith("--client=")) {
            client = parseClient(arg.slice("--client=".length));
            continue;
        }
        throw CliRenderError.usage(`Unexpected init option: ${arg}`);
    }

    return {
        ...(client === undefined ? {} : { client }),
        kind: "init",
        ...(noDoctor ? { noDoctor: true } : {}),
        ...(preset === undefined ? {} : { preset }),
        ...(sandbox === undefined ? {} : { sandbox }),
        ...(yes ? { yes: true } : {}),
    };
}

function parsePreset(raw: string): InitPreset {
    const value = raw.trim().toLowerCase();
    if ((INIT_PRESETS as readonly string[]).includes(value)) {
        return value as InitPreset;
    }
    throw CliRenderError.usage(
        `Unknown init preset "${raw}". Valid presets: ${INIT_PRESETS.join(", ")}`,
    );
}

function parseSandbox(raw: string): InitSandboxOption {
    const value = raw.trim().toLowerCase();
    if ((INIT_SANDBOX_OPTIONS as readonly string[]).includes(value)) {
        return value as InitSandboxOption;
    }
    throw CliRenderError.usage(
        `Unknown init sandbox option "${raw}". Valid options: ${INIT_SANDBOX_OPTIONS.join(", ")}`,
    );
}

function parseClient(raw: string): InitClientKind {
    const value = raw.trim().toLowerCase();
    if ((INIT_CLIENT_KINDS as readonly string[]).includes(value)) {
        return value as InitClientKind;
    }
    throw CliRenderError.usage(
        `Unknown init client "${raw}". Valid clients: ${INIT_CLIENT_KINDS.join(", ")}`,
    );
}
