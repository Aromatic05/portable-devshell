import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { parse } from "node:path";
import { fileURLToPath } from "node:url";

import {
    ControlLogger,
    ControlPathHome,
    ControlPidFile,
    ControlSocketFile,
} from "@portable-devshell/shared";

import { Control } from "../Control.js";
import { ControlFactory } from "../Factory.js";
import { CONTROL_BUILTIN_EXTENSION_SOURCES_ENV } from "../extension/Public.js";

export interface ControlDaemonOptions {
    homeDirectory?: string;
    noSandbox?: boolean;
    logger?: ControlLogger;
    pidFile?: ControlPidFile;
    control?: Control;
    socketFile?: ControlSocketFile;
    xdgRuntimeDir?: string;
}

export class ControlDaemon {
    readonly #logger: ControlLogger;
    readonly #pidFile: ControlPidFile;
    readonly #control: Control;
    readonly #socketFile: ControlSocketFile;
    #operationTail: Promise<void> = Promise.resolve();
    #started = false;

    constructor(options: ControlDaemonOptions = {}) {
        this.#logger =
            options.logger ?? new ControlLogger(options.homeDirectory);
        this.#pidFile =
            options.pidFile ?? new ControlPidFile(options.homeDirectory);
        this.#control =
            options.control ??
            new Control({
                ...(options.noSandbox === true ? { factory: new ControlFactory({ extensionSandbox: false }) } : {}),
                homeDirectory: options.homeDirectory,
                startupDiagnostic: writeStartupDiagnostic,
                xdgRuntimeDir: options.xdgRuntimeDir,
            });
        this.#socketFile =
            options.socketFile ?? new ControlSocketFile(options.xdgRuntimeDir);
    }

    async start(): Promise<void> {
        await this.#runExclusive(async () => await this.#start());
    }

    async #start(): Promise<void> {
        if (this.#started) return;
        writeStartupDiagnostic("control daemon start started");
        await this.#socketFile.ensureRuntimeDir();
        writeStartupDiagnostic("control daemon runtime directory ready");
        await this.#control.start();
        writeStartupDiagnostic("control server ready");
        this.#started = true;
        try {
            await this.#pidFile.write();
            await this.#logger.info("control server started");
            writeStartupDiagnostic("control daemon start completed");
        } catch (error) {
            try {
                await this.#control.stop();
                this.#started = false;
            } catch (rollbackError) {
                throw new AggregateError(
                    [error, rollbackError],
                    "Control daemon startup rollback failed.",
                );
            }
            throw error;
        }
    }

    async stop(reason?: string): Promise<void> {
        await this.#runExclusive(async () => await this.#stop(reason));
    }

    async #stop(reason?: string): Promise<void> {
        if (!this.#started) return;
        const failures: unknown[] = [];
        const stoppingMessage =
            reason !== undefined && reason.length > 0
                ? `control server stopping (${reason})`
                : "control server stopping";
        await this.#logger
            .info(stoppingMessage)
            .catch((error) => failures.push(error));
        try {
            await this.#control.stop();
            this.#started = false;
        } catch (error) {
            failures.push(error);
        }
        if (!this.#started) {
            await this.#logger
                .info("control server stopped")
                .catch((error) => failures.push(error));
        }
        if (failures.length > 0) {
            throw new AggregateError(
                failures,
                "Control server failed to stop cleanly.",
            );
        }
    }

    async #runExclusive<T>(factory: () => Promise<T>): Promise<T> {
        const operation = this.#operationTail.then(factory, factory);
        this.#operationTail = operation.then(
            () => undefined,
            () => undefined,
        );
        return await operation;
    }
}

export function controlDaemonModulePath(): string {
    return fileURLToPath(import.meta.url);
}

export function resolveControlDaemonWorkingDirectory(
    homeDirectory?: string,
): string {
    const controlHomeDir = new ControlPathHome(homeDirectory).controlHomeDir;
    try {
        mkdirSync(controlHomeDir, { recursive: true });
        if (isExistingDirectory(controlHomeDir)) return controlHomeDir;
    } catch {
        // Fall back to an existing persistent directory below.
    }
    for (const candidate of [
        homeDirectory,
        safeHomeDirectory(),
        rootWorkingDirectory(),
    ]) {
        if (candidate !== undefined && isExistingDirectory(candidate)) {
            return candidate;
        }
    }
    return rootWorkingDirectory();
}

export function ensureControlDaemonWorkingDirectory(
    homeDirectory?: string,
): string {
    const candidates = [
        resolveControlDaemonWorkingDirectory(homeDirectory),
        homeDirectory,
        safeHomeDirectory(),
        rootWorkingDirectory(),
    ];
    for (const candidate of candidates) {
        if (candidate === undefined || candidate.length === 0) continue;
        try {
            process.chdir(candidate);
            return candidate;
        } catch {
            // Try the next stable fallback directory.
        }
    }
    return rootWorkingDirectory();
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    if (args.length !== 0 && !(args.length === 1 && args[0] === "--no-sandbox"))
        throw new Error("Unknown Control daemon arguments.");
    const noSandbox = args[0] === "--no-sandbox";
    ensureControlDaemonWorkingDirectory();
    if (noSandbox) console.warn("Extension Sandbox disabled: extensions execute with Control process privileges.");
    const daemon = new ControlDaemon({ noSandbox });
    // ControlFactory has already captured builtin extension sources; scrub the
    // env var so spawned Workers and child shells never inherit this daemon's
    // versioned extension paths.
    delete process.env[CONTROL_BUILTIN_EXTENSION_SOURCES_ENV];
    const stopAndExit = (signal: NodeJS.Signals) => {
        void daemon.stop(`signal: ${signal}`).then(
            () => process.exit(0),
            (error) => {
                console.error(error);
                process.exit(1);
            },
        );
    };
    process.once("SIGINT", () => stopAndExit("SIGINT"));
    process.once("SIGTERM", () => stopAndExit("SIGTERM"));
    await daemon.start();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    await main().catch((error) => {
        return new ControlLogger()
            .error(renderStartupFailure(error))
            .catch(() => undefined)
            .finally(() => {
                console.error(error);
                process.exit(1);
            });
    });
}

function renderStartupFailure(error: unknown): string {
    if (
        error instanceof Error &&
        typeof error.stack === "string" &&
        error.stack.length > 0
    ) {
        return `control server failed to start\n${error.stack}`;
    }
    return `control server failed to start\n${String(error)}`;
}

function writeStartupDiagnostic(message: string): void {
    process.stderr.write(`[${new Date().toISOString()}] STARTUP ${message}\n`);
}

function isExistingDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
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
