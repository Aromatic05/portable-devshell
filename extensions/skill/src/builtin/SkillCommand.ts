import { isAbsolute, resolve } from "node:path";

import type {
    ExtensionContext,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionAssetProjectionResult } from "@portable-devshell/extension/asset";
import type {
    CliNativeCommandInvocationContext,
    CliCommandResult,
} from "@portable-devshell/extension/cli";

import {
    listSkills,
    loadSkill,
    readSkillFile,
    resolveSkillSource,
    searchSkills,
    type SkillCatalogOptions,
} from "./SkillCatalog.js";

const MANAGED_SKILL_COLLECTION = "skills";

export const SKILL_USAGE = [
    "Usage:",
    "  devshell skill list [--workspace <directory>]",
    "  devshell skill search <query> [--workspace <directory>]",
    "  devshell skill load <name> [--workspace <directory>]",
    "  devshell skill inspect <name> [--workspace <directory>]",
    "  devshell skill read <name> <path> [--workspace <directory>]",
    "  devshell skill push <name|--all> <instance...> [--workspace <local-directory>]",
    "  devshell skill push <name|--all> --tag <tag> [--workspace <local-directory>]",
    "  devshell skill get <name> <instance> [--workspace <local-directory>]",
    "",
    "Lookup priority: project .agents/skills, managed ~/.devshell/skills, global $XDG_CONFIG_HOME/agents/skills.",
    "push/get snapshots the selected local Skill and transfers it into each target Worker's ~/.devshell/skills/<name>/ directory.",
].join("\n");

export async function executeSkillCommand(
    extension: ExtensionContext,
    argv: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<CliCommandResult> {
    invocation.signal.throwIfAborted();
    requireLocalOwner(invocation);
    if (argv.length === 0 || ["help", "--help", "-h"].includes(argv[0] ?? "")) {
        if (argv.length > 1)
            throw usageError("skill help does not accept extra arguments");
        return { kind: "text", text: SKILL_USAGE };
    }

    const command = argv[0]!;
    const parsed = parseArgs(argv.slice(1));
    const options = catalogOptions(parsed.workspace, invocation);
    switch (command) {
        case "list":
            expectNoAll(parsed.all, "skill list");
            expectNoTag(parsed.tag, "skill list");
            expectPositionals(parsed.positionals, 0, "skill list");
            return json(await listSkills(options));
        case "search":
            expectNoAll(parsed.all, "skill search");
            expectNoTag(parsed.tag, "skill search");
            expectPositionals(parsed.positionals, 1, "skill search <query>");
            return json(await searchSkills(parsed.positionals[0]!, options));
        case "load":
        case "inspect":
            expectNoAll(parsed.all, `skill ${command}`);
            expectNoTag(parsed.tag, `skill ${command}`);
            expectPositionals(parsed.positionals, 1, `skill ${command} <name>`);
            return json(await loadSkill(parsed.positionals[0]!, options));
        case "read":
            expectNoAll(parsed.all, "skill read");
            expectNoTag(parsed.tag, "skill read");
            expectPositionals(
                parsed.positionals,
                2,
                "skill read <name> <path>",
            );
            return json(
                await readSkillFile(
                    parsed.positionals[0]!,
                    parsed.positionals[1]!,
                    options,
                ),
            );
        case "push":
            return json(
                await handlePush(extension, parsed, options, invocation),
            );
        case "get":
            expectNoAll(parsed.all, "skill get");
            expectNoTag(parsed.tag, "skill get");
            expectPositionals(
                parsed.positionals,
                2,
                "skill get <name> <instance>",
            );
            return json(
                await pushSkill(
                    extension,
                    parsed.positionals[0]!,
                    parsed.positionals[1]!,
                    options,
                    invocation,
                ),
            );
        default:
            throw usageError(`Unknown skill command: ${command}`);
    }
}

async function handlePush(
    extension: ExtensionContext,
    parsed: { all: boolean; positionals: string[]; tag?: string },
    options: SkillCatalogOptions,
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    if (parsed.all) {
        if (parsed.tag !== undefined) {
            expectPositionals(
                parsed.positionals,
                0,
                "skill push --all --tag <tag>",
            );
            const instances = await resolveTaggedInstances(
                extension,
                parsed.tag,
            );
            return await pushAllSkillsToInstances(
                extension,
                instances,
                options,
                invocation,
                parsed.tag,
            );
        }
        if (parsed.positionals.length === 0) {
            throw usageError("Usage: devshell skill push --all <instance...>");
        }
        const instances = uniqueInstances(parsed.positionals);
        if (instances.length === 1) {
            return await pushAllSkills(
                extension,
                instances[0]!,
                options,
                invocation,
            );
        }
        return await pushAllSkillsToInstances(
            extension,
            instances,
            options,
            invocation,
        );
    }

    if (parsed.tag !== undefined) {
        expectPositionals(
            parsed.positionals,
            1,
            "skill push <name> --tag <tag>",
        );
        const instances = await resolveTaggedInstances(extension, parsed.tag);
        return await pushSkillToInstances(
            extension,
            parsed.positionals[0]!,
            instances,
            options,
            invocation,
            parsed.tag,
        );
    }

    if (parsed.positionals.length < 2) {
        throw usageError(
            "Usage: devshell skill push <name|--all> <instance...>",
        );
    }
    const [skillName, ...rawTargets] = parsed.positionals;
    const instances = uniqueInstances(rawTargets);
    if (instances.length === 1) {
        return await pushSkill(
            extension,
            skillName!,
            instances[0]!,
            options,
            invocation,
        );
    }
    return await pushSkillToInstances(
        extension,
        skillName!,
        instances,
        options,
        invocation,
    );
}

async function resolveTaggedInstances(
    extension: ExtensionContext,
    tag: string,
): Promise<string[]> {
    const observe = extension.capabilities.instanceObserve;
    if (observe === undefined) {
        throw new Error(
            "Skill Extension requires the instance.observe capability for --tag targeting.",
        );
    }
    const records = await observe.list();
    const matched = records
        .filter((record) => record.enabled && record.tags?.includes(tag) === true)
        .map((record) => record.name);
    if (matched.length === 0) {
        throw new Error(`No enabled instances match tag "${tag}".`);
    }
    return matched;
}

async function pushSkillToInstances(
    extension: ExtensionContext,
    name: string,
    instances: readonly string[],
    options: SkillCatalogOptions,
    invocation: CliNativeCommandInvocationContext,
    tag?: string,
): Promise<ExtensionJsonValue> {
    const selected = await resolveSkillSource(name, options);
    const assets = extension.capabilities.assets;
    if (assets === undefined) {
        throw new Error("Skill Extension requires the assets capability.");
    }
    const asset = await assets.installDirectory(selected.root);
    const settled = await Promise.all(
        instances.map(async (instance): Promise<ExtensionJsonValue> => {
            try {
                const projection = await assets.projectBundle({
                    generation: asset.generation,
                    overwrite: true,
                    signal: invocation.signal,
                    target: {
                        collection: MANAGED_SKILL_COLLECTION,
                        instance,
                        key: name,
                    },
                });
                return {
                    ok: true,
                    ...(projectionResult(
                        name,
                        selected.source,
                        asset.generation,
                        instance,
                        projection,
                    ) as Record<string, ExtensionJsonValue>),
                };
            } catch (error) {
                return {
                    error: error instanceof Error ? error.message : String(error),
                    instance,
                    name,
                    ok: false,
                };
            }
        }),
    );
    const failedCount = settled.filter(
        (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            !Array.isArray(entry) &&
            entry.ok === false,
    ).length;
    return {
        count: settled.length - failedCount,
        failedCount,
        generation: asset.generation,
        instances: [...instances],
        name,
        results: settled,
        source: selected.source,
        ...(tag === undefined ? {} : { tag }),
    };
}

async function pushAllSkillsToInstances(
    extension: ExtensionContext,
    instances: readonly string[],
    options: SkillCatalogOptions,
    invocation: CliNativeCommandInvocationContext,
    tag?: string,
): Promise<ExtensionJsonValue> {
    const catalog = await listSkills(options);
    const assets = extension.capabilities.assets;
    if (assets === undefined) {
        throw new Error("Skill Extension requires the assets capability.");
    }
    const installed = await Promise.all(
        catalog.skills.map(async (entry) => {
            const selected = await resolveSkillSource(entry.name, options);
            const asset = await assets.installDirectory(selected.root);
            return { asset, entry, selected };
        }),
    );
    const results = await Promise.all(
        instances.map(async (instance): Promise<ExtensionJsonValue> => {
            const pushed: ExtensionJsonValue[] = [];
            try {
                for (const item of installed) {
                    invocation.signal.throwIfAborted();
                    const projection = await assets.projectBundle({
                        generation: item.asset.generation,
                        overwrite: true,
                        signal: invocation.signal,
                        target: {
                            collection: MANAGED_SKILL_COLLECTION,
                            instance,
                            key: item.entry.name,
                        },
                    });
                    pushed.push(
                        projectionResult(
                            item.entry.name,
                            item.selected.source,
                            item.asset.generation,
                            instance,
                            projection,
                        ),
                    );
                }
                return {
                    count: pushed.length,
                    instance,
                    ok: true,
                    pushed,
                };
            } catch (error) {
                return {
                    count: pushed.length,
                    error: error instanceof Error ? error.message : String(error),
                    instance,
                    ok: false,
                    pushed,
                };
            }
        }),
    );
    const failedCount = results.filter(
        (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            !Array.isArray(entry) &&
            entry.ok === false,
    ).length;
    return {
        count: results.length - failedCount,
        failedCount,
        instances: [...instances],
        results,
        ...(tag === undefined ? {} : { tag }),
        warnings: catalog.warnings,
    };
}

async function pushAllSkills(
    extension: ExtensionContext,
    targetText: string,
    options: SkillCatalogOptions,
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const instance = parseInstance(targetText);
    const catalog = await listSkills(options);
    const pushed: ExtensionJsonValue[] = [];
    for (const entry of catalog.skills) {
        invocation.signal.throwIfAborted();
        pushed.push(
            await pushSkill(extension, entry.name, instance, options, invocation),
        );
    }
    return {
        count: pushed.length,
        instance,
        pushed,
        warnings: catalog.warnings,
    };
}

async function pushSkill(
    extension: ExtensionContext,
    name: string,
    targetText: string,
    options: SkillCatalogOptions,
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const instance = parseInstance(targetText);
    const selected = await resolveSkillSource(name, options);
    const assets = extension.capabilities.assets;
    if (assets === undefined)
        throw new Error("Skill Extension requires the assets capability.");
    const asset = await assets.installDirectory(selected.root);
    const projection = await assets.projectBundle({
        generation: asset.generation,
        overwrite: true,
        signal: invocation.signal,
        target: {
            collection: MANAGED_SKILL_COLLECTION,
            instance,
            key: name,
        },
    });
    return projectionResult(
        name,
        selected.source,
        asset.generation,
        instance,
        projection,
    );
}

function projectionResult(
    name: string,
    source: string,
    generation: string,
    instance: string,
    projection: ExtensionAssetProjectionResult,
): ExtensionJsonValue {
    return {
        generation,
        name,
        source,
        target: {
            collection: MANAGED_SKILL_COLLECTION,
            instance,
            key: name,
        },
        projection: {
            ...(projection.directory === undefined
                ? {}
                : { directory: projection.directory }),
            transferredBytes: projection.transferredBytes,
        },
    };
}

function catalogOptions(
    requestedWorkspace: string | undefined,
    invocation: CliNativeCommandInvocationContext,
): SkillCatalogOptions {
    const caller = invocation.workingDirectory;
    if (requestedWorkspace === undefined) {
        if (caller === undefined) {
            throw usageError(
                "skill requires the local CLI working directory or --workspace <directory>",
            );
        }
        return { workspace: caller };
    }
    if (isAbsolute(requestedWorkspace))
        return { workspace: requestedWorkspace };
    if (caller === undefined) {
        throw usageError(
            "relative --workspace requires the local CLI working directory",
        );
    }
    return { workspace: resolve(caller, requestedWorkspace) };
}

function parseArgs(args: readonly string[]): {
    all: boolean;
    positionals: string[];
    tag?: string;
    workspace?: string;
} {
    const positionals: string[] = [];
    let tag: string | undefined;
    let workspace: string | undefined;
    let all = false;
    for (let index = 0; index < args.length; index += 1) {
        const value = args[index]!;
        if (value === "--workspace") {
            if (workspace !== undefined)
                throw usageError("skill --workspace may be supplied only once");
            const candidate = args[++index];
            if (candidate === undefined || candidate.length === 0) {
                throw usageError("skill --workspace requires a directory");
            }
            workspace = candidate;
            continue;
        }
        if (value === "--tag") {
            if (tag !== undefined) {
                throw usageError("skill --tag may be supplied only once");
            }
            const candidate = args[++index]?.trim();
            if (candidate === undefined || candidate.length === 0) {
                throw usageError("skill --tag requires a tag name");
            }
            tag = candidate;
            continue;
        }
        if (value === "--all") {
            all = true;
            continue;
        }
        if (value.startsWith("-"))
            throw usageError(`Unknown skill option: ${value}`);
        positionals.push(value);
    }
    return {
        all,
        positionals,
        ...(tag === undefined ? {} : { tag }),
        ...(workspace === undefined ? {} : { workspace }),
    };
}

function uniqueInstances(values: readonly string[]): string[] {
    return [...new Set(values.map(parseInstance))];
}

function parseInstance(value: string): string {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u.test(value)) {
        throw usageError("Skill target instance name is invalid.");
    }
    return value;
}

function expectNoAll(all: boolean, command: string): void {
    if (all) throw usageError(`${command} does not accept --all`);
}

function expectNoTag(tag: string | undefined, command: string): void {
    if (tag !== undefined) throw usageError(`${command} does not accept --tag`);
}

function expectPositionals(
    values: readonly string[],
    expected: number,
    usage: string,
): void {
    if (values.length !== expected)
        throw usageError(`Usage: devshell ${usage}`);
}

function requireLocalOwner(
    invocation: CliNativeCommandInvocationContext,
): void {
    if (!invocation.localOwner) {
        throw new Error(
            "Skill commands are restricted to the local owner CLI.",
        );
    }
}

function json(value: unknown): CliCommandResult {
    return { kind: "json", value: value as ExtensionJsonValue };
}

function usageError(message: string): TypeError {
    return new TypeError(`${message}\n\n${SKILL_USAGE}`);
}
