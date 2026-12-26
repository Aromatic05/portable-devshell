import {
    toRemoteErrorBody,
    type RemoteErrorBody,
    type JsonValue,
    Errors,
} from "@portable-devshell/shared";

export interface CliRenderErrorOptions {
    cause?: RemoteErrorBody;
    details?: JsonValue;
    retryable?: boolean;
}

export class CliRenderError extends Error {
    readonly code: string;
    readonly causeBody?: RemoteErrorBody;
    readonly details?: JsonValue;
    readonly retryable?: boolean;

    constructor(code: string, message: string, options: CliRenderErrorOptions = {}) {
        super(message);
        this.name = "CliRenderError";
        this.code = code;
        this.causeBody = options.cause;
        this.details = options.details;
        this.retryable = options.retryable;
    }

    static usage(message: string): CliRenderError {
        return new CliRenderError("cli.usage", message);
    }
}

export function renderCliError(
    error: unknown,
    options: { debug?: boolean; verbose?: boolean } = {},
): string {
    const body = readErrorBody(error);

    if (options.debug) {
        return `${JSON.stringify(body ?? { message: readMessage(error) }, null, 2)}\n`;
    }

    const message =
        body?.message ??
        (error instanceof Error
            ? error.message
            : typeof error === "object" &&
                error !== null &&
                "message" in error &&
                typeof error.message === "string"
              ? error.message
              : String(error));
    const code = body?.code;

    if (code === "control.notRunning") {
        return `${message}\nRun: devshell start\n`;
    }

    const lines = [message];
    const hint = nextStepHint(code, message);
    if (hint !== undefined) {
        lines.push(hint);
    }
    const details =
        body?.details &&
        typeof body.details === "object" &&
        body.details !== null &&
        !Array.isArray(body.details)
            ? (body.details as Record<string, JsonValue>)
            : undefined;

    for (const line of renderDiagnosticSummary(details)) {
        lines.push(line);
    }

    if (options.verbose) {
        for (const line of renderVerboseDetails(details, body?.cause)) {
            lines.push(line);
        }
    }

    return `${lines.join("\n")}\n`;
}

function nextStepHint(code: string | undefined, message: string): string | undefined {
    switch (code) {
        case "control.instanceNotFound":
            return "Run: devshell instance list";
        case "control.protocolVersionMismatch":
            return message.includes("devshell ")
                ? undefined
                : "Run: devshell restart (or align CLI and Control versions)";
        case "auth.denied":
            return "Run: devshell auth explain <path> <method>";
        default:
            return undefined;
    }
}

function renderDiagnosticSummary(details: Record<string, JsonValue> | undefined): string[] {
    if (details === undefined) {
        return [];
    }

    const lines: string[] = [];

    pushLine(lines, "provider", details.provider);
    pushLine(lines, "instance", details.instance);
    pushLine(lines, "operation", details.operation);
    pushLine(lines, "command", details.commandDisplay);
    pushLine(lines, "cwd", details.cwd);
    pushLine(lines, "exitCode", details.exitCode);
    pushLine(lines, "signal", details.signal);
    pushLine(lines, "cause", details.causeMessage);
    pushTail(lines, "stderr", details.stderrTail);
    pushTail(lines, "stdout", details.stdoutTail);

    return lines;
}

function renderVerboseDetails(
    details: Record<string, JsonValue> | undefined,
    cause: RemoteErrorBody | undefined,
): string[] {
    const lines: string[] = [];

    if (details !== undefined) {
        lines.push(`details: ${JSON.stringify(details, null, 2)}`);
    }

    if (cause !== undefined) {
        lines.push(`cause: ${JSON.stringify(cause, null, 2)}`);
    }

    return lines;
}

function pushLine(lines: string[], label: string, value: JsonValue | undefined): void {
    if (typeof value === "string" || typeof value === "number") {
        lines.push(`${label}: ${value}`);
    }
}

function pushTail(lines: string[], label: string, value: JsonValue | undefined): void {
    if (typeof value !== "string" || value.length === 0) {
        return;
    }

    lines.push(`${label}:`);
    lines.push(value.replace(/\n$/u, ""));
}

function readErrorBody(error: unknown): RemoteErrorBody | undefined {
    if (
        typeof error === "object" &&
        error !== null &&
        "causeBody" in error &&
        "code" in error &&
        "message" in error
    ) {
        const candidate = error as {
            causeBody?: RemoteErrorBody;
            code?: string;
            details?: JsonValue;
            message?: string;
            retryable?: boolean;
        };

        if (typeof candidate.code === "string" && typeof candidate.message === "string") {
            return {
                code: candidate.code,
                ...(candidate.causeBody === undefined ? {} : { cause: candidate.causeBody }),
                ...(candidate.details === undefined ? {} : { details: candidate.details }),
                message: candidate.message,
                retryable: candidate.retryable === true,
            };
        }
    }

    return toRemoteErrorBody(error);
}

function readMessage(error: unknown): string {
    return error instanceof Error
        ? error.message
        : typeof error === "object" &&
            error !== null &&
            "message" in error &&
            typeof error.message === "string"
          ? error.message
          : String(error);
}

export const cliExitCodes = {
    controlNotRunning: 3,
    failure: 1,
    instanceNotFound: 4,
    success: 0,
    usage: 2,
} as const;

export type CliExitCode = (typeof cliExitCodes)[keyof typeof cliExitCodes];

export class CliExitMapper {
    map(error: unknown): CliExitCode {
        const code = Errors.code(error);

        switch (code) {
            case "control.notRunning":
                return cliExitCodes.controlNotRunning;
            case "control.instanceNotFound":
                return cliExitCodes.instanceNotFound;
            case "cli.usage":
                return cliExitCodes.usage;
            default:
                return cliExitCodes.failure;
        }
    }
}
