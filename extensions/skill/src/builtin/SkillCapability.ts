import { isAbsolute, resolve } from "node:path";

import {
    ExtensionError,
    type ExtensionContext,
    type ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import {
    Type,
    defineCapabilityObject,
    type TSchema,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";

import {
    isSkillAllowedByPolicy,
    listSkills,
    loadSkill,
    MAX_ENTRY_BYTES,
    MAX_SKILLS,
    parseSkillFrontmatter,
    readSkillFile,
    resolveSkillSource,
    searchSkills,
    SKILL_NAME_RE,
    validateRelatedPath,
    validateSkillName,
    type LoadedSkill,
    type SkillAccessPolicy,
    type SkillCatalogOptions,
    type SkillMetadata,
} from "./SkillCatalog.js";

const COLLECTION = "skills";
const INSTANCE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u;
const SKILL_MD_RE = /^\.\/\.agents\/skills\/([^/]+)\/SKILL\.md$/u;
const nonEmpty = Type.String({ minLength: 1 });
const optStr = Type.Optional(nonEmpty);
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });

export const skillCapability = defineCapabilityObject({
    cli: { summary: "Discover, read, and project Agent Skills", title: "Skill" },
    id: "skill",
    methods: [
        {
            cli: { optionalInstance: true, shortFlags: { w: "workspace" } },
            example: "await devshell.skill.list()",
            input: obj({ workspace: optStr }),
            name: "list",
            summary: "List available skills across project, managed, and global catalogs.",
        },
        {
            cli: { optionalInstance: true, positionals: ["query"], shortFlags: { w: "workspace" } },
            example: 'await devshell.skill.search({ query: "review" })',
            input: obj({ query: nonEmpty, workspace: optStr }),
            name: "search",
            summary: "Search skills by name or description.",
        },
        {
            cli: {
                aliases: ["inspect"],
                optionalInstance: true,
                positionals: ["name"],
                shortFlags: { w: "workspace" },
            },
            example: 'await devshell.skill.load({ name: "review" })',
            input: obj({ name: nonEmpty, workspace: optStr }),
            name: "load",
            summary: "Load full SKILL.md content and related file list for a skill.",
        },
        {
            cli: {
                optionalInstance: true,
                positionals: ["name", "path"],
                shortFlags: { w: "workspace" },
            },
            example:
                'await devshell.skill.read({ name: "review", path: "references/checklist.md" })',
            input: obj({ name: nonEmpty, path: nonEmpty, workspace: optStr }),
            name: "read",
            summary: "Read an auxiliary file inside a skill directory.",
        },
        {
            audiences: ["native"],
            cli: {
                optionalInstance: true,
                positionals: ["name", "instances"],
                shortFlags: { t: "tag", w: "workspace" },
                skipFirstPositionalWhen: "all",
                variadicPositional: true,
            },
            example: 'await devshell.skill.push({ instance: "remote-one", name: "review" })',
            input: obj({
                all: Type.Optional(Type.Boolean()),
                instance: optStr,
                instances: Type.Optional(Type.Array(nonEmpty, { minItems: 1 })),
                name: optStr,
                tag: optStr,
                workspace: optStr,
            }),
            mutating: true,
            name: "push",
            requiresWorkspace: false,
            summary:
                "Snapshot and project local skill(s) into target Worker instances' ~/.devshell/skills/ directory.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: {
                optionalInstance: true,
                positionals: ["name", "instance"],
                shortFlags: { w: "workspace" },
            },
            example: 'await devshell.skill.get({ instance: "remote-one", name: "review" })',
            input: obj({ instance: optStr, name: nonEmpty, workspace: optStr }),
            mutating: true,
            name: "get",
            requiresWorkspace: false,
            summary:
                "Snapshot one local skill and project it into a target Worker instance's ~/.devshell/skills/ directory.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: true,
    scopeLevel: "instance",
    summary: "Discover, search, read, and project layered Agent Skills.",
});

export const skillCapabilityDescriptor = skillCapability.descriptor;

type Args = Record<string, ExtensionJsonValue>;
const asJson = <T>(v: T): ExtensionJsonValue => v as unknown as ExtensionJsonValue;

export function createSkillCapabilityBinding(extension: ExtensionContext): CodeObjectBinding {
    return skillCapability.bind({
        get: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "get");
            return await pushSingle(
                extension,
                reqStr(args.name, "name"),
                parseInstance(optStrVal(args.instance) ?? ctx.instance ?? ""),
                localOpts(args, ctx),
                ctx.signal,
            );
        },
        list: (args, ctx) => runCatalogOp(extension, "list", args, ctx, workerList, listSkills),
        load: (args, ctx) => {
            const name = reqStr(args.name, "name");
            return runCatalogOp(
                extension,
                "load",
                args,
                ctx,
                (s, c) => workerLoad(s, name, c),
                (o) => loadSkill(name, o),
            );
        },
        push: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            requireOwner(ctx, "push");
            return await handlePush(extension, args, localOpts(args, ctx), ctx);
        },
        read: (args, ctx) => {
            const name = reqStr(args.name, "name");
            const path = reqStr(args.path, "path");
            return runCatalogOp(
                extension,
                "read",
                args,
                ctx,
                (s, c) => workerRead(s, name, path, c),
                (o) => readSkillFile(name, path, o),
            );
        },
        search: (args, ctx) => {
            const query = reqStr(args.query, "query");
            return runCatalogOp(
                extension,
                "search",
                args,
                ctx,
                async (s, c) => filterSearch(query, await workerList(s, c)),
                (o) => searchSkills(query, o),
            );
        },
    });
}

async function runCatalogOp<T>(
    ext: ExtensionContext,
    method: string,
    args: Args,
    ctx: CodeObjectInvocationContext,
    viaWorker: (session: ExtensionWorkerSession, ctx: CodeObjectInvocationContext) => Promise<T>,
    viaLocal: (options: SkillCatalogOptions) => Promise<T>,
): Promise<ExtensionJsonValue> {
    ctx.signal.throwIfAborted();
    const reqWs = optStrVal(args.workspace);
    if (ctx.audience === "model") {
        if (reqWs !== undefined)
            throw new TypeError(
                'Model devshell.skill does not accept a custom "workspace" argument.',
            );
        if (ctx.instance === undefined || ctx.workspace === undefined)
            throw new Error("Model devshell.skill requires a bound instance and workspace.");
        return asJson(
            await withWorker(ext, ctx.instance, ctx.workspace, ctx.signal, (s) =>
                viaWorker(s, ctx),
            ),
        );
    }
    requireOwner(ctx, method);
    const workspace = resolveNativeWs(reqWs, ctx);
    if (
        ctx.instance !== undefined &&
        ctx.instance !== "local" &&
        ext.capabilities.workerExecute !== undefined &&
        workspace !== undefined
    ) {
        return asJson(
            await withWorker(ext, ctx.instance, workspace, ctx.signal, (s) => viaWorker(s, ctx)),
        );
    }
    return asJson(await viaLocal(workspace === undefined ? {} : { workspace }));
}

async function withWorker<T>(
    ext: ExtensionContext,
    instance: string,
    workspace: string,
    signal: AbortSignal,
    run: (s: ExtensionWorkerSession) => Promise<T>,
): Promise<T> {
    signal.throwIfAborted();
    const workers = ext.capabilities.workerExecute;
    if (workers === undefined)
        throw new Error("Skill Extension requires the workerExecute capability.");
    const session = await workers.openSession({ instance, workspace });
    try {
        return await run(session);
    } finally {
        await session.close();
    }
}

function controlOpts(ctx: CodeObjectInvocationContext): SkillCatalogOptions {
    if (ctx.audience !== "model") return { project: false };
    const policy: SkillAccessPolicy = {
        ...(ctx.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: ctx.allowedExtensions }),
        ...(ctx.remoteAccess === undefined ? {} : { remoteAccess: ctx.remoteAccess }),
    };
    return { policy, project: false };
}

async function workerList(session: ExtensionWorkerSession, ctx: CodeObjectInvocationContext) {
    const found = asRec(
        await session.callTool(
            "file_glob",
            { patterns: ["./.agents/skills/*/SKILL.md"], type: "file" },
            { signal: ctx.signal },
        ),
    );
    const paths = (Array.isArray(found.entries) ? found.entries : [])
        .flatMap((e) =>
            typeof asRec(e).path === "string" && SKILL_MD_RE.test(asRec(e).path as string)
                ? [asRec(e).path as string]
                : [],
        )
        .slice(0, MAX_SKILLS);
    const emptyBuiltinPolicy = new Map();
    const policy = controlOpts(ctx).policy;
    let project: SkillMetadata[] = [];
    if (paths.length > 0) {
        const read = asRec(
            await session.callTool(
                "file_read",
                { files: paths.map((path) => ({ path, view: "raw" })) },
                { signal: ctx.signal },
            ),
        );
        project = (Array.isArray(read.files) ? read.files : []).flatMap((e) => {
            const rec = asRec(e);
            const match =
                typeof rec.path === "string" && typeof rec.content === "string"
                    ? SKILL_MD_RE.exec(rec.path)
                    : null;
            if (match === null || !SKILL_NAME_RE.test(match[1]!)) return [];
            const name = match[1]!;
            const parsed = parseSkillFrontmatter(normalizeLf(rec.content as string));
            if (
                !isSkillAllowedByPolicy(name, "project", parsed, policy, emptyBuiltinPolicy, true)
            ) {
                return [];
            }
            return [
                {
                    description: parsed.description,
                    ...(parsed.disableModelInvocation ? { disableModelInvocation: true } : {}),
                    name,
                    source: "project" as const,
                },
            ];
        });
    }
    const local = await listSkills(controlOpts(ctx));
    const accepted = new Set(project.map((s) => s.name));
    return {
        skills: [...project, ...local.skills.filter((s) => !accepted.has(s.name))].sort((a, b) =>
            a.name.localeCompare(b.name),
        ),
        warnings: [...local.warnings],
    };
}

function filterSearch(query: string, result: { skills: SkillMetadata[]; warnings: string[] }) {
    const q = query.trim().toLowerCase();
    if (q.length === 0) throw new TypeError("skill search requires a non-empty query");
    return {
        ...result,
        skills: result.skills.filter(
            (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
        ),
    };
}

async function workerLoad(
    session: ExtensionWorkerSession,
    name: string,
    ctx: CodeObjectInvocationContext,
) {
    validateSkillName(name);
    const content = await readProjectSkillMd(session, name, ctx.signal);
    if (content !== undefined) {
        const parsed = parseSkillFrontmatter(content);
        if (
            !isSkillAllowedByPolicy(
                name,
                "project",
                parsed,
                controlOpts(ctx).policy,
                new Map(),
                false,
            )
        ) {
            throw new Error(`Skill '${name}' is not available in this session.`);
        }
        const prefix = `./.agents/skills/${name}/`;
        const found = asRec(
            await session.callTool(
                "file_glob",
                { patterns: [`${prefix}**/*`], type: "file" },
                { signal: ctx.signal },
            ),
        );
        const relatedFiles = (Array.isArray(found.entries) ? found.entries : [])
            .flatMap((e) => {
                const p = asRec(e).path;
                const rel =
                    typeof p === "string" && p.startsWith(prefix)
                        ? p.slice(prefix.length)
                        : undefined;
                return rel && rel !== "SKILL.md" && !rel.startsWith(".git/") ? [rel] : [];
            })
            .sort();
        const loaded: Omit<LoadedSkill, "sourcePath"> = {
            bytes: Buffer.byteLength(content, "utf8"),
            content,
            description: parsed.description,
            ...(parsed.disableModelInvocation ? { disableModelInvocation: true } : {}),
            name,
            relatedFiles,
            source: "project",
        };
        return loaded;
    }
    const loaded = await loadSkill(name, controlOpts(ctx));
    return ctx.audience === "model" ? stripSourcePath(loaded) : loaded;
}

async function workerRead(
    session: ExtensionWorkerSession,
    name: string,
    path: string,
    ctx: CodeObjectInvocationContext,
) {
    validateSkillName(name);
    const rel = validateRelatedPath(path);
    const mdContent = await readProjectSkillMd(session, name, ctx.signal);
    if (mdContent !== undefined) {
        if (
            !isSkillAllowedByPolicy(
                name,
                "project",
                parseSkillFrontmatter(mdContent),
                controlOpts(ctx).policy,
                new Map(),
                false,
            )
        ) {
            throw new Error(`Skill '${name}' is not available in this session.`);
        }
        if (rel === "SKILL.md") throw new Error("Use skill load to read SKILL.md");
        const content = await workerReadComplete(
            session,
            `./.agents/skills/${name}/${rel}`,
            ctx.signal,
        );
        return {
            bytes: Buffer.byteLength(content, "utf8"),
            content,
            name,
            path: rel,
            source: "project" as const,
        };
    }
    const read = await readSkillFile(name, rel, controlOpts(ctx));
    return ctx.audience === "model" ? stripSourcePath(read) : read;
}

async function readProjectSkillMd(
    session: ExtensionWorkerSession,
    name: string,
    signal: AbortSignal,
): Promise<string | undefined> {
    try {
        return await workerReadComplete(session, `./.agents/skills/${name}/SKILL.md`, signal);
    } catch (e) {
        if (typeof e === "object" && e !== null && "code" in e && e.code === "file.notFound")
            return undefined;
        throw e;
    }
}

async function workerReadComplete(
    session: ExtensionWorkerSession,
    path: string,
    signal: AbortSignal,
): Promise<string> {
    const chunks: string[] = [];
    let totalBytes = 0;
    let selector: string | undefined;
    for (let pages = 1; ; pages += 1) {
        signal.throwIfAborted();
        if (pages > 128) throw new Error(`Skill file ${path} exceeded pagination limit.`);
        const res = asRec(
            await session.callTool(
                "file_read",
                { files: [{ path, view: "raw", ...(selector ? { selector } : {}) }] },
                { signal },
            ),
        );
        const file = asRec(Array.isArray(res.files) ? res.files[0] : undefined);
        if (typeof file.content !== "string") {
            const d = asRec(file.error);
            const err = new Error(
                typeof d.message === "string"
                    ? d.message
                    : `Worker file_read returned no content for ${path}.`,
            ) as Error & { code: string; details?: unknown; retryable?: boolean };
            err.code = typeof d.code === "string" ? d.code : "file.readFailed";
            if ("details" in d) err.details = d.details;
            if (typeof d.retryable === "boolean") err.retryable = d.retryable;
            throw err;
        }
        const chunk = normalizeLf(file.content);
        totalBytes += Buffer.byteLength(chunk, "utf8");
        if (totalBytes > MAX_ENTRY_BYTES)
            throw new Error(`Skill file ${path} exceeds maximum of ${MAX_ENTRY_BYTES} bytes.`);
        chunks.push(chunk);
        const next = optStrVal(file.nextSelector);
        if (next === undefined) return chunks.join("\n");
        selector = /^\d+$/u.test(next) ? `${next}:raw` : next;
    }
}

async function handlePush(
    ext: ExtensionContext,
    args: Args,
    options: SkillCatalogOptions,
    ctx: CodeObjectInvocationContext,
): Promise<ExtensionJsonValue> {
    const all = args.all === true;
    const tag = optStrVal(args.tag)?.trim();
    if (args.tag !== undefined && !tag)
        throw new TypeError("skill.push --tag requires a non-empty tag.");
    const name = optStrVal(args.name);
    const explicitInstance = optStrVal(args.instance);
    const explicitInstances = Array.isArray(args.instances)
        ? args.instances.filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
    if (explicitInstance !== undefined && explicitInstances.length > 0) {
        throw new TypeError('skill.push cannot combine "instance" with "instances".');
    }
    const explicit = [
        ...(explicitInstance !== undefined ? [explicitInstance] : []),
        ...explicitInstances,
    ];
    if (all && name !== undefined)
        throw new TypeError('skill.push cannot combine "all" with a skill "name".');
    else if (!all && name === undefined)
        throw new TypeError('skill.push requires a skill "name" or "all: true".');
    if (tag !== undefined && explicit.length > 0)
        throw new TypeError('skill.push cannot combine "tag" with explicit target instances.');

    const instances =
        tag !== undefined
            ? await resolveTaggedInstances(ext, tag)
            : explicit.length > 0
              ? [...new Set(explicit.map(parseInstance))]
              : ctx.instance !== undefined
                ? [parseInstance(ctx.instance)]
                : (() => {
                      throw new TypeError("skill.push requires target instance(s) or --tag <tag>.");
                  })();

    const assets = requireAssets(ext);
    if (!all) {
        if (tag === undefined && instances.length === 1)
            return await pushSingle(ext, name!, instances[0]!, options, ctx.signal);
        const selected = await resolveSkillSource(name!, options);
        const asset = await assets.installDirectory(selected.root);
        const results = await Promise.all(
            instances.map(async (inst): Promise<ExtensionJsonValue> => {
                try {
                    return {
                        ok: true,
                        ...(await projectSkill(
                            assets,
                            name!,
                            selected.source,
                            asset.generation,
                            inst,
                            ctx.signal,
                        )),
                    };
                } catch (e) {
                    return {
                        error: e instanceof Error ? e.message : String(e),
                        instance: inst,
                        name: name!,
                        ok: false,
                    };
                }
            }),
        );
        const failedCount = results.filter((e) => asRec(e).ok === false).length;
        return {
            count: results.length - failedCount,
            failedCount,
            generation: asset.generation,
            instances,
            name: name!,
            results,
            source: selected.source,
            ...(tag ? { tag } : {}),
        };
    }
    const catalog = await listSkills(options);
    if (tag === undefined && instances.length === 1) {
        const pushed: ExtensionJsonValue[] = [];
        for (const entry of catalog.skills) {
            ctx.signal.throwIfAborted();
            pushed.push(await pushSingle(ext, entry.name, instances[0]!, options, ctx.signal));
        }
        return {
            count: pushed.length,
            instance: instances[0]!,
            pushed,
            warnings: catalog.warnings,
        };
    }
    const installed = await Promise.all(
        catalog.skills.map(async (entry) => {
            const selected = await resolveSkillSource(entry.name, options);
            return { asset: await assets.installDirectory(selected.root), entry, selected };
        }),
    );
    const results = await Promise.all(
        instances.map(async (inst): Promise<ExtensionJsonValue> => {
            const pushed: ExtensionJsonValue[] = [];
            try {
                for (const i of installed) {
                    ctx.signal.throwIfAborted();
                    pushed.push(
                        await projectSkill(
                            assets,
                            i.entry.name,
                            i.selected.source,
                            i.asset.generation,
                            inst,
                            ctx.signal,
                        ),
                    );
                }
                return { count: pushed.length, instance: inst, ok: true, pushed };
            } catch (e) {
                return {
                    count: pushed.length,
                    error: e instanceof Error ? e.message : String(e),
                    instance: inst,
                    ok: false,
                    pushed,
                };
            }
        }),
    );
    const failedCount = results.filter((e) => asRec(e).ok === false).length;
    return {
        count: results.length - failedCount,
        failedCount,
        instances,
        results,
        ...(tag ? { tag } : {}),
        warnings: catalog.warnings,
    };
}

async function pushSingle(
    ext: ExtensionContext,
    name: string,
    instance: string,
    options: SkillCatalogOptions,
    signal: AbortSignal,
): Promise<ExtensionJsonValue> {
    const selected = await resolveSkillSource(name, options);
    const assets = requireAssets(ext);
    return await projectSkill(
        assets,
        name,
        selected.source,
        (await assets.installDirectory(selected.root)).generation,
        instance,
        signal,
    );
}

async function projectSkill(
    assets: ExtensionAssetCapability,
    name: string,
    source: string,
    generation: string,
    instance: string,
    signal: AbortSignal,
): Promise<Record<string, ExtensionJsonValue>> {
    const p = await assets.projectBundle({
        generation,
        overwrite: true,
        signal,
        target: { collection: COLLECTION, instance, key: name },
    });
    return {
        generation,
        name,
        projection: {
            ...(p.directory === undefined ? {} : { directory: p.directory }),
            transferredBytes: p.transferredBytes,
        },
        source,
        target: { collection: COLLECTION, instance, key: name },
    };
}

async function resolveTaggedInstances(ext: ExtensionContext, tag: string): Promise<string[]> {
    const observe = ext.capabilities.instanceObserve;
    if (observe === undefined)
        throw new Error(
            "Skill Extension requires the instance.observe capability for --tag targeting.",
        );
    const matched = (await observe.list())
        .filter((r) => r.enabled && r.tags?.includes(tag) === true)
        .map((r) => r.name);
    if (matched.length === 0) throw new Error(`No enabled instances match tag "${tag}".`);
    return matched;
}

function localOpts(args: Args, ctx: CodeObjectInvocationContext): SkillCatalogOptions {
    const workspace = resolveNativeWs(optStrVal(args.workspace), ctx);
    if (workspace === undefined)
        throw new TypeError("skill requires a local working directory or --workspace <directory>.");
    return { workspace };
}

function resolveNativeWs(
    req: string | undefined,
    ctx: CodeObjectInvocationContext,
): string | undefined {
    const base = ctx.workingDirectory ?? ctx.workspace;
    if (req === undefined) return base;
    if (isAbsolute(req)) return req;
    if (base === undefined)
        throw new TypeError("Relative --workspace requires a working directory.");
    return resolve(base, req);
}

const requireAssets = (e: ExtensionContext): ExtensionAssetCapability => {
    if (!e.capabilities.assets) throw new Error("Skill Extension requires the assets capability.");
    return e.capabilities.assets;
};
const requireOwner = (ctx: CodeObjectInvocationContext, m: string): void => {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `Method "skill.${m}" requires Owner authority.`,
            retryable: false,
        });
    }
};
const parseInstance = (v: string): string => {
    if (!INSTANCE_RE.test(v)) throw new TypeError("Skill target instance name is invalid.");
    return v;
};
const stripSourcePath = <T extends { sourcePath: string }>({
    sourcePath: _,
    ...safe
}: T): Omit<T, "sourcePath"> => safe;
const normalizeLf = (s: string): string => s.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
const asRec = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const optStrVal = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
const reqStr = (v: unknown, f: string): string => {
    const s = optStrVal(v);
    if (s !== undefined) return s;
    throw new TypeError(`Missing required string field "${f}".`);
};
