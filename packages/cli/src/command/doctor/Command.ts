import {
    DOCTOR_SECTIONS,
    doctorReportHasFailure,
    summarizeDoctorChecks,
    type DoctorCheck,
    type DoctorReport,
    type DoctorSection,
} from "@portable-devshell/shared";

import { cliExitCodes } from "../../app/Failure.js";
import type { CliDispatchContext } from "../Dispatch.js";
import type { CliParsedCommand } from "../Parse.js";
import { runControlChecks } from "./ChecksControl.js";
import {
    checkStaleControlSocket,
    resolveWorkerBinaryPath,
    runHostAndConfigChecks,
} from "./ChecksHost.js";
import { runSandboxChecks } from "./ChecksSandbox.js";
import { renderDoctorReport } from "./Render.js";

const QUICK_SECTIONS: readonly DoctorSection[] = [
    "host",
    "config",
    "control",
    "sandbox",
    "instances",
];

export interface RunDoctorReportOptions {
    fix?: boolean;
    instance?: string;
    quick?: boolean;
    sections?: readonly DoctorSection[];
}

export async function runDoctorReport(
    options: RunDoctorReportOptions,
    context: CliDispatchContext,
): Promise<DoctorReport> {
    const quick = options.quick === true;
    const fix = options.fix === true;
    const sections: readonly DoctorSection[] =
        options.sections ?? (quick ? QUICK_SECTIONS : DOCTOR_SECTIONS);
    const want = new Set(sections);
    const checks: DoctorCheck[] = [];

    const hostResult = await runHostAndConfigChecks({
        appVersion: context.version(),
        fix: fix && want.has("host"),
        homeDirectory: context.homeDirectory,
        includeConfig: want.has("config") || want.has("sandbox"),
        includeHost: want.has("host"),
        xdgRuntimeDir: context.xdgRuntimeDir,
    });
    if (want.has("host")) {
        checks.push(...hostResult.checks.filter((c) => c.section === "host"));
    }
    if (want.has("config")) {
        checks.push(...hostResult.checks.filter((c) => c.section === "config"));
    }
    const workerBinaryPath =
        hostResult.workerBinaryPath ??
        (want.has("sandbox") ? await resolveWorkerBinaryPath(context.homeDirectory) : undefined);

    let controlOnline = context.controlNegotiated;
    const needsControl =
        want.has("control") ||
        want.has("network") ||
        want.has("instances") ||
        want.has("extensions");
    if (needsControl && !controlOnline) {
        try {
            await context.negotiate();
            controlOnline = true;
        } catch {
            controlOnline = false;
        }
    }

    const controlResult = await runControlChecks({
        clients: context.clients,
        controlOnline,
        diskConfig: hostResult.diskConfig?.config,
        fix,
        instanceFilter: options.instance,
        quick,
        sections,
    });
    checks.push(...controlResult.checks);

    if (!controlOnline && want.has("control") && context.remoteControl !== true) {
        const staleSocket = await checkStaleControlSocket(context.xdgRuntimeDir, fix);
        if (staleSocket !== undefined) checks.push(staleSocket);
    }

    if (want.has("sandbox")) {
        checks.push(
            ...runSandboxChecks({
                config: controlResult.onlineConfig ?? hostResult.diskConfig?.config,
                instanceFilter: options.instance,
                workerBinaryPath,
            }),
        );
    }

    return {
        checks,
        controlOnline,
        generatedAt: new Date().toISOString(),
        quick,
        sections,
        summary: summarizeDoctorChecks(checks),
        version: context.version(),
    };
}

export async function executeDoctorCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "doctor") return false;

    const report = await runDoctorReport(
        {
            fix: command.fix,
            ...(command.instance === undefined ? {} : { instance: command.instance }),
            quick: command.quick,
            ...(command.sections === undefined ? {} : { sections: command.sections }),
        },
        context,
    );

    context.writeValue(report, renderDoctorReport(report));
    if (doctorReportHasFailure(report, command.strict)) {
        context.setExitCode?.(cliExitCodes.failure);
    }
    return true;
}
