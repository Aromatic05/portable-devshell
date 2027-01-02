import type { DriverModelInfo } from "@portable-devshell/harness-contracts";

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");

export interface OpenCodeAuthEntry {
    readonly provider: string;
    readonly method: string;
    readonly source: string;
}

export function isOpenCodeIsolatedEnv(env?: Readonly<Record<string, string | undefined>>): boolean {
    return Boolean(env?.XDG_CONFIG_HOME?.trim() || env?.XDG_DATA_HOME?.trim());
}

export function buildOpenCodeCliArgs(
    subcommandArgs: readonly string[],
    extraArgs: readonly string[] | undefined,
    env?: Readonly<Record<string, string | undefined>>,
): string[] {
    const out: string[] = [];
    const raw = extraArgs ?? [];
    const isAcpSubcommand = subcommandArgs[0] === "acp";
    const standalone =
        !isAcpSubcommand &&
        isOpenCodeIsolatedEnv(env) &&
        !raw.includes("--standalone") &&
        !raw.includes("--server") &&
        !subcommandArgs.includes("--standalone");
    out.push(...subcommandArgs);
    if (standalone) out.push("--standalone");
    for (const arg of raw) {
        if (arg === "acp" && subcommandArgs.includes("acp")) continue;
        if (arg === "--standalone" && isAcpSubcommand) continue;
        if (arg === "--standalone" && out.includes("--standalone")) continue;
        out.push(arg);
    }
    return out;
}

export function parseOpenCodeModelsOutput(stdout: string): DriverModelInfo[] {
    const out: DriverModelInfo[] = [];
    const seen = new Set<string>();
    for (const rawLine of stdout.split("\n")) {
        const line = rawLine.replace(ANSI_CSI_RE, "").trim();
        if (!line || line.includes(" ") || !line.includes("/")) continue;
        if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:@-]+)+$/u.test(line)) continue;
        if (seen.has(line)) continue;
        seen.add(line);
        const slash = line.indexOf("/");
        const provider = line.slice(0, slash);
        const modelName = line.slice(slash + 1);
        out.push({
            id: line,
            name: `${modelName} (${provider})`,
        });
    }
    return out;
}

export function parseOpenCodeAuthListOutput(stdout: string): OpenCodeAuthEntry[] {
    const out: OpenCodeAuthEntry[] = [];
    for (const rawLine of stdout.split("\n")) {
        const line = rawLine.replace(ANSI_CSI_RE, "").trim();
        if (!line || /^provider\s+/iu.test(line) || /^no\s+/iu.test(line)) continue;
        const cols = line
            .split(/\s{2,}/u)
            .map((c) => c.trim())
            .filter(Boolean);
        if (cols.length >= 3) {
            out.push({ provider: cols[0]!, method: cols[1]!, source: cols[2]! });
        }
    }
    return out;
}
