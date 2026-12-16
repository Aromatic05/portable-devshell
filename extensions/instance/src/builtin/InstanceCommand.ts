import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
    ExtensionInstanceRecord,
    ExtensionInstanceSnapshot,
    ExtensionWorkspaceEnvRecord,
    ExtensionWorkspaceEnvTarget,
} from "@portable-devshell/extension/instance";
import type {
    CliCommandResult,
    CliModelCommandInvocationContext,
    CliModelInstanceReference,
} from "@portable-devshell/extension/cli";

export const INSTANCE_USAGE = [
    "Usage:",
    "  devshell instance list [--tag <tag>]",
    "  devshell instance status <instance>",
    "  devshell instance logs <instance> [-f]",
    "  devshell instance env [show|list]",
    "  devshell instance create '<draft-json>'",
    "  devshell instance enable <instance>",
    "  devshell instance disable <instance>",
    "  devshell instance delete <instance>",
].join("\n");

export async function executeInstanceCommand(
    instances: ExtensionInstanceObserveCapability,
    argv: readonly string[],
    invocation: CliModelCommandInvocationContext,
    manage?: Partial<
        Pick<
            ExtensionInstanceManageCapability,
            "create" | "delete" | "disable" | "enable"
        >
    >,
): Promise<CliCommandResult> {
    invocation.signal.throwIfAborted();
    const [command, ...args] = argv;
    switch (command) {
        case "help":
        case "--help":
        case "-h":
            expect(args, 0, "instance help");
            return text(INSTANCE_USAGE);
        case "list":
            return await list(instances, parseListTag(args), invocation);
        case "status":
            return await status(
                instances,
                one(args, "instance status <instance>"),
                invocation,
            );
        case "logs":
            return await logs(instances, args, invocation);
        case "env":
            return await env(instances, args, invocation);
        case "create": {
            const source = one(args, "instance create '<draft-json>'");
            let draft: unknown;
            try {
                draft = JSON.parse(source);
            } catch {
                throw usage("instance create requires a valid JSON draft.");
            }
            if (typeof draft !== "object" || draft === null || Array.isArray(draft))
                throw usage("instance create requires a JSON object draft.");
            if (manage?.create === undefined)
                throw new Error("Instance Extension requires instance.manage to create.");
            return {
                kind: "json",
                value: (await manage.create(draft as ExtensionJsonValue)) as unknown as ExtensionJsonValue,
            };
        }
        case "enable": {
            const target = one(args, "instance enable <instance>");
            if (manage?.enable === undefined)
                throw new Error("Instance Extension requires instance.manage to enable.");
            const resolved = await resolveAdminTarget(target, invocation, {
                includeDisabled: true,
            });
            await manage.enable(resolved);
            return text(`Enabled instance ${target}.`);
        }
        case "disable": {
            const target = one(args, "instance disable <instance>");
            if (manage?.disable === undefined)
                throw new Error("Instance Extension requires instance.manage to disable.");
            const resolved = await resolveAdminTarget(target, invocation);
            await manage.disable(resolved);
            return text(`Disabled instance ${target}.`);
        }
        case "delete": {
            const target = one(args, "instance delete <instance>");
            if (manage?.delete === undefined)
                throw new Error("Instance Extension requires instance.manage to delete.");
            const resolved = await resolveAdminTarget(target, invocation, {
                includeDisabled: true,
            });
            await manage.delete(resolved);
            return text(`Deleted instance ${target}.`);
        }
        case undefined:
            throw usage(INSTANCE_USAGE);
        default:
            throw usage(
                `Unknown instance model command: ${command}\n\n${INSTANCE_USAGE}`,
            );
    }
}

async function list(
    instances: ExtensionInstanceObserveCapability,
    tagFilter: string | undefined,
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    const values = await instances.list();
    const filtered =
        tagFilter === undefined
            ? values
            : values.filter((value) => value.tags?.includes(tagFilter) === true);
    const projected = await Promise.all(
        filtered.map(async (value) => {
            const reference = await invocation.context.instanceReference(
                value.name,
            );
            return reference === undefined ? undefined : { reference, value };
        }),
    );
    return text(
        renderList(
            projected.filter(
                (value): value is InstanceProjection => value !== undefined,
            ),
        ),
    );
}

async function status(
    instances: ExtensionInstanceObserveCapability,
    name: string,
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    const reference = await requireReference(invocation, name);
    return text(renderSnapshot(await instances.snapshot(name), reference));
}

async function logs(
    instances: ExtensionInstanceObserveCapability,
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    const { follow, name } = parseFollow(args);
    await requireReference(invocation, name);
    if (!follow) return text(renderLogs(await instances.readLogs(name)));
    const io = invocation.io;
    if (io === undefined)
        throw usage("instance logs -f requires streaming CLI I/O");

    let nextLogSeq = 1;
    const emitNewLogs = async (): Promise<void> => {
        const entries = await instances.readLogs(name, { fromSeq: nextLogSeq });
        if (entries.length === 0) return;
        nextLogSeq = entries.at(-1)!.seq + 1;
        await io.writeStdout(renderLogs(entries));
    };

    const snapshot = await instances.snapshot(name);
    await emitNewLogs();
    await instances.watchEvents(name, {
        eventTypes: ["log.appended"],
        fromSeq: snapshot.lastSeq + 1,
        onEvent: emitNewLogs,
        onGap: async () => await emitNewLogs(),
        signal: invocation.signal,
    });
    return text("");
}

async function env(
    instances: ExtensionInstanceObserveCapability,
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    const subcommand = args[0] ?? "show";
    if (subcommand === "list") {
        expect(args.slice(1), 0, "instance env list");
        if (instances.listEnvs === undefined) return text("no workspace environments\n");
        const records = await instances.listEnvs();
        const lines: string[] = [];
        for (const record of records) {
            const visibleMembers = await projectVisibleEnvMembers(
                record,
                invocation,
            );
            if (visibleMembers.length === 0) continue;
            const primary =
                visibleMembers.find(
                    (entry) => entry.member.instance === record.instance,
                ) ?? visibleMembers[0]!;
            const entryDesc =
                primary.member.description === undefined
                    ? ""
                    : `\tdescription=${primary.member.description}`;
            lines.push(
                `${primary.member.instance}:${primary.member.workspace}\tmembers=${visibleMembers.length}${entryDesc}`,
            );
        }
        return text(
            lines.length === 0
                ? "no workspace environments\n"
                : `${lines.join("\n")}\n`,
        );
    }
    if (subcommand === "show") {
        expect(args.slice(1), 0, "instance env show");
        const currentInstance = invocation.instance;
        const currentWorkspace = invocation.workspace;
        if (
            instances.resolveEnv === undefined ||
            currentWorkspace === undefined ||
            currentWorkspace.length === 0
        ) {
            return text("no workspace environment configured for current workspace\n");
        }
        const record = await instances.resolveEnv(currentInstance, currentWorkspace);
        if (record === undefined) {
            return text("no workspace environment configured for current workspace\n");
        }
        const allInstances = await instances.list();
        const byName = new Map(allInstances.map((item) => [item.name, item]));
        const visibleMembers = await projectVisibleEnvMembers(record, invocation);
        if (visibleMembers.length === 0) {
            return text("no workspace environment configured for current workspace\n");
        }
        const lines = visibleMembers.map(({ member, reference }) => {
            const info = byName.get(member.instance);
            const ready = info?.snapshot?.ready ?? false;
            const status =
                info?.snapshot?.status ??
                (info === undefined
                    ? "unknown"
                    : info.enabled
                      ? "unavailable"
                      : "disabled");
            const projection =
                member.instance === invocation.instance || reference.current
                ? "\tcurrent=true"
                : reference.handle !== undefined
                  ? `\thandle=${reference.handle}`
                  : "";
            const desc =
                member.description === undefined
                    ? ""
                    : `\tdescription=${member.description}`;
            return `${member.instance}\t${member.workspace}\t${status}\tready=${ready}${projection}${desc}`;
        });
        return text(`${lines.join("\n")}\n`);
    }
    throw usage("instance env requires show or list");
}

async function projectVisibleEnvMembers(
    record: ExtensionWorkspaceEnvRecord,
    invocation: CliModelCommandInvocationContext,
): Promise<Array<{ member: ExtensionWorkspaceEnvTarget; reference: CliModelInstanceReference }>> {
    const members: ExtensionWorkspaceEnvTarget[] = [
        {
            ...(record.description === undefined
                ? {}
                : { description: record.description }),
            instance: record.instance,
            workspace: record.workspace,
        },
        ...record.environments,
    ];
    const projected = await Promise.all(
        members.map(async (member) => {
            const reference = await invocation.context.instanceReference(
                member.instance,
            );
            return reference === undefined ? undefined : { member, reference };
        }),
    );
    return projected.filter(
        (
            item,
        ): item is {
            member: ExtensionWorkspaceEnvTarget;
            reference: CliModelInstanceReference;
        } => item !== undefined,
    );
}

interface InstanceProjection {
    reference: CliModelInstanceReference;
    value: ExtensionInstanceRecord;
}

function renderList(values: readonly InstanceProjection[]): string {
    if (values.length === 0) return "no instances\n";
    return `${values
        .map(({ reference, value }) => {
            const status =
                value.snapshot?.status ??
                (value.enabled ? "unavailable" : "disabled");
            const ready = value.snapshot?.ready ?? false;
            const projection = reference.current
                ? "\tcurrent=true"
                : reference.handle !== undefined
                  ? `\thandle=${reference.handle}`
                  : "";
            const tags =
                value.tags !== undefined && value.tags.length > 0
                    ? `\ttags=${value.tags.join(",")}`
                    : "";
            return `${value.name}\t${status}\tready=${ready}${projection}${tags}`;
        })
        .join("\n")}\n`;
}

function renderSnapshot(
    value: ExtensionInstanceSnapshot,
    reference: CliModelInstanceReference,
): string {
    const lines = [
        `instance: ${value.name}`,
        `status: ${value.status}`,
        `ready: ${value.ready}`,
        `daemonState: ${value.daemonState}`,
        `connectionState: ${value.connectionState}`,
        `lastSeq: ${value.lastSeq}`,
        ...(reference.current
            ? ["current: true"]
            : reference.handle !== undefined
              ? [`handle: ${reference.handle}`]
              : []),
    ];
    if (
        value.lastErrorCode !== undefined ||
        value.lastErrorMessage !== undefined
    ) {
        lines.push(`lastErrorCode: ${value.lastErrorCode ?? "-"}`);
        lines.push(`lastErrorMessage: ${value.lastErrorMessage ?? "-"}`);
    }
    return `${lines.join("\n")}\n`;
}

async function requireReference(
    invocation: CliModelCommandInvocationContext,
    name: string,
): Promise<CliModelInstanceReference> {
    const reference = await invocation.context.instanceReference(name);
    if (reference !== undefined) return reference;
    throw usage(`Instance ${name} is unavailable in the current Context.`);
}

function renderLogs(
    entries: Awaited<
        ReturnType<ExtensionInstanceObserveCapability["readLogs"]>
    >,
): string {
    return entries.length === 0
        ? ""
        : `${entries.map((entry) => `[${entry.seq}] ${entry.stream} ${entry.message.replace(/\n$/u, "")}`).join("\n")}\n`;
}

function parseListTag(args: readonly string[]): string | undefined {
    if (args.length === 0) return undefined;
    if (
        args.length === 2 &&
        args[0] === "--tag" &&
        args[1] !== undefined &&
        args[1].trim().length > 0
    ) {
        return args[1].trim();
    }
    throw usage("instance list [--tag <tag>]");
}

function parseFollow(args: readonly string[]): {
    follow: boolean;
    name: string;
} {
    if (
        args.length < 1 ||
        args.length > 2 ||
        args[0] === undefined ||
        args[0].length === 0
    ) {
        throw usage("instance logs <instance> [-f]");
    }
    if (args.length === 1) return { follow: false, name: args[0] };
    if (args[1] !== "-f") throw usage("instance logs <instance> [-f]");
    return { follow: true, name: args[0] };
}

function one(args: readonly string[], usageText: string): string {
    if (args.length !== 1 || args[0] === undefined || args[0].length === 0)
        throw usage(usageText);
    return args[0];
}

function expect(
    args: readonly string[],
    count: number,
    usageText: string,
): void {
    if (args.length !== count) throw usage(usageText);
}

function text(value: string): CliCommandResult {
    return { kind: "text", text: value };
}

async function resolveAdminTarget(
    target: string,
    invocation: CliModelCommandInvocationContext,
    options?: { includeDisabled?: boolean },
): Promise<string> {
    if (invocation.context.resolveInstanceTarget !== undefined) {
        const resolved = await invocation.context.resolveInstanceTarget(target, {
            autoAttach: false,
            ...(options?.includeDisabled === true
                ? { includeDisabled: true }
                : {}),
        });
        if (resolved === undefined) {
            throw usage(`Instance ${target} is unavailable in the current Context.`);
        }
        return resolved.instance;
    }
    return target;
}

function usage(message: string): TypeError {
    return new TypeError(message);
}
