import { parseArgs } from "node:util";

export interface CliOptionSpec {
    readonly default?: boolean | string | readonly boolean[] | readonly string[];
    readonly multiple?: boolean;
    readonly short?: string;
    readonly type: "boolean" | "string";
}

export type CliOptionMap = Readonly<Record<string, CliOptionSpec>>;

export type CliOptionValue<Spec extends CliOptionSpec> = Spec["multiple"] extends true
    ? Spec["type"] extends "boolean"
        ? boolean[]
        : string[]
    : Spec["type"] extends "boolean"
      ? boolean | undefined
      : string | undefined;

export type ParsedCliOptionValues<Options extends CliOptionMap> = {
    [K in keyof Options]: CliOptionValue<Options[K]>;
};

export interface ParsedGnuArgs<Options extends CliOptionMap> {
    readonly positionals: readonly string[];
    readonly values: ParsedCliOptionValues<Options>;
}

export interface ExtractedGnuOptions<Options extends CliOptionMap> {
    readonly rest: readonly string[];
    readonly values: ParsedCliOptionValues<Options>;
}

export interface ResolveCliInstanceOptions {
    readonly availableInstances?: readonly string[];
    readonly boundInstance?: string;
    readonly command?: string;
    readonly defaultInstance?: string;
    readonly flag?: string;
    readonly invalidDefaultInstance?: string;
}

/**
 * Parse argv using GNU `getopt_long`-style permutation semantics via Node's `util.parseArgs`.
 * Options and positional arguments may appear in any order until `--`.
 */
export function parseGnuArgs<const Options extends CliOptionMap>(
    args: readonly string[],
    options: Options,
    config: {
        readonly allowPositionals?: boolean;
        readonly strict?: boolean;
    } = {},
): ParsedGnuArgs<Options> {
    const nodeOptions: Record<
        string,
        {
            default?: boolean | string | string[] | boolean[];
            multiple?: boolean;
            short?: string;
            type: "boolean" | "string";
        }
    > = {};
    for (const [name, spec] of Object.entries(options)) {
        nodeOptions[name] = {
            type: spec.type,
            ...(spec.short === undefined ? {} : { short: spec.short }),
            ...(spec.multiple === undefined ? {} : { multiple: spec.multiple }),
            ...(spec.default === undefined
                ? {}
                : {
                      default: Array.isArray(spec.default)
                          ? ([...spec.default] as string[] | boolean[])
                          : (spec.default as boolean | string),
                  }),
        };
    }

    try {
        const parsed = parseArgs({
            allowPositionals: config.allowPositionals ?? true,
            args: [...args],
            options: nodeOptions,
            strict: config.strict ?? true,
        });
        const values: Record<string, unknown> = {};
        for (const [name, spec] of Object.entries(options)) {
            const raw = parsed.values[name];
            if (spec.multiple === true) {
                values[name] = Array.isArray(raw) ? [...raw] : [];
            } else {
                values[name] = raw;
            }
        }
        return {
            positionals: parsed.positionals,
            values: values as ParsedCliOptionValues<Options>,
        };
    } catch (error) {
        if (error instanceof Error) {
            throw new Error(error.message);
        }
        throw error;
    }
}

/**
 * Extract declared global/shared GNU-style options from any position in `argv`
 * (respecting `--` termination), returning remaining tokens in original order
 * for subcommand routing or downstream strict parsing.
 */
export function extractGnuOptions<const Options extends CliOptionMap>(
    args: readonly string[],
    options: Options,
): ExtractedGnuOptions<Options> {
    const byShort = new Map<string, { name: string; spec: CliOptionSpec }>();
    const values: Record<string, unknown> = {};
    const seen = new Set<string>();

    for (const [name, spec] of Object.entries(options)) {
        if (spec.short !== undefined) {
            byShort.set(spec.short, { name, spec });
        }
        if (spec.multiple === true) {
            values[name] = Array.isArray(spec.default) ? [...spec.default] : [];
        } else if (spec.default !== undefined) {
            values[name] = spec.default;
        }
    }

    const recordValue = (name: string, spec: CliOptionSpec, value: boolean | string): void => {
        if (spec.multiple === true) {
            (values[name] as unknown[]).push(value);
            return;
        }
        if (seen.has(name)) {
            throw new Error(`Duplicate --${name} option.`);
        }
        seen.add(name);
        values[name] = value;
    };

    const rest: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const token = args[i]!;
        if (token === "--") {
            rest.push(...args.slice(i));
            break;
        }

        if (token.startsWith("--") && token.length > 2) {
            const eq = token.indexOf("=");
            const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
            const spec = options[name];
            if (spec === undefined) {
                rest.push(token);
                continue;
            }
            if (spec.type === "boolean") {
                if (eq !== -1) {
                    throw new Error(`Option --${name} does not take a value.`);
                }
                recordValue(name, spec, true);
                continue;
            }
            const value = eq === -1 ? args[i + 1] : token.slice(eq + 1);
            if (eq === -1) {
                if (value === undefined) {
                    throw new Error(`Option --${name} requires a value.`);
                }
                i += 1;
            }
            recordValue(name, spec, value!);
            continue;
        }

        if (token.startsWith("-") && token.length > 1 && !token.startsWith("--")) {
            const first = token[1]!;
            const match = byShort.get(first);
            if (match !== undefined) {
                if (match.spec.type === "string") {
                    const inline = token.slice(2);
                    const value = inline.length > 0 ? inline : args[i + 1];
                    if (inline.length === 0) {
                        if (value === undefined) {
                            throw new Error(`Option -${first} (--${match.name}) requires a value.`);
                        }
                        i += 1;
                    }
                    recordValue(match.name, match.spec, value!);
                    continue;
                }
                // Check if every char in the short cluster is a declared boolean short flag.
                const chars = [...token.slice(1)];
                if (chars.every((ch) => byShort.get(ch)?.spec.type === "boolean")) {
                    for (const ch of chars) {
                        const entry = byShort.get(ch)!;
                        recordValue(entry.name, entry.spec, true);
                    }
                    continue;
                }
            }
        }

        rest.push(token);
    }

    return {
        rest,
        values: values as ParsedCliOptionValues<Options>,
    };
}

/**
 * Resolve target instance for native or model CLI commands.
 * - Model commands always bind to `boundInstance` and reject `--instance`.
 * - Native commands prefer explicit `--instance`, then `defaultInstance` (resolved by
 *   Control from `DEVSHELL_INSTANCE`, `control.defaultInstance`, live local `createdAt`
 *   ordering, or a single enabled instance).
 */
export function resolveCliInstance(options: ResolveCliInstanceOptions): string {
    const label = options.command ? ` ${options.command}` : "";
    const flag = options.flag?.trim();
    if (options.boundInstance !== undefined) {
        if (options.flag !== undefined) {
            throw new Error(
                `The model${label} command binds to its current instance; omit --instance.`,
            );
        }
        return options.boundInstance;
    }
    if (options.flag !== undefined) {
        if (!flag) {
            throw new Error("Specify a non-empty value for --instance.");
        }
        return flag;
    }
    const resolvedDefault = options.defaultInstance?.trim();
    if (resolvedDefault) {
        return resolvedDefault;
    }
    const invalidDefault = options.invalidDefaultInstance?.trim();
    if (invalidDefault) {
        throw new Error(
            `Configured control.defaultInstance "${invalidDefault}" is disabled or does not exist; specify --instance <name>, set DEVSHELL_INSTANCE, or update control.defaultInstance.`,
        );
    }
    const candidates = (options.availableInstances ?? []).filter(
        (name) => name.trim().length > 0,
    );
    if (candidates.length > 1) {
        throw new Error(
            `Multiple instances available (${candidates.join(", ")}); specify --instance <name> or set DEVSHELL_INSTANCE.`,
        );
    }
    throw new Error(
        'No default instance available; specify --instance <name>, set DEVSHELL_INSTANCE, or run "devshell init".',
    );
}
