import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { CliRenderError } from "../../app/Failure.js";
import type { CliDispatchContext } from "../Dispatch.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderExtensionList, renderExtensionUsage } from "./Render.js";

function parseSubcommandArgs(
    subcommand: string,
    argv: readonly string[],
    options: Record<string, { short?: string; type: "boolean" | "string" }>,
): { positionals: string[]; values: Record<string, boolean | string | undefined> } {
    try {
        const parsed = parseArgs({
            allowPositionals: true,
            args: [...argv],
            options,
            strict: true,
        });
        return {
            positionals: parsed.positionals,
            values: parsed.values as Record<string, boolean | string | undefined>,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const unknownMatch = /^Unknown option '([^']+)'/u.exec(message);
        if (unknownMatch !== null) {
            throw CliRenderError.usage(
                `Unknown extension ${subcommand} option: ${unknownMatch[1]}`,
            );
        }
        throw CliRenderError.usage(message);
    }
}

export function parseExtensionCommand(
    argv: readonly string[],
): CliParsedCommand {
    if (argv.length === 0) return { kind: "extension.help" };
    if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h")
        return expectNoExtra(argv, { kind: "extension.help" });
    const subcommand = argv[0];
    const rest = argv.slice(1);
    switch (subcommand) {
        case "list": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                json: { type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length > 0)
                throw CliRenderError.usage("extension list accepts only [--json]");
            return { json: parsed.values.json === true, kind: "extension.list" };
        }
        case "install":
        case "update": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                instance: { short: "i", type: "string" },
                "no-runtime": { type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    `extension ${subcommand} requires <bundle-or-product-directory> [--instance <name>] [--no-runtime]`,
                );
            const targetInstance =
                typeof parsed.values.instance === "string"
                    ? parsed.values.instance.trim()
                    : undefined;
            if (parsed.values.instance !== undefined && !targetInstance) {
                throw CliRenderError.usage("Specify a non-empty value for --instance.");
            }
            return {
                ...(targetInstance === undefined ? {} : { instance: targetInstance }),
                kind: "extension.install",
                ...(parsed.values["no-runtime"] === true ? { noRuntime: true } : {}),
                source: required(
                    parsed.positionals[0],
                    `extension ${subcommand} source is required`,
                ),
            };
        }
        case "remove": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                purge: { type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    "extension remove requires <extensionId> [--purge]",
                );
            return {
                extensionId: extensionId(parsed.positionals[0]),
                kind: "extension.remove",
                purge: parsed.values.purge === true,
            };
        }
        case "inspect": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    "extension inspect requires <extensionId>",
                );
            return {
                extensionId: extensionId(parsed.positionals[0]),
                kind: "extension.inspect",
            };
        }
        case "disable": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                cascade: { type: "boolean" },
                help: { short: "h", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    "extension disable requires <extensionId> [--cascade]",
                );
            return {
                ...(parsed.values.cascade === true ? { cascade: true } : {}),
                extensionId: extensionId(parsed.positionals[0]),
                kind: "extension.disable",
            };
        }
        case "enable":
        case "reload": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    `extension ${subcommand} requires <extensionId>`,
                );
            return {
                extensionId: extensionId(parsed.positionals[0]),
                kind: `extension.${subcommand}`,
            } as CliParsedCommand;
        }
        default:
            throw CliRenderError.usage(
                `Unknown extension command: ${subcommand ?? ""}`.trim(),
            );
    }
}

export function parseExtensionCliCommand(
    argv: readonly string[],
): CliParsedCommand {
    return {
        args: [...argv.slice(1)],
        commandId: cliCommandId(argv[0]),
        kind: "cli.command",
    };
}

export async function executeExtensionCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "extension.help":
            context.stdout.write(`${renderExtensionUsage()}\n`);
            return true;
        case "extension.list": {
            const records = await context.clients.extension.list();
            if (command.json) context.writeJson(records);
            else context.writeRecords(records, renderExtensionList(records));
            return true;
        }
        case "extension.install": {
            const resolvedSource = await resolveExtensionInstallSource(command.source);
            const record = await withTtySpinner(
                context.stderr,
                `Installing extension from ${command.source}`,
                async () =>
                    await context.clients.extension.install(
                        resolvedSource.extensionSource,
                    ),
            );
            if (
                resolvedSource.runtimeDirectory !== undefined &&
                command.noRuntime !== true &&
                record.enabled
            ) {
                const runtimeDirectory = resolvedSource.runtimeDirectory;
                const envDefaultInstance = process.env.DEVSHELL_INSTANCE?.trim();
                const runtimeArgv =
                    command.instance !== undefined
                        ? ["runtime", "install", command.instance, runtimeDirectory]
                        : ["runtime", "install", runtimeDirectory];
                try {
                    const runtimeResult = await withTtySpinner(
                        context.stderr,
                        `Installing ${record.id} runtime from ${runtimeDirectory}`,
                        async () =>
                            await context.clients.cli.command(
                                record.id,
                                runtimeArgv,
                                {
                                    ...(command.instance === undefined &&
                                    envDefaultInstance
                                        ? { defaultInstance: envDefaultInstance }
                                        : {}),
                                    workingDirectory: process.cwd(),
                                },
                            ),
                    );
                    context.writeJson({
                        ...record,
                        runtimeInstall: {
                            directory: runtimeDirectory,
                            ...(command.instance === undefined
                                ? {}
                                : { instance: command.instance }),
                            result:
                                runtimeResult.kind === "json"
                                    ? (runtimeResult.value ?? null)
                                    : (runtimeResult.text ?? ""),
                            status: "installed",
                        },
                    });
                    return true;
                } catch (error) {
                    const reason =
                        error instanceof Error ? error.message : String(error);
                    context.writeJson({
                        ...record,
                        runtimeInstall: {
                            directory: runtimeDirectory,
                            hint: `Run "devshell ${record.id} runtime install ${command.instance ?? "<instance>"} ${runtimeDirectory}" once the target instance is ready.`,
                            reason,
                            status: "skipped",
                        },
                    });
                    return true;
                }
            }
            context.writeJson(record);
            return true;
        }
        case "extension.remove":
            context.writeJson(
                await context.clients.extension.remove(
                    command.extensionId,
                    command.purge,
                ),
            );
            return true;
        case "extension.inspect":
            context.writeJson(
                await context.clients.extension.get(command.extensionId),
            );
            return true;
        case "extension.enable":
            context.writeJson(
                await context.clients.extension.enable(command.extensionId),
            );
            return true;
        case "extension.disable":
            context.writeJson(
                await context.clients.extension.disable(
                    command.extensionId,
                    command.cascade ? { cascade: true } : undefined,
                ),
            );
            return true;
        case "extension.reload":
            context.writeJson(
                await context.clients.extension.reload(command.extensionId),
            );
            return true;
        case "cli.command": {
            const label = ["devshell", command.commandId, ...command.args]
                .slice(0, 5)
                .join(" ");
            const result = await withTtySpinner(
                context.stderr,
                `Running ${label}`,
                async (pauseSpinner) => {
                    const wrapRelay = (target: CliTextSink): CliTextSink => ({
                        write(chunk: string) {
                            pauseSpinner();
                            target.write(chunk);
                        },
                    });
                    const envDefaultInstance = process.env.DEVSHELL_INSTANCE?.trim();
                    return await context.clients.cli.command(
                        command.commandId,
                        command.args,
                        {
                            ...(envDefaultInstance
                                ? { defaultInstance: envDefaultInstance }
                                : {}),
                            relay: {
                                input: context.stdin,
                                stderr: wrapRelay(context.stderr),
                                stdout: wrapRelay(
                                    context.outputFormat === "text"
                                        ? context.stdout
                                        : context.stderr,
                                ),
                            },
                            workingDirectory: process.cwd(),
                        },
                    );
                },
            );
            if (result.kind === "text") {
                const text = result.text ?? "";
                context.writeValue(
                    text,
                    text.endsWith("\n") ? text : `${text}\n`,
                );
            } else if (
                context.outputFormat === "text" &&
                result.text !== undefined
            ) {
                context.stdout.write(
                    result.text.endsWith("\n")
                        ? result.text
                        : `${result.text}\n`,
                );
            } else context.writeJson(result.value ?? null);
            return true;
        }
        default:
            return false;
    }
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_DELAY_MS = 250;
const SPINNER_INTERVAL_MS = 80;

interface CliTextSink {
    isTTY?: boolean;
    write(chunk: string): void;
}

async function withTtySpinner<T>(
    stderr: CliTextSink,
    label: string,
    action: (pauseSpinner: () => void) => Promise<T>,
): Promise<T> {
    if (stderr.isTTY !== true) {
        return await action(() => undefined);
    }
    let frame = 0;
    let active = false;
    let paused = false;
    const startedAt = Date.now();
    let interval: NodeJS.Timeout | undefined;

    const clear = () => {
        if (!active) return;
        stderr.write("\r\x1b[2K");
        active = false;
    };

    const render = () => {
        if (paused) return;
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        const suffix = elapsedSec > 0 ? ` (${elapsedSec}s)` : "";
        const glyph = SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!;
        frame += 1;
        stderr.write(`\r\x1b[2K${glyph} ${label}...${suffix}`);
        active = true;
    };

    const delay = setTimeout(() => {
        if (paused) return;
        render();
        interval = setInterval(render, SPINNER_INTERVAL_MS);
        interval.unref();
    }, SPINNER_DELAY_MS);
    delay.unref();

    const pauseSpinner = () => {
        paused = true;
        clearTimeout(delay);
        if (interval !== undefined) {
            clearInterval(interval);
            interval = undefined;
        }
        clear();
    };

    try {
        return await action(pauseSpinner);
    } finally {
        pauseSpinner();
    }
}

function cliCommandId(value: string | undefined): string {
    const id = required(value, "CLI command id is required");
    if (/^[a-z][a-z0-9-]*$/u.test(id)) return id;
    throw CliRenderError.usage("CLI command id must match [a-z][a-z0-9-]*");
}

function extensionId(value: string | undefined): string {
    const id = required(value, "extension id is required");
    if (/^[a-z][a-z0-9-]*$/u.test(id)) return id;
    throw CliRenderError.usage("extension id must match [a-z][a-z0-9-]*");
}

function required(value: string | undefined, message: string): string {
    if (value) return value;
    throw CliRenderError.usage(message);
}

function expectNoExtra<T extends CliParsedCommand>(
    argv: readonly string[],
    value: T,
): T {
    if (argv.length !== 1)
        throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
    return value;
}

async function pathExists(target: string): Promise<boolean> {
    try {
        await access(target);
        return true;
    } catch {
        return false;
    }
}

export async function resolveExtensionInstallSource(
    rawSource: string,
): Promise<{ extensionSource: string; runtimeDirectory?: string }> {
    const resolved = resolve(rawSource);
    const nestedExtension = join(resolved, "extension");
    const nestedRuntime = join(resolved, "runtime");
    if (await pathExists(join(nestedExtension, "devshell-extension.json"))) {
        const hasRuntime = await pathExists(join(nestedRuntime, "runtime.json"));
        return {
            extensionSource: nestedExtension,
            ...(hasRuntime ? { runtimeDirectory: nestedRuntime } : {}),
        };
    }
    if (await pathExists(join(resolved, "devshell-extension.json"))) {
        const siblingRuntime = join(dirname(resolved), "runtime");
        const hasSiblingRuntime = await pathExists(
            join(siblingRuntime, "runtime.json"),
        );
        return {
            extensionSource: resolved,
            ...(hasSiblingRuntime ? { runtimeDirectory: siblingRuntime } : {}),
        };
    }
    return { extensionSource: resolved };
}
