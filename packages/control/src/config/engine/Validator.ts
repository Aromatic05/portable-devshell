import {
    ConfigInputError,
    createRemoteError,
    controlErrorCodes,
    formatConfigPath,
    validateConfigSemantics,
    type ControlConfig,
} from "@portable-devshell/shared";

function configInputToRemoteError(
    error: ConfigInputError,
    code: string = controlErrorCodes.configInvalid,
) {
    return createRemoteError({
        code,
        cause: error,
        details: {
            fieldPath: formatConfigPath(error.issue.path),
            issueCode: error.issue.code,
            phase: error.issue.phase,
        },
        message: error.message,
        retryable: false,
    });
}

export function readConfigInput<T>(read: () => T): T {
    try {
        return read();
    } catch (error) {
        if (!(error instanceof ConfigInputError)) throw error;
        throw configInputToRemoteError(error);
    }
}

export class ControlConfigValidator {
    validate(config: ControlConfig): ControlConfig {
        try {
            return validateConfigSemantics(config);
        } catch (error) {
            if (isStructuredConfigError(error)) throw error;
            if (error instanceof ConfigInputError) {
                throw configInputToRemoteError(error, controlErrorCodes.configValidationFailed);
            }
            throw createRemoteError({
                code: controlErrorCodes.configValidationFailed,
                cause: error,
                details: { phase: "semantic" },
                message: error instanceof Error ? error.message : String(error),
                retryable: false,
            });
        }
    }
}

function isStructuredConfigError(error: unknown): error is { code: string } {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
    );
}
