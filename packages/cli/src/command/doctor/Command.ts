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
import { runHostAndConfigChecks } from "./ChecksHost.js";
import { runSandboxChecks } from "./ChecksSandbox.js";
import { renderDoctorReport } from "./Render.js";

const QUICK_SECTIONS: readonly DoctorSection[] = [
    "host",
    "config",
    "control",
    "sandbox",
    "instances",
];

export async function executeDoctorCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "doctor") return false;

    const sections: readonly DoctorSection[] =
        command.sections ??
        (command.quick ? QUICK_SECTIONS : DOCTOR_SECTIONS);
    const want = new Set(sections);
    const checks: DoctorCheck[] = [];

    const hostResult = await runHostAndConfigChecks({
        appVersion: context.version(),
        fix: command.fix,
        homeDirectory: context.homeDirectory,
        includeConfig: want.has("config"),
        includeHost: want.has("host") || want.has("sandbox"),
        xdgRuntimeDir: context.xdgRuntimeDir,
    });
    if (want.has("host")) {
        checks.push(...hostResult.checks.filter((c) => c.section === "host"));
    }
    if (want.has("config")) {
        checks.push(...hostResult.checks.filter((c) => c.section === "config"));
    }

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
        instanceFilter: command.instance,
        quick: command.quick,
        sections,
    });
    checks.push(...controlResult.checks);

    if (want.has("sandbox")) {
        checks.push(
            ...runSandboxChecks({
                config:
                    controlResult.onlineConfig ?? hostResult.diskConfig?.config,
                instanceFilter: command.instance,
                workerBinaryPath: hostResult.workerBinaryPath,
            }),
        );
    }

    const report: DoctorReport = {
        checks,
        controlOnline,
        generatedAt: new Date().toISOString(),
        quick: command.quick,
        sections,
        summary: summarizeDoctorChecks(checks),
        version: context.version(),
    };

    context.writeValue(report, renderDoctorReport(report));
    if (doctorReportHasFailure(report, command.strict)) {
        context.setExitCode?.(cliExitCodes.failure);
    }
    return true;
}
