import {
    spawn,
    type ChildProcess,
    type SpawnOptions,
} from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse } from "node:path";

import {
    runtimeErrorCodes,
    StreamChannel,
    type Channel,
    type CommandResult,
    type RemoteError,
} from "@portable-devshell/shared";

import { type ProviderCommandContext, type SpawnFunction } from "./Command.js";
import { createProviderError } from "./Error.js";
import { waitForCommandResult } from "./Command.js";

export class ProcessRunner {
    readonly #spawn: SpawnFunction;

    constructor(spawnFunction: SpawnFunction = spawn) {
        this.#spawn = spawnFunction;
    }

    spawn(
        context: ProviderCommandContext,
        options: SpawnOptions,
        errorCode: string = runtimeErrorCodes.providerFailed,
    ): ChildProcess {
        const [command, ...args] = context.command;
        const spawnOptions: SpawnOptions =
            options.cwd !== undefined
                ? {
                      ...options,
                      windowsHide: options.windowsHide ?? true,
                  }
                : {
                      ...options,
                      cwd: resolveStableWorkerProcessWorkingDirectory(
                          context.instance,
                          options.env,
                      ),
                      windowsHide: options.windowsHide ?? true,
                  };

        try {
            return this.#spawn(command, args, spawnOptions);
        } catch (error) {
            throw this.createError(context, error, { errorCode });
        }
    }

    createChannel(
        child: ChildProcess,
        context: ProviderCommandContext,
    ): Channel {
        const { stdin, stdout, stderr } = child;
        if (stdin === null || stdout === null || stderr === null) {
            try {
                child.kill("SIGTERM");
            } catch {
                // The provider error below is authoritative.
            }
            throw this.createError(
                context,
                new Error(
                    "Worker transport process must expose stdin, stdout, and stderr.",
                ),
            );
        }

        stderr.resume();
        const channel = new StreamChannel(stdout, stdin, {
            closeTransport: () => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill("SIGTERM");
                }
            },
        });
        child.once("error", (error) => {
            channel.close(this.createError(context, error));
        });
        child.once("exit", (code, signal) => {
            if (channel.closed) return;
            if (code === 0) {
                channel.close();
                return;
            }
            channel.close(
                this.createError(
                    context,
                    new Error(
                        `Worker transport process exited with code ${String(code)} signal ${String(signal)}.`,
                    ),
                ),
            );
        });
        return channel;
    }

    async run(
        context: ProviderCommandContext,
        options: SpawnOptions & { input?: Uint8Array },
        errorCode: string = runtimeErrorCodes.providerFailed,
    ): Promise<CommandResult> {
        const { input, ...spawnOptions } = options;
        const child = this.spawn(context, spawnOptions, errorCode);
        const completion = this.wait(child, context);
        if (input === undefined) return await completion;
        if (child.stdin === null) {
            child.kill();
            await completion.catch(() => undefined);
            throw this.createError(context, new Error("Worker connection stdin is unavailable."));
        }
        const stdin = child.stdin;
        const upload = new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                stdin.off("error", onError);
                stdin.off("finish", onFinish);
            };
            const onError = (error: Error) => {
                cleanup();
                reject(this.createError(context, error));
            };
            const onFinish = () => {
                cleanup();
                resolve();
            };
            stdin.once("error", onError);
            stdin.once("finish", onFinish);
            stdin.end(input);
        });
        try {
            const [result] = await Promise.all([completion, upload]);
            return result;
        } catch (error) {
            child.kill();
            throw error;
        }
    }

    async wait(
        child: ChildProcess,
        context: ProviderCommandContext,
    ): Promise<CommandResult> {
        return await waitForCommandResult(child, this.createError, context);
    }

    readonly createError = (
        context: ProviderCommandContext,
        cause: unknown,
        options?: { errorCode?: string; result?: Partial<CommandResult> },
    ): RemoteError => createProviderError(context, cause, options);
}

export function resolveStableWorkerProcessWorkingDirectory(
    instance?: string,
    env?: NodeJS.ProcessEnv,
): string {
    const environment = env ?? process.env;
    const configuredHome = resolveConfiguredHomeDirectory(environment);
    const devshellHome = resolveDevshellHomeDirectory(
        environment,
        configuredHome,
    );
    const candidates: (string | undefined)[] = [];
    if (
        devshellHome !== undefined &&
        instance !== undefined &&
        instance.length > 0 &&
        instance !== "." &&
        instance !== ".." &&
        !/[\\/]/u.test(instance)
    ) {
        candidates.push(join(devshellHome, instance));
    }
    candidates.push(
        devshellHome,
        configuredHome,
        safeHomeDirectory(),
        rootWorkingDirectory(),
    );
    for (const candidate of candidates) {
        if (candidate !== undefined && isExistingDirectory(candidate)) {
            return candidate;
        }
    }
    return rootWorkingDirectory();
}

function resolveConfiguredHomeDirectory(
    environment: NodeJS.ProcessEnv,
): string | undefined {
    if (process.platform === "win32") {
        if (
            typeof environment.USERPROFILE === "string" &&
            environment.USERPROFILE.length > 0
        ) {
            return environment.USERPROFILE;
        }
        if (
            typeof environment.HOMEDRIVE === "string" &&
            environment.HOMEDRIVE.length > 0 &&
            typeof environment.HOMEPATH === "string" &&
            environment.HOMEPATH.length > 0
        ) {
            return `${environment.HOMEDRIVE}${environment.HOMEPATH}`;
        }
        return typeof environment.HOME === "string" && environment.HOME.length > 0
            ? environment.HOME
            : undefined;
    }
    if (typeof environment.HOME === "string" && environment.HOME.length > 0) {
        return environment.HOME;
    }
    return typeof environment.USERPROFILE === "string" &&
        environment.USERPROFILE.length > 0
        ? environment.USERPROFILE
        : undefined;
}

function resolveDevshellHomeDirectory(
    environment: NodeJS.ProcessEnv,
    configuredHome: string | undefined,
): string | undefined {
    if (
        typeof environment.PORTABLE_DEVSHELL_HOME === "string" &&
        environment.PORTABLE_DEVSHELL_HOME.length > 0
    ) {
        return environment.PORTABLE_DEVSHELL_HOME;
    }
    const baseHome = configuredHome ?? safeHomeDirectory();
    return baseHome === undefined ? undefined : join(baseHome, ".devshell");
}

function safeHomeDirectory(): string | undefined {
    try {
        const home = homedir();
        return home.length > 0 ? home : undefined;
    } catch {
        return undefined;
    }
}

function rootWorkingDirectory(): string {
    return parse(process.execPath).root || "/";
}

function isExistingDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}
