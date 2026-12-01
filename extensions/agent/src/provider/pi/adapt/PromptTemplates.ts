import {
    createSyntheticSourceInfo,
    parseFrontmatter,
    stripFrontmatter,
    type InputEvent,
    type InputEventResult,
    type PromptTemplate,
} from "@earendil-works/pi-coding-agent";

import {
    remoteDirname,
    remoteProjectPath,
    resourceBasename,
} from "./RemoteFileReader.js";
import type { DevshellPiWorkspaceSkill } from "./SkillDiscovery.js";
import type { DevshellPiTarget } from "./Target.js";

export const PI_PROJECT_PROMPTS = "./.pi/prompts/";
export const PI_PROJECT_PROMPTS_DIRECTORY = "./.pi/prompts";

export function expandDevshellPiPromptTemplate(
    prompt: PromptTemplate,
    argsString: string,
): string {
    return substitutePromptArgs(prompt.content, parsePromptArgs(argsString));
}

export function transformDevshellPiSkillInput(
    skills: readonly DevshellPiWorkspaceSkill[],
    event: InputEvent,
): InputEventResult | undefined {
    if (!event.text.startsWith("/skill:")) return undefined;
    const spaceIndex = event.text.indexOf(" ");
    const skillName =
        spaceIndex === -1
            ? event.text.slice(7)
            : event.text.slice(7, spaceIndex);
    const args =
        spaceIndex === -1 ? "" : event.text.slice(spaceIndex + 1).trim();
    const skill = skills.find(
        (candidate) => candidate.resource.name === skillName,
    );
    if (skill === undefined) return undefined;
    const body = stripFrontmatter(skill.content).trim();
    const resource = skill.resource;
    const block = [
        `<skill name="${resource.name}" location="${resource.filePath}">`,
        skill.loadVia === "control-catalog"
            ? `Load related files with \`devshell skill read ${resource.name} <path>\` (or \`devshell.skill.read({ name: "${resource.name}", path })\`).`
            : `References are relative to ${resource.baseDir}.`,
        "",
        body,
        "</skill>",
    ].join("\n");
    return {
        action: "transform",
        text: args.length === 0 ? block : `${block}\n\n${args}`,
    };
}

export function isProjectPromptPath(path: string): boolean {
    if (!path.startsWith(PI_PROJECT_PROMPTS) || !path.endsWith(".md")) {
        return false;
    }
    return !path.slice(PI_PROJECT_PROMPTS.length).includes("/");
}

export function toProjectPrompt(
    target: DevshellPiTarget,
    path: string,
    content: string,
): PromptTemplate | undefined {
    try {
        const { body, frontmatter } =
            parseFrontmatter<Record<string, unknown>>(content);
        const remoteFilePath = remoteProjectPath(target, path);
        const baseDir = remoteDirname(remoteFilePath);
        const firstLine = body
            .split("\n")
            .find((line) => line.trim().length > 0);
        const frontmatterDescription =
            typeof frontmatter.description === "string"
                ? frontmatter.description
                : "";
        const description =
            frontmatterDescription.length > 0
                ? frontmatterDescription
                : firstLine === undefined
                  ? ""
                  : firstLine.length > 60
                    ? `${firstLine.slice(0, 60)}...`
                    : firstLine;
        const argumentHint =
            typeof frontmatter["argument-hint"] === "string"
                ? frontmatter["argument-hint"]
                : undefined;
        return {
            ...(argumentHint === undefined ? {} : { argumentHint }),
            content: body,
            description,
            filePath: remoteFilePath,
            name: resourceBasename(path).replace(/\.md$/u, ""),
            sourceInfo: createSyntheticSourceInfo(remoteFilePath, {
                baseDir,
                scope: "project",
                source: "local",
            }),
        };
    } catch {
        return undefined;
    }
}

export function parsePromptArgs(argsString: string): string[] {
    const args: string[] = [];
    let current = "";
    let quote: '"' | "'" | undefined;
    for (const character of argsString) {
        if (quote !== undefined) {
            if (character === quote) quote = undefined;
            else current += character;
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (/\s/u.test(character)) {
            if (current.length > 0) {
                args.push(current);
                current = "";
            }
            continue;
        }
        current += character;
    }
    if (current.length > 0) args.push(current);
    return args;
}

export function substitutePromptArgs(
    content: string,
    args: readonly string[],
): string {
    const allArgs = args.join(" ");
    return content.replace(
        /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/gu,
        (
            _match,
            defaultTarget,
            defaultValue,
            sliceStart,
            sliceLength,
            simple,
        ) => {
            if (defaultTarget !== undefined) {
                const value =
                    defaultTarget === "@" || defaultTarget === "ARGUMENTS"
                        ? allArgs
                        : args[Number.parseInt(defaultTarget, 10) - 1];
                return value ? value : defaultValue;
            }
            if (sliceStart !== undefined) {
                const start = Math.max(Number.parseInt(sliceStart, 10) - 1, 0);
                return sliceLength === undefined
                    ? args.slice(start).join(" ")
                    : args
                          .slice(
                              start,
                              start + Number.parseInt(sliceLength, 10),
                          )
                          .join(" ");
            }
            if (simple === "ARGUMENTS" || simple === "@") return allArgs;
            return args[Number.parseInt(simple, 10) - 1] ?? "";
        },
    );
}
