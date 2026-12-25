import type { ExtensionContext } from "@portable-devshell/extension";
import {
    applications,
    pages as webPages,
    type WebPageBinding,
    type WebPageSnapshot,
    type WebPageTone,
} from "@portable-devshell/extension/web";

import { HarnessDaemonSupervisor, type HarnessDaemonState } from "./DaemonSupervisor.js";

const HARNESS_APPLICATION_ID = "harness";
const HARNESS_WEB_PATH = "/web/extensions/harness/";

let activeSupervisor: HarnessDaemonSupervisor | undefined;

export async function activate(context: ExtensionContext): Promise<void> {
    if (activeSupervisor !== undefined) {
        throw new Error("Harness Extension is already active in this generation.");
    }
    const processes = context.capabilities.processes;
    if (processes === undefined) {
        throw new Error("Harness Extension requires the processes capability.");
    }

    const supervisor = new HarnessDaemonSupervisor({
        codeDirectory: context.paths.codeDirectory,
        logger: context.logger,
        processes,
        ...(context.capabilities.secrets === undefined
            ? {}
            : { secrets: context.capabilities.secrets }),
        stateDirectory: context.paths.stateDirectory,
    });

    context.register(
        applications,
        HARNESS_APPLICATION_ID,
        Object.freeze({
            source: Object.freeze({
                kind: "endpoint" as const,
                resolve: async () => await supervisor.ensureUpstream(),
            }),
        }),
    );

    context.register(webPages, HARNESS_APPLICATION_ID, createHarnessWebPage(supervisor));
    activeSupervisor = supervisor;
}

export async function deactivate(): Promise<void> {
    const supervisor = activeSupervisor;
    activeSupervisor = undefined;
    await supervisor?.stop();
}

function createHarnessWebPage(supervisor: HarnessDaemonSupervisor): WebPageBinding {
    return async (request, invocation) => {
        invocation.signal.throwIfAborted();
        if (request.kind === "action") {
            if (request.actionId === "restart") {
                await supervisor.restart();
            } else {
                throw new TypeError(`Unknown Harness action: ${request.actionId}`);
            }
        }
        return renderStatusSnapshot(supervisor);
    };
}

function renderStatusSnapshot(supervisor: HarnessDaemonSupervisor): WebPageSnapshot {
    const status = supervisor.status();
    const detail =
        status.lastError ??
        (status.startedAt !== undefined
            ? `Running since ${status.startedAt}`
            : "Idle (starts on first request)");
    return {
        tables: [
            {
                columns: [
                    { id: "service", label: "Service" },
                    { id: "state", label: "State" },
                    { id: "endpoint", label: "Endpoint" },
                    { id: "webui", label: "WebUI" },
                    { id: "detail", label: "Detail" },
                ],
                id: "daemon",
                rows: [
                    {
                        actions: [{ id: "restart", label: "Restart" }],
                        cells: {
                            detail: {
                                text: detail,
                                ...(status.lastError === undefined
                                    ? {}
                                    : { tone: "danger" as const }),
                            },
                            endpoint: {
                                text:
                                    status.port !== undefined
                                        ? `127.0.0.1:${status.port}`
                                        : "not started",
                            },
                            service: { text: "harness-daemon" },
                            state: {
                                text: status.state,
                                tone: stateTone(status.state),
                            },
                            webui: {
                                href: HARNESS_WEB_PATH,
                                text: "Open Harness",
                            },
                        },
                        id: HARNESS_APPLICATION_ID,
                    },
                ],
                title: "Harness Daemon",
            },
        ],
    };
}

function stateTone(state: HarnessDaemonState): WebPageTone {
    if (state === "running") return "success";
    if (state === "starting") return "warning";
    if (state === "failed") return "danger";
    return "normal";
}
