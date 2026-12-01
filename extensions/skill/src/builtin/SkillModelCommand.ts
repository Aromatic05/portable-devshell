import type {
    ExtensionContext,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";
import type {
    CliCommandResult,
    CliModelCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import {
    listSkills,
    loadSkill,
    MAX_ENTRY_BYTES,
    MAX_SKILLS,
    parseSkillFrontmatter,
    readSkillFile,
    validateRelatedPath,
    validateSkillName,
    type LoadedSkill,
    type ReadSkillFileResult,
    type SkillAccessPolicy,
    type SkillMetadata,
} from "./SkillCatalog.js";

export const SKILL_MODEL_USAGE = [
    "Usage:",
    "  devshell skill list",
    "  devshell skill search <query>",
    "  devshell skill load <name>",
    "  devshell skill inspect <name>",
    "  devshell skill read <name> <path>",
    "",
    "Project Skills come from the current model Workspace; managed/global Skills come from Control (~/.devshell/skills and $XDG_CONFIG_HOME/agents/skills).",
].join("\n");

export interface ModelSkillSessionTarget {
    readonly allowedExtensions?: readonly string[];
    readonly home?: string;
    readonly instance: string;
    readonly remoteAccess?: boolean;
    readonly signal: AbortSignal;
    readonly workspace: string;
}

export async function executeSkillModelCommand(
    extension: ExtensionContext,
    argv: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    invocation.signal.throwIfAborted();
    if (argv.length === 0 || ["help", "--help", "-h"].includes(argv[0] ?? "")) {
        if (argv.length > 1)
            throw usageError("skill help does not accept extra arguments");
        return { kind: "text", text: SKILL_MODEL_USAGE };
    }

    const target: ModelSkillSessionTarget = {
        ...(invocation.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: invocation.allowedExtensions }),
        instance: invocation.instance,
        ...(invocation.remoteAccess === undefined
            ? {}
            : { remoteAccess: invocation.remoteAccess }),
        signal: invocation.signal,
        workspace: invocation.workspace,
    };

    switch (argv[0]) {
        case "list":
            expect(argv, 1, "skill list");
            return json(await modelListSkills(extension, target));
        case "search":
            expect(argv, 2, "skill search <query>");
            return json(await modelSearchSkills(extension, target, argv[1]!));
        case "load":
        case "inspect":
            expect(argv, 2, `skill ${argv[0]} <name>`);
            return json(await modelLoadSkill(extension, target, argv[1]!));
        case "read":
            expect(argv, 3, "skill read <name> <path>");
            return json(
                await modelReadSkillFile(extension, target, argv[1]!, argv[2]!),
            );
        default:
            throw usageError(`Unknown skill command: ${argv[0]}`);
    }
}

export async function modelListSkills(
    extension: ExtensionContext,
    target: ModelSkillSessionTarget,
): Promise<{
    skills: SkillMetadata[];
    warnings: string[];
}> {
    return await withModelWorkerSession(extension, target, async (session) =>
        await modelList(session, target),
    );
}

export async function modelSearchSkills(
    extension: ExtensionContext,
    target: ModelSkillSessionTarget,
    query: string,
): Promise<{
    skills: SkillMetadata[];
    warnings: string[];
}> {
    const normalized = query.trim().toLowerCase();
    if (normalized.length === 0)
        throw usageError("skill search requires a non-empty query");
    const result = await modelListSkills(extension, target);
    return {
        ...result,
        skills: result.skills.filter(
            (skill) =>
                skill.name.toLowerCase().includes(normalized) ||
                skill.description.toLowerCase().includes(normalized),
        ),
    };
}

export async function modelLoadSkill(
    extension: ExtensionContext,
    target: ModelSkillSessionTarget,
    name: string,
): Promise<ExtensionJsonValue> {
    validateSkillName(name);
    return await withModelWorkerSession(extension, target, async (session) =>
        await modelLoad(session, name, target),
    );
}

export async function modelReadSkillFile(
    extension: ExtensionContext,
    target: ModelSkillSessionTarget,
    name: string,
    path: string,
): Promise<ExtensionJsonValue> {
    validateSkillName(name);
    const relativePath = validateRelatedPath(path);
    return await withModelWorkerSession(extension, target, async (session) =>
        await modelRead(session, name, relativePath, target),
    );
}

async function withModelWorkerSession<T>(
    extension: ExtensionContext,
    target: ModelSkillSessionTarget,
    run: (session: ExtensionWorkerSession) => Promise<T>,
): Promise<T> {
    target.signal.throwIfAborted();
    const workers = extension.capabilities.workerExecute;
    if (workers === undefined) {
        throw new Error(
            "Skill Extension model commands require the workerExecute capability.",
        );
    }
    const session = await workers.openSession({
        instance: target.instance,
        workspace: target.workspace,
    });
    try {
        return await run(session);
    } finally {
        await session.close();
    }
}

function modelPolicy(target: ModelSkillSessionTarget): SkillAccessPolicy {
    return {
        ...(target.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: target.allowedExtensions }),
        ...(target.remoteAccess === undefined
            ? {}
            : { remoteAccess: target.remoteAccess }),
    };
}

async function modelList(
    session: ExtensionWorkerSession,
    target: ModelSkillSessionTarget,
): Promise<{
    skills: SkillMetadata[];
    warnings: string[];
}> {
    const project = await projectSkills(session, target.signal);
    const local = await listSkills({
        ...(target.home === undefined ? {} : { home: target.home }),
        policy: modelPolicy(target),
        project: false,
    });
    const accepted = new Set(project.map((skill) => skill.name));
    const visibleProject = project.filter(
        (skill) => skill.disableModelInvocation !== true,
    );
    return {
        skills: [
            ...visibleProject,
            ...local.skills.filter((skill) => !accepted.has(skill.name)),
        ].sort((left, right) => left.name.localeCompare(right.name)),
        warnings: [...local.warnings],
    };
}

async function modelLoad(
    session: ExtensionWorkerSession,
    name: string,
    target: ModelSkillSessionTarget,
): Promise<ExtensionJsonValue> {
    const project = await projectSkill(session, name, target.signal);
    if (project !== undefined) return project as unknown as ExtensionJsonValue;
    const loaded = await loadSkill(name, {
        ...(target.home === undefined ? {} : { home: target.home }),
        policy: modelPolicy(target),
        project: false,
    });
    return sanitizeLoaded(loaded) as unknown as ExtensionJsonValue;
}

async function modelRead(
    session: ExtensionWorkerSession,
    name: string,
    relativePath: string,
    target: ModelSkillSessionTarget,
): Promise<ExtensionJsonValue> {
    const project = await projectSkill(session, name, target.signal);
    if (project !== undefined) {
        if (relativePath === "SKILL.md")
            throw new Error("Use skill load to read SKILL.md");
        const content = await workerReadComplete(
            session,
            `./.agents/skills/${name}/${relativePath}`,
            target.signal,
        );
        return {
            bytes: Buffer.byteLength(content, "utf8"),
            content,
            name,
            path: relativePath,
            source: "project",
        };
    }
    return sanitizeRead(
        await readSkillFile(name, relativePath, {
            ...(target.home === undefined ? {} : { home: target.home }),
            policy: modelPolicy(target),
            project: false,
        }),
    ) as unknown as ExtensionJsonValue;
}

async function projectSkills(
    session: ExtensionWorkerSession,
    signal: AbortSignal,
): Promise<SkillMetadata[]> {
    const found = asRecord(
        await session.callTool(
            "file_glob",
            {
                patterns: ["./.agents/skills/*/SKILL.md"],
                type: "file",
            },
            { signal },
        ),
    );
    const entries = Array.isArray(found.entries) ? found.entries : [];
    const paths = entries
        .flatMap((entry) => {
            const value = asRecord(entry);
            return typeof value.path === "string" &&
                /^\.\/\.agents\/skills\/[^/]+\/SKILL\.md$/u.test(value.path)
                ? [value.path]
                : [];
        })
        .slice(0, MAX_SKILLS);
    if (paths.length === 0) return [];
    const read = asRecord(
        await session.callTool(
            "file_read",
            {
                files: paths.map((path) => ({ path, view: "raw" })),
            },
            { signal },
        ),
    );
    const files = Array.isArray(read.files) ? read.files : [];
    return files.flatMap((entry) => {
        const value = asRecord(entry);
        if (typeof value.path !== "string" || typeof value.content !== "string")
            return [];
        const match = /^\.\/\.agents\/skills\/([^/]+)\/SKILL\.md$/u.exec(
            value.path,
        );
        if (match === null) return [];
        const parsed = parseSkillFrontmatter(normalizeContent(value.content));
        return [
            {
                description: parsed.description,
                ...(parsed.disableModelInvocation
                    ? { disableModelInvocation: true }
                    : {}),
                name: match[1]!,
                source: "project" as const,
            },
        ];
    });
}

async function projectSkill(
    session: ExtensionWorkerSession,
    name: string,
    signal: AbortSignal,
): Promise<Omit<LoadedSkill, "sourcePath"> | undefined> {
    const root = `./.agents/skills/${name}`;
    let content: string;
    try {
        content = await workerReadComplete(session, `${root}/SKILL.md`, signal);
    } catch (error) {
        if (isFileNotFound(error)) return undefined;
        throw error;
    }
    const found = asRecord(
        await session.callTool(
            "file_glob",
            {
                patterns: [`${root}/**/*`],
                type: "file",
            },
            { signal },
        ),
    );
    const entries = Array.isArray(found.entries) ? found.entries : [];
    const prefix = `${root}/`;
    const relatedFiles = entries
        .flatMap((entry) => {
            const value = asRecord(entry);
            if (
                typeof value.path !== "string" ||
                !value.path.startsWith(prefix)
            )
                return [];
            const path = value.path.slice(prefix.length);
            if (path === "SKILL.md" || path.startsWith(".git/")) return [];
            return [path];
        })
        .sort();
    const parsed = parseSkillFrontmatter(content);
    return {
        bytes: Buffer.byteLength(content, "utf8"),
        content,
        description: parsed.description,
        ...(parsed.disableModelInvocation
            ? { disableModelInvocation: true }
            : {}),
        name,
        relatedFiles,
        source: "project",
    };
}

async function workerReadComplete(
    session: ExtensionWorkerSession,
    path: string,
    signal: AbortSignal,
): Promise<string> {
    const chunks: string[] = [];
    let totalBytes = 0;
    let selector: string | undefined;
    let pages = 0;
    do {
        signal.throwIfAborted();
        pages += 1;
        if (pages > 128) {
            throw new Error(`Skill file ${path} exceeded pagination limit.`);
        }
        const result = asRecord(
            await session.callTool(
                "file_read",
                {
                    files: [
                        {
                            path,
                            view: "raw",
                            ...(selector === undefined ? {} : { selector }),
                        },
                    ],
                },
                { signal },
            ),
        );
        const files = Array.isArray(result.files) ? result.files : [];
        const file = asRecord(files[0]);
        if (typeof file.content !== "string") {
            throw workerReadError(path, file.error);
        }
        const chunk = normalizeContent(file.content);
        totalBytes += Buffer.byteLength(chunk, "utf8");
        if (totalBytes > MAX_ENTRY_BYTES) {
            throw new Error(
                `Skill file ${path} exceeds maximum of ${MAX_ENTRY_BYTES} bytes.`,
            );
        }
        chunks.push(chunk);
        const next =
            typeof file.nextSelector === "string" &&
            file.nextSelector.length > 0
                ? file.nextSelector
                : undefined;
        selector =
            next !== undefined && /^\d+$/u.test(next) ? `${next}:raw` : next;
    } while (selector !== undefined);
    return chunks.join("\n");
}

function workerReadError(path: string, error: unknown): Error {
    const detail = asRecord(error);
    const code =
        typeof detail.code === "string" ? detail.code : "file.readFailed";
    const message =
        typeof detail.message === "string"
            ? detail.message
            : `Worker file_read returned no content for ${path}.`;
    const failure = new Error(message) as Error & {
        code: string;
        details?: unknown;
        retryable?: boolean;
    };
    failure.code = code;
    if ("details" in detail) failure.details = detail.details;
    if (typeof detail.retryable === "boolean")
        failure.retryable = detail.retryable;
    return failure;
}

function sanitizeLoaded(value: LoadedSkill): Omit<LoadedSkill, "sourcePath"> {
    const { sourcePath: _sourcePath, ...safe } = value;
    return safe;
}

function sanitizeRead(
    value: ReadSkillFileResult,
): Omit<ReadSkillFileResult, "sourcePath"> {
    const { sourcePath: _sourcePath, ...safe } = value;
    return safe;
}

function normalizeContent(content: string): string {
    return content.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function isFileNotFound(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "file.notFound"
    );
}

function expect(
    argv: readonly string[],
    length: number,
    usageText: string,
): void {
    if (argv.length !== length)
        throw usageError(`Usage: devshell ${usageText}`);
}

function json(value: unknown): CliCommandResult {
    return { kind: "json", value: value as ExtensionJsonValue };
}

function usageError(message: string): TypeError {
    return new TypeError(`${message}\n\n${SKILL_MODEL_USAGE}`);
}
