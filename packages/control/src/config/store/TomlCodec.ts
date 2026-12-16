import {
    createRemoteError,
    controlErrorCodes,
} from "@portable-devshell/shared";
import { parse, stringify, type TomlTableWithoutBigInt } from "smol-toml";

export type ConfigTomlDocument = TomlTableWithoutBigInt;

export class ControlConfigTomlCodec {
    decode(source: string): ConfigTomlDocument {
        try {
            return parse(source) as ConfigTomlDocument;
        } catch (error) {
            const location = extractTomlLocation(error);
            throw createRemoteError({
                code: controlErrorCodes.configParseFailed,
                details: {
                    phase: "decode",
                    ...(location === undefined
                        ? {}
                        : { column: location.column, line: location.line }),
                },
                message:
                    location === undefined
                        ? "Invalid TOML document."
                        : `Invalid TOML document: syntax error at line ${location.line}, column ${location.column}.`,
                retryable: false,
            });
        }
    }

    encode(document: ConfigTomlDocument): string {
        try {
            return stringify(document);
        } catch (error) {
            throw createRemoteError({
                code: controlErrorCodes.configValidationFailed,
                cause: error,
                details: { phase: "encode" },
                message: error instanceof Error ? error.message : String(error),
                retryable: false,
            });
        }
    }
}

function extractTomlLocation(
    error: unknown,
): { readonly column: number; readonly line: number } | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    const candidate = error as { column?: unknown; line?: unknown };
    if (
        typeof candidate.line === "number" &&
        Number.isInteger(candidate.line) &&
        candidate.line >= 1 &&
        typeof candidate.column === "number" &&
        Number.isInteger(candidate.column) &&
        candidate.column >= 1
    ) {
        return { column: candidate.column, line: candidate.line };
    }
    return undefined;
}
