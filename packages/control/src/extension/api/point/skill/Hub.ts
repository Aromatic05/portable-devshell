import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
    entries as skillEntriesPoint,
    type SkillEntryDeclaration,
} from "@portable-devshell/extension/skill";
import {
    builtinSkillManifestFile,
    ControlObject,
    Errors,
    Fs,
    hasRemoteInstanceAccess,
    Input,
    listSkillRelativeFiles,
    managedSkillsRoot,
    MAX_SKILL_READ_BYTES,
    parseSkillFrontmatter,
    readBuiltinSkillManifest,
    SKILL_NAME_RE,
    type ControlObjectSpec,
    type JsonValue,
} from "@portable-devshell/shared";
import type { ObjectRegistry } from "../../../../object/Api.js";
import type { ExtensionRuntime } from "../../../Api.js";
import { hashSkillDirectory } from "./Sync.js";

const PROJECTIONS_STATE_PATH = "/control/skills/projections";

export interface SkillHubInstanceTarget {
    readonly disabledExtensions?: readonly string[];
    readonly enabled: boolean;
    readonly name: string;
    readonly provider: string;
    readonly remoteAcl?: readonly string[];
    readonly running?: boolean;
    readonly tags?: readonly string[];
}

export interface SkillHubOptions {
    readonly configHome?: string;
    readonly extensions: Pick<ExtensionRuntime, "generationDirectory" | "listDeclarations">;
    readonly homeDirectory?: string;
    readonly listInstances: () => readonly SkillHubInstanceTarget[];
    readonly objectRegistry?: ObjectRegistry;
    readonly projectSkill?: (input: {
        readonly instance: string;
        readonly name: string;
        readonly signal?: AbortSignal;
        readonly sourceDir: string;
    }) => Promise<{ readonly directory?: string; readonly transferredBytes: number }>;
}

interface ProjectedSkillRecord {
    readonly hash: string;
    readonly projectedAt: string;
    readonly source: string;
}

type ProjectionsState = Record<string, Record<string, ProjectedSkillRecord>>;

interface ResolvedCatalogSkill {
    readonly customized?: boolean;
    readonly description: string;
    readonly extensionId?: string;
    readonly files: readonly string[];
    readonly hash: string;
    readonly name: string;
    readonly requiresRemoteAcl?: boolean;
    readonly root: string;
    readonly source: string;
}

async function scanSkillDir(
    name: string,
    root: string,
    source: string,
    extra?: {
        readonly customized?: boolean;
        readonly extensionId?: string;
        readonly requiresRemoteAcl?: boolean;
    },
): Promise<ResolvedCatalogSkill | undefined> {
    const info = await lstat(root).catch(() => undefined);
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return undefined;
    const skillMd = join(root, "SKILL.md");
    const mdInfo = await lstat(skillMd).catch(() => undefined);
    if (
        mdInfo === undefined ||
        mdInfo.isSymbolicLink() ||
        !mdInfo.isFile() ||
        mdInfo.size > MAX_SKILL_READ_BYTES
    )
        return undefined;
    const [content, files, hash] = await Promise.all([
        readFile(skillMd, "utf8"),
        listSkillRelativeFiles(root, { ignoreSymlinks: true }),
        hashSkillDirectory(root, { ignoreSymlinks: true }),
    ]);
    return {
        ...(extra?.customized === true ? { customized: true } : {}),
        description: parseSkillFrontmatter(content).description,
        ...(extra?.extensionId === undefined ? {} : { extensionId: extra.extensionId }),
        files,
        hash,
        name,
        ...(extra?.requiresRemoteAcl === true ? { requiresRemoteAcl: true } : {}),
        root,
        source,
    };
}

async function collectCatalog(
    options: SkillHubOptions,
): Promise<Map<string, ResolvedCatalogSkill>> {
    const home = resolve(options.homeDirectory ?? homedir());
    const configHome = resolve(
        options.configHome ?? process.env.XDG_CONFIG_HOME ?? join(home, ".config"),
    );
    const managedRoot = managedSkillsRoot(home);
    const globalRoot = join(configHome, "agents", "skills");
    const manifest = await readBuiltinSkillManifest(builtinSkillManifestFile(home));
    const byName = new Map<string, ResolvedCatalogSkill>();

    // 1. Scan managed (~/.devshell/skills) first (highest host priority; cross-reference builtin-manifest)
    const managedEntries = await readdir(managedRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of managedEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!SKILL_NAME_RE.test(entry.name) || entry.isSymbolicLink() || !entry.isDirectory())
            continue;
        const root = join(managedRoot, entry.name);
        const builtin = manifest.entries[entry.name];
        const scanned = await scanSkillDir(
            entry.name,
            root,
            builtin !== undefined ? `builtin:${builtin.extensionId}` : "managed",
            builtin === undefined
                ? undefined
                : {
                      extensionId: builtin.extensionId,
                      requiresRemoteAcl: builtin.requiresRemoteAcl,
                  },
        );
        if (scanned === undefined) continue;
        if (builtin !== undefined && scanned.hash !== builtin.hash) {
            byName.set(entry.name, { ...scanned, customized: true, source: "managed" });
        } else {
            byName.set(entry.name, scanned);
        }
    }

    // 2. Include any extension-declared skill.entries not yet materialized in ~/.devshell/skills
    for (const reg of options.extensions.listDeclarations(skillEntriesPoint.id)) {
        const decl = reg.declaration as SkillEntryDeclaration;
        if (!SKILL_NAME_RE.test(decl.id) || byName.has(decl.id)) continue;
        const codeDir = options.extensions.generationDirectory(reg.extensionId, reg.generation);
        let sourceDir: string;
        try {
            sourceDir = Fs.resolveContained(
                codeDir,
                decl.directory,
                "Skill directory",
                "the Extension code directory",
            );
        } catch {
            continue;
        }
        const scanned = await scanSkillDir(decl.id, sourceDir, `builtin:${reg.extensionId}`, {
            extensionId: reg.extensionId,
            requiresRemoteAcl: decl.requiresRemoteAcl === true,
        });
        if (scanned !== undefined) byName.set(decl.id, scanned);
    }

    // 3. Scan global (~/.config/agents/skills) for skills not shadowed by managed/builtin
    const globalEntries = await readdir(globalRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of globalEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (
            byName.has(entry.name) ||
            !SKILL_NAME_RE.test(entry.name) ||
            entry.isSymbolicLink() ||
            !entry.isDirectory()
        )
            continue;
        const scanned = await scanSkillDir(entry.name, join(globalRoot, entry.name), "global");
        if (scanned !== undefined) byName.set(entry.name, scanned);
    }

    return byName;
}

function toPublicSkillEntry(skill: ResolvedCatalogSkill): JsonValue {
    return {
        ...(skill.customized === true ? { customized: true } : {}),
        description: skill.description,
        ...(skill.extensionId === undefined ? {} : { extensionId: skill.extensionId }),
        files: [...skill.files],
        hash: skill.hash,
        name: skill.name,
        ...(skill.requiresRemoteAcl === true ? { requiresRemoteAcl: true } : {}),
        source: skill.source,
    };
}

export async function recordSkillProjection(
    objectRegistry: ObjectRegistry | undefined,
    input: {
        readonly hash?: string;
        readonly instance: string;
        readonly name: string;
        readonly projectedAt?: string;
        readonly source: string;
        readonly sourceDir?: string;
    },
): Promise<ProjectedSkillRecord | undefined> {
    if (objectRegistry === undefined) return undefined;
    const hash =
        input.hash ??
        (input.sourceDir !== undefined
            ? await hashSkillDirectory(input.sourceDir, { ignoreSymlinks: true })
            : undefined);
    if (hash === undefined) return undefined;
    const record: ProjectedSkillRecord = {
        hash,
        projectedAt: input.projectedAt ?? new Date().toISOString(),
        source: input.source,
    };
    const node = objectRegistry.ensureState<ProjectionsState>(
        PROJECTIONS_STATE_PATH,
        "control.skills.projections",
        {},
        "sqlite",
    );
    await node.update((prev) => ({
        ...prev,
        [input.instance]: { ...(prev[input.instance] ?? {}), [input.name]: record },
    }));
    return record;
}

export function createSkillHubControlObject(options: SkillHubOptions): ControlObjectSpec {
    let memoryState: ProjectionsState = {};
    const stateNode = () =>
        options.objectRegistry?.ensureState<ProjectionsState>(
            PROJECTIONS_STATE_PATH,
            "control.skills.projections",
            {},
            "sqlite",
        );
    const readProjections = (): ProjectionsState => stateNode()?.get() ?? memoryState;
    const writeProjection = async (
        instance: string,
        skillName: string,
        record: ProjectedSkillRecord,
    ): Promise<void> => {
        if (options.objectRegistry !== undefined) {
            await recordSkillProjection(options.objectRegistry, {
                hash: record.hash,
                instance,
                name: skillName,
                projectedAt: record.projectedAt,
                source: record.source,
            });
            return;
        }
        memoryState = {
            ...memoryState,
            [instance]: { ...(memoryState[instance] ?? {}), [skillName]: record },
        };
    };

    const readCatalog = async (): Promise<JsonValue> => {
        const catalog = await collectCatalog(options);
        const skills = [...catalog.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(toPublicSkillEntry);
        return { skills };
    };

    return ControlObject.define({
        objectId: "/control/skills",
        nodeKind: "state",
        extraDefinitions: [
            {
                definition: {
                    id: "control.skills.projections",
                    kind: "control",
                    methods: [{ name: "get", visibility: "owner" }],
                    scope: "control",
                },
                handler: (_handle, method) => {
                    if (method !== "get") {
                        throw Errors.invalidTarget(
                            `Unknown control.skills.projections method: ${method}`,
                        );
                    }
                    return readProjections() as unknown as JsonValue;
                },
            },
        ],
        methods: {
            catalog: ControlObject.ownerRead(readCatalog),
            list: ControlObject.ownerRead(readCatalog),
            projections: ControlObject.ownerRead(async (input) => {
                const rec =
                    input === undefined || input === null
                        ? {}
                        : Input.record(input, "skills.projections");
                const filterInstance =
                    typeof rec.instance === "string" && rec.instance.trim().length > 0
                        ? rec.instance.trim()
                        : undefined;
                const catalog = await collectCatalog(options);
                const state = readProjections();
                const instances = options
                    .listInstances()
                    .filter((inst) => filterInstance === undefined || inst.name === filterInstance)
                    .map((inst) => {
                        const projected = state[inst.name] ?? {};
                        const skills = Object.entries(projected)
                            .sort(([a], [b]) => a.localeCompare(b))
                            .map(([name, entry]) => {
                                const local = catalog.get(name);
                                return {
                                    hash: entry.hash,
                                    inSync: local !== undefined && local.hash === entry.hash,
                                    localHash: local?.hash ?? null,
                                    name,
                                    projectedAt: entry.projectedAt,
                                    source: entry.source,
                                };
                            });
                        return {
                            enabled: inst.enabled,
                            instance: inst.name,
                            provider: inst.provider,
                            skills,
                            tags: [...(inst.tags ?? [])],
                        };
                    });
                return { instances } as unknown as JsonValue;
            }),
            push: ControlObject.ownerWrite(async (input, context) => {
                if (options.projectSkill === undefined) {
                    throw Errors.invalidTarget("Skill projection transport is unavailable.");
                }
                const rec = Input.record(input, "skills.push");
                const name =
                    typeof rec.name === "string" && rec.name.trim().length > 0
                        ? rec.name.trim()
                        : undefined;
                const all = rec.all === true;
                if (name === undefined && !all) {
                    throw Errors.invalidTarget(
                        'skills.push requires either "name" or "all: true".',
                    );
                }
                const tag =
                    typeof rec.tag === "string" && rec.tag.trim().length > 0
                        ? rec.tag.trim()
                        : undefined;
                const explicitInstances: string[] = [];
                if (typeof rec.instance === "string" && rec.instance.trim().length > 0) {
                    explicitInstances.push(rec.instance.trim());
                }
                if (Array.isArray(rec.instances)) {
                    for (const item of rec.instances) {
                        if (typeof item === "string" && item.trim().length > 0) {
                            explicitInstances.push(item.trim());
                        }
                    }
                }
                if (tag !== undefined && explicitInstances.length > 0) {
                    throw Errors.invalidTarget(
                        'skills.push accepts either "tag" or explicit "instance"/"instances", not both.',
                    );
                }
                const allInstances = options.listInstances();
                const instancesByName = new Map(allInstances.map((i) => [i.name, i]));
                let targetInstances: string[];
                if (tag !== undefined) {
                    targetInstances = allInstances
                        .filter(
                            (i) =>
                                i.enabled &&
                                (!all || i.running !== false) &&
                                i.tags?.includes(tag) === true,
                        )
                        .map((i) => i.name);
                } else {
                    const uniqueExplicit = [...new Set(explicitInstances)];
                    for (const instName of uniqueExplicit) {
                        const found = instancesByName.get(instName);
                        if (found === undefined) {
                            throw Errors.invalidTarget(`Instance "${instName}" was not found.`);
                        }
                        if (!found.enabled) {
                            throw Errors.invalidTarget(`Instance "${instName}" is disabled.`);
                        }
                    }
                    targetInstances = uniqueExplicit;
                }
                if (targetInstances.length === 0) {
                    throw Errors.invalidTarget(
                        tag !== undefined
                            ? `No enabled instances match tag "${tag}".`
                            : "skills.push requires at least one target instance or tag.",
                    );
                }
                const catalog = await collectCatalog(options);
                const selectedSkills =
                    name !== undefined
                        ? (() => {
                              const found = catalog.get(name);
                              if (found === undefined) {
                                  throw Errors.invalidTarget(`Skill "${name}" was not found.`);
                              }
                              return [found];
                          })()
                        : [...catalog.values()].sort((a, b) => a.name.localeCompare(b.name));

                const results: JsonValue[] = [];
                let okCount = 0;
                let failedCount = 0;
                for (const instName of targetInstances) {
                    const targetInst = instancesByName.get(instName);
                    for (const skill of selectedSkills) {
                        context.signal.throwIfAborted();
                        if (all && targetInst !== undefined) {
                            if (
                                skill.requiresRemoteAcl === true &&
                                targetInst.remoteAcl !== undefined &&
                                !hasRemoteInstanceAccess(targetInst.remoteAcl)
                            ) {
                                continue;
                            }
                            if (
                                skill.extensionId !== undefined &&
                                targetInst.disabledExtensions?.includes(skill.extensionId) === true
                            ) {
                                continue;
                            }
                        }
                        try {
                            const projected = await options.projectSkill({
                                instance: instName,
                                name: skill.name,
                                signal: context.signal,
                                sourceDir: skill.root,
                            });
                            const projectedAt = new Date().toISOString();
                            await writeProjection(instName, skill.name, {
                                hash: skill.hash,
                                projectedAt,
                                source: skill.source,
                            });
                            okCount += 1;
                            results.push({
                                ...(projected.directory === undefined
                                    ? {}
                                    : { directory: projected.directory }),
                                hash: skill.hash,
                                instance: instName,
                                name: skill.name,
                                ok: true,
                                projectedAt,
                                source: skill.source,
                                transferredBytes: projected.transferredBytes,
                            });
                        } catch (error) {
                            if (
                                context.signal.aborted ||
                                (error instanceof Error && error.name === "AbortError")
                            ) {
                                throw error;
                            }
                            failedCount += 1;
                            results.push({
                                error: error instanceof Error ? error.message : String(error),
                                instance: instName,
                                name: skill.name,
                                ok: false,
                            });
                        }
                    }
                }
                return {
                    count: okCount,
                    failedCount,
                    instances: targetInstances,
                    results,
                    ...(tag === undefined ? {} : { tag }),
                };
            }),
            read: ControlObject.ownerRead(async (input) => {
                const rec = Input.record(input, "skills.read");
                const name = Input.string(rec.name, "name", { trim: true });
                const relPath =
                    typeof rec.path === "string" && rec.path.trim().length > 0
                        ? rec.path.trim().replaceAll("\\", "/")
                        : "SKILL.md";
                if (relPath.includes("\0")) {
                    throw Errors.invalidTarget(`Skill file "${relPath}" is invalid for "${name}".`);
                }
                const catalog = await collectCatalog(options);
                const skill = catalog.get(name);
                if (skill === undefined) {
                    throw Errors.invalidTarget(`Skill "${name}" was not found.`);
                }
                let targetPath: string;
                try {
                    targetPath = Fs.resolveContained(
                        skill.root,
                        relPath,
                        "Skill file",
                        `skill "${name}"`,
                    );
                } catch (error) {
                    throw Errors.invalidTarget(
                        error instanceof Error
                            ? error.message
                            : `Skill file "${relPath}" escapes skill "${name}".`,
                    );
                }
                const info = await lstat(targetPath).catch(() => undefined);
                if (info === undefined || info.isSymbolicLink() || !info.isFile()) {
                    throw Errors.invalidTarget(
                        `Skill file "${relPath}" was not found in "${name}".`,
                    );
                }
                const [realRoot, realTarget] = await Promise.all([
                    realpath(skill.root).catch(() => undefined),
                    realpath(targetPath).catch(() => undefined),
                ]);
                if (realRoot === undefined || realTarget === undefined) {
                    throw Errors.invalidTarget(
                        `Skill file "${relPath}" was not found in "${name}".`,
                    );
                }
                const relReal = relative(realRoot, realTarget);
                if (
                    relReal === "" ||
                    relReal === ".." ||
                    relReal.startsWith("../") ||
                    relReal.startsWith("..\\") ||
                    isAbsolute(relReal)
                ) {
                    throw Errors.invalidTarget(`Skill file "${relPath}" escapes skill "${name}".`);
                }
                if (info.size > MAX_SKILL_READ_BYTES) {
                    throw Errors.invalidTarget(
                        `Skill file "${relPath}" exceeds ${MAX_SKILL_READ_BYTES} bytes.`,
                    );
                }
                const content = await readFile(realTarget, "utf8");
                return {
                    bytes: Buffer.byteLength(content, "utf8"),
                    content,
                    files: [...skill.files],
                    hash: skill.hash,
                    name: skill.name,
                    path: relPath,
                    source: skill.source,
                };
            }),
        },
    });
}
