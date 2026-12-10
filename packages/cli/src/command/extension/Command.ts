import { resolve } from "node:path";

import { CliRenderError } from "../../app/Failure.js";
import type { CliDispatchContext } from "../Dispatch.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderExtensionList, renderExtensionUsage } from "./Render.js";

export function parseExtensionCommand(
    argv: readonly string[],
): CliParsedCommand {
    if (argv.length === 0) return { kind: "extension.help" };
    if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h")
        return expectNoExtra(argv, { kind: "extension.help" });
    switch (argv[0]) {
        case "list":
            if (argv.length === 1)
                return { json: false, kind: "extension.list" };
            if (argv.length === 2 && argv[1] === "--json")
                return { json: true, kind: "extension.list" };
            throw CliRenderError.usage("extension list accepts only [--json]");
        case "install":
        case "update":
            if (argv.length !== 2)
                throw CliRenderError.usage(
                    `extension ${argv[0]} requires <bundle-or-directory>`,
                );
            return {
                kind: "extension.install",
                source: required(
                    argv[1],
                    `extension ${argv[0]} source is required`,
                ),
            };
        case "remove": {
            if (argv.length < 2 || argv.length > 3)
                throw CliRenderError.usage(
                    "extension remove requires <extensionId> [--purge]",
                );
            const purge = argv[2] === "--purge";
            if (argv[2] !== undefined && !purge)
                throw CliRenderError.usage(
                    `Unknown extension remove option: ${argv[2]}`,
                );
            return {
                extensionId: extensionId(argv[1]),
                kind: "extension.remove",
                purge,
            };
        }
        case "inspect":
            if (argv.length !== 2)
                throw CliRenderError.usage(
                    "extension inspect requires <extensionId>",
                );
            return {
                extensionId: extensionId(argv[1]),
                kind: "extension.inspect",
            };
        case "disable": {
            if (argv.length < 2 || argv.length > 3)
                throw CliRenderError.usage(
                    "extension disable requires <extensionId> [--cascade]",
                );
            const cascade = argv[2] === "--cascade";
            if (argv[2] !== undefined && !cascade)
                throw CliRenderError.usage(
                    `Unknown extension disable option: ${argv[2]}`,
                );
            return {
                ...(cascade ? { cascade: true } : {}),
                extensionId: extensionId(argv[1]),
                kind: "extension.disable",
            };
        }
        case "enable":
        case "reload":
            if (argv.length !== 2)
                throw CliRenderError.usage(
                    `extension ${argv[0]} requires <extensionId>`,
                );
            return {
                extensionId: extensionId(argv[1]),
                kind: `extension.${argv[0]}`,
            } as CliParsedCommand;
        default:
            throw CliRenderError.usage(
                `Unknown extension command: ${argv[0] ?? ""}`.trim(),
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
        case "extension.install":
            context.writeJson(
                await withTtySpinner(
                    context.stderr,
                    `Installing extension from ${command.source}`,
                    async () =>
                        await context.clients.extension.install(
                            resolve(command.source),
                        ),
                ),
            );
            return true;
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
                    return await context.clients.cli.command(
                        command.commandId,
                        command.args,
                        {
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
