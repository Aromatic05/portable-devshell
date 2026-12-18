import { CliRenderError } from "../app/Failure.js";

export const CliArgs = Object.freeze({
    expectNoExtra<T>(argv: readonly string[], value: T): T {
        if (argv.length !== 1) throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
        return value;
    },
    positiveInt(
        value: string,
        flag: string,
        options?: { readonly max?: number; readonly min?: number },
    ): number {
        const min = options?.min ?? 1;
        const max = options?.max;
        if (!/^\d+$/u.test(value)) {
            throw CliRenderError.usage(
                options?.min !== undefined
                    ? `${flag} must be an integer >= ${min}`
                    : `${flag} must be a positive integer`,
            );
        }
        const parsed = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
            throw CliRenderError.usage(
                max !== undefined
                    ? `${flag} must be an integer between ${min} and ${max}`
                    : `${flag} must be a positive integer`,
            );
        }
        return parsed;
    },
    requireOptionValue(argv: readonly string[], index: number, flag: string): string {
        const value = argv[index];
        if (value === undefined || value.length === 0) {
            throw CliRenderError.usage(`${flag} requires a value`);
        }
        return value;
    },
    required(value: string | undefined, message: string): string {
        if (value) return value;
        throw CliRenderError.usage(message);
    },
});
