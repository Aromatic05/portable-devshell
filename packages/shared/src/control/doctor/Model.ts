import type { JsonValue } from "../../types/Json.js";

export const DOCTOR_SECTIONS = [
    "host",
    "config",
    "control",
    "network",
    "sandbox",
    "instances",
    "extensions",
] as const;

export type DoctorSection = (typeof DOCTOR_SECTIONS)[number];

export type DoctorSeverity = "fail" | "pass" | "skip" | "warn";

export interface DoctorCheck {
    readonly detail?: Readonly<Record<string, JsonValue>>;
    readonly fixable?: boolean;
    readonly fixed?: boolean;
    readonly hint?: string;
    readonly id: string;
    readonly section: DoctorSection;
    readonly severity: DoctorSeverity;
    readonly summary: string;
}

export interface DoctorSummary {
    readonly fail: number;
    readonly fixed: number;
    readonly pass: number;
    readonly skip: number;
    readonly total: number;
    readonly warn: number;
}

export interface DoctorReport {
    readonly checks: readonly DoctorCheck[];
    readonly controlOnline: boolean;
    readonly generatedAt: string;
    readonly quick: boolean;
    readonly sections: readonly DoctorSection[];
    readonly summary: DoctorSummary;
    readonly version: string;
}

export interface SandboxProbeLandlock {
    readonly abiVersion?: number;
    readonly networkScope?: string;
    readonly networkTcpSupported: boolean;
    readonly reason?: string;
    readonly supported: boolean;
}

export interface SandboxProbeSeatbelt {
    readonly executable?: string;
    readonly reason?: string;
    readonly supported: boolean;
}

export interface SandboxProbeBubblewrap {
    readonly available: boolean;
    readonly executable?: string;
}

export interface SandboxProbeReport {
    readonly arch: string;
    readonly bubblewrap: SandboxProbeBubblewrap;
    readonly kernelRelease?: string;
    readonly landlock: SandboxProbeLandlock;
    readonly os: string;
    readonly recommendedDriver?: string;
    readonly seatbelt: SandboxProbeSeatbelt;
}

export function isDoctorSection(value: string): value is DoctorSection {
    return (DOCTOR_SECTIONS as readonly string[]).includes(value);
}

export function summarizeDoctorChecks(
    checks: readonly DoctorCheck[],
): DoctorSummary {
    let pass = 0;
    let warn = 0;
    let fail = 0;
    let skip = 0;
    let fixed = 0;
    for (const check of checks) {
        if (check.severity === "pass") pass += 1;
        else if (check.severity === "warn") warn += 1;
        else if (check.severity === "fail") fail += 1;
        else skip += 1;
        if (check.fixed === true) fixed += 1;
    }
    return {
        fail,
        fixed,
        pass,
        skip,
        total: checks.length,
        warn,
    };
}

export function doctorReportHasFailure(
    report: Pick<DoctorReport, "summary">,
    strict = false,
): boolean {
    if (report.summary.fail > 0) return true;
    return strict && report.summary.warn > 0;
}
