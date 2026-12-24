import type { JsonValue } from "./Json.js";

export interface CommandDiagnostic extends Record<string, JsonValue | undefined> {
    causeCode?: string;
    causeMessage?: string;
    command?: string[];
    commandDisplay?: string;
    cwd?: string;
    exitCode?: number | null;
    instance?: string;
    operation?: string;
    provider?: string;
    signal?: string;
    stderrTail?: string;
    stdoutTail?: string;
}

export interface CommandResult {
    exitCode: number | null;
    details?: CommandDiagnostic;
    signal?: string;
    stderr: string;
    stdout: string;
    timedOut?: boolean;
}

export function readCommandDiagnostic(value: unknown): CommandDiagnostic | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }

    const candidate = value as Record<string, unknown>;

    return {
        ...(typeof candidate.causeCode === "string" ? { causeCode: candidate.causeCode } : {}),
        ...(typeof candidate.causeMessage === "string"
            ? { causeMessage: candidate.causeMessage }
            : {}),
        ...(Array.isArray(candidate.command)
            ? {
                  command: candidate.command.filter(
                      (entry): entry is string => typeof entry === "string",
                  ),
              }
            : {}),
        ...(typeof candidate.commandDisplay === "string"
            ? { commandDisplay: candidate.commandDisplay }
            : {}),
        ...(typeof candidate.cwd === "string" ? { cwd: candidate.cwd } : {}),
        ...(typeof candidate.exitCode === "number" || candidate.exitCode === null
            ? { exitCode: candidate.exitCode as number | null }
            : {}),
        ...(typeof candidate.instance === "string" ? { instance: candidate.instance } : {}),
        ...(typeof candidate.operation === "string" ? { operation: candidate.operation } : {}),
        ...(typeof candidate.provider === "string" ? { provider: candidate.provider } : {}),
        ...(typeof candidate.signal === "string" ? { signal: candidate.signal } : {}),
        ...(typeof candidate.stderrTail === "string" ? { stderrTail: candidate.stderrTail } : {}),
        ...(typeof candidate.stdoutTail === "string" ? { stdoutTail: candidate.stdoutTail } : {}),
    };
}
