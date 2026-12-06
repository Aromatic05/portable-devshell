import type {
    DoctorCheck,
    DoctorReport,
    DoctorSection,
} from "@portable-devshell/shared";

const SECTION_LABELS: Record<DoctorSection, string> = {
    config: "Configuration",
    control: "Control Daemon",
    extensions: "Extensions",
    host: "Host & Runtime",
    instances: "Instances & Links",
    network: "Network & MCP",
    sandbox: "OS Sandbox",
};

export function renderDoctorReport(report: DoctorReport): string {
    const lines: string[] = [
        `DevShell Doctor (v${report.version}${report.quick ? ", quick" : ""})`,
    ];

    for (const section of report.sections) {
        const sectionChecks = report.checks.filter(
            (check) => check.section === section,
        );
        if (sectionChecks.length === 0) continue;
        lines.push("", SECTION_LABELS[section]);
        for (const check of sectionChecks) {
            lines.push(`  ${formatBadge(check)} ${check.summary}`);
            if (check.hint !== undefined && check.severity !== "pass") {
                lines.push(`         hint: ${check.hint}`);
            }
        }
    }

    const { pass, warn, fail, skip, fixed } = report.summary;
    const summaryParts = [
        `${pass} passed`,
        `${warn} warning${warn === 1 ? "" : "s"}`,
        `${fail} failed`,
    ];
    if (skip > 0) summaryParts.push(`${skip} skipped`);
    if (fixed > 0) summaryParts.push(`${fixed} fixed`);
    lines.push("", `Summary: ${summaryParts.join(", ")}`, "");
    return lines.join("\n");
}

function formatBadge(check: DoctorCheck): string {
    if (check.fixed === true && check.severity === "pass") return "[FIXED]";
    switch (check.severity) {
        case "pass":
            return "[PASS] ";
        case "warn":
            return "[WARN] ";
        case "fail":
            return "[FAIL] ";
        case "skip":
            return "[SKIP] ";
    }
}
