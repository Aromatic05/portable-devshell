import {
    DOCTOR_SECTIONS,
    isDoctorSection,
    type DoctorSection,
} from "@portable-devshell/shared";

import { CliRenderError } from "../../app/Failure.js";

export interface CliDoctorCommand {
    fix: boolean;
    instance?: string;
    kind: "doctor";
    quick: boolean;
    sections?: DoctorSection[];
    strict: boolean;
}

export function parseDoctorCommand(args: readonly string[]): CliDoctorCommand {
    let fix = false;
    let instance: string | undefined;
    let quick = false;
    let sections: DoctorSection[] | undefined;
    let strict = false;

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "--fix") {
            fix = true;
            continue;
        }
        if (arg === "--quick") {
            quick = true;
            continue;
        }
        if (arg === "--strict") {
            strict = true;
            continue;
        }
        if (arg === "--instance") {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("-")) {
                throw CliRenderError.usage("doctor --instance requires an instance name");
            }
            instance = value;
            index += 1;
            continue;
        }
        if (arg.startsWith("--instance=")) {
            const value = arg.slice("--instance=".length).trim();
            if (value.length === 0) {
                throw CliRenderError.usage("doctor --instance requires an instance name");
            }
            instance = value;
            continue;
        }
        if (arg === "--section" || arg === "--sections") {
            const value = args[index + 1];
            if (value === undefined || value.startsWith("-")) {
                throw CliRenderError.usage(
                    `doctor ${arg} requires a comma-separated list of sections (${DOCTOR_SECTIONS.join(", ")})`,
                );
            }
            sections = mergeSections(sections, parseSectionList(value));
            index += 1;
            continue;
        }
        if (arg.startsWith("--section=") || arg.startsWith("--sections=")) {
            const value = arg.slice(arg.indexOf("=") + 1);
            sections = mergeSections(sections, parseSectionList(value));
            continue;
        }
        throw CliRenderError.usage(`Unexpected doctor option: ${arg}`);
    }

    return {
        fix,
        ...(instance === undefined ? {} : { instance }),
        kind: "doctor",
        quick,
        ...(sections === undefined ? {} : { sections }),
        strict,
    };
}

function parseSectionList(raw: string): DoctorSection[] {
    const parts = raw
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part.length > 0);
    if (parts.length === 0) {
        throw CliRenderError.usage(
            `doctor --section requires at least one section (${DOCTOR_SECTIONS.join(", ")})`,
        );
    }
    const result: DoctorSection[] = [];
    for (const part of parts) {
        if (!isDoctorSection(part)) {
            throw CliRenderError.usage(
                `Unknown doctor section "${part}". Valid sections: ${DOCTOR_SECTIONS.join(", ")}`,
            );
        }
        if (!result.includes(part)) result.push(part);
    }
    return result;
}

function mergeSections(
    existing: DoctorSection[] | undefined,
    added: readonly DoctorSection[],
): DoctorSection[] {
    const merged = existing === undefined ? [] : [...existing];
    for (const section of added) {
        if (!merged.includes(section)) merged.push(section);
    }
    return merged;
}
