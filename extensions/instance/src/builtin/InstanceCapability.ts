import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    nonEmpty,
    optBool,
    optStr,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type {
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
    ExtensionInstanceRecord,
    ExtensionInstanceSnapshot,
    ExtensionWorkspaceEnvRecord,
    ExtensionWorkspaceEnvTarget,
} from "@portable-devshell/extension/instance";

type InstanceManage = Partial<
    Pick<ExtensionInstanceManageCapability, "create" | "delete" | "disable" | "enable">
>;
type InstanceReference = { readonly current: boolean; readonly handle?: string };
type InstanceProjection = {
    readonly reference: InstanceReference;
    readonly value: ExtensionInstanceRecord;
};

const instanceSchema = strictObj({ instance: nonEmpty });
const modelOnly = ["model"] as const;

export const instanceCapability = defineCapabilityObject({
    cli: {
        summary:
            "Inspect and create portable-devshell instances and obtain Context-scoped remote handles",
        title: "Instance",
    },
    id: "instance",
    methods: [
        {
            audiences: modelOnly,
            input: strictObj({ tag: optStr }),
            name: "list",
            summary: "List instances visible in the current Context with optional --tag filter.",
        },
        {
            audiences: modelOnly,
            cli: { positionals: ["instance"] },
            input: instanceSchema,
            name: "status",
            summary: "Inspect status and Context handle for a visible instance.",
        },
        {
            audiences: modelOnly,
            cli: { positionals: ["instance"], shortFlags: { f: "follow" } },
            input: strictObj({ follow: optBool, instance: nonEmpty }),
            name: "logs",
            summary: "Read or stream (-f/--follow) logs for a visible instance.",
        },
        {
            audiences: modelOnly,
            cli: { aliases: ["env show"] },
            name: "env",
            summary: "Show the configured workspace environment peers for the current workspace.",
        },
        {
            audiences: modelOnly,
            cli: { aliases: ["env list"] },
            name: "envList",
            summary: "List visible configured workspace environments.",
        },
        {
            audiences: modelOnly,
            input: Type.Object({}, { additionalProperties: true }),
            mutating: true,
            name: "create",
            summary: "Create a new instance from a JSON draft object.",
        },
        {
            audiences: modelOnly,
            cli: { positionals: ["instance"] },
            input: instanceSchema,
            mutating: true,
            name: "enable",
            summary: "Enable an instance within the current Context scope.",
        },
        {
            audiences: modelOnly,
            cli: { positionals: ["instance"] },
            input: instanceSchema,
            mutating: true,
            name: "disable",
            summary: "Disable an instance within the current Context scope.",
        },
        {
            audiences: modelOnly,
            cli: { positionals: ["instance"] },
            input: instanceSchema,
            mutating: true,
            name: "delete",
            summary: "Delete an instance within the current Context scope.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Inspect and manage portable-devshell instances within the current Context.",
});

export const instanceCapabilityDescriptor = instanceCapability.descriptor;

export function createInstanceCapabilityBinding(
    instances: ExtensionInstanceObserveCapability,
    manage?: InstanceManage,
): CodeObjectBinding {
    return instanceCapability.bind({
        create: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            if (manage?.create === undefined)
                throw new Error("Instance Extension requires instance.manage to create.");
            return (await manage.create(
                args as ExtensionJsonValue,
            )) as unknown as ExtensionJsonValue;
        },

        delete: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            if (manage?.delete === undefined)
                throw new Error("Instance Extension requires instance.manage to delete.");
            const target = args.instance as string;
            await manage.delete(await resolveAdminTarget(target, ctx, true));
            return `Deleted instance ${target}.`;
        },

        disable: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            if (manage?.disable === undefined)
                throw new Error("Instance Extension requires instance.manage to disable.");
            const target = args.instance as string;
            await manage.disable(await resolveAdminTarget(target, ctx, false));
            return `Disabled instance ${target}.`;
        },

        enable: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            if (manage?.enable === undefined)
                throw new Error("Instance Extension requires instance.manage to enable.");
            const target = args.instance as string;
            await manage.enable(await resolveAdminTarget(target, ctx, true));
            return `Enabled instance ${target}.`;
        },

        env: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            if (instances.resolveEnv === undefined || !ctx.instance || !ctx.workspace) {
                return "no workspace environment configured for current workspace\n";
            }
            const record = await instances.resolveEnv(ctx.instance, ctx.workspace);
            if (record === undefined)
                return "no workspace environment configured for current workspace\n";
            const [allInstances, visibleMembers] = await Promise.all([
                instances.list(),
                projectVisibleEnvMembers(record, ctx),
            ]);
            if (visibleMembers.length === 0)
                return "no workspace environment configured for current workspace\n";
            const byName = new Map(allInstances.map((item) => [item.name, item]));
            return `${visibleMembers
                .map(({ member, reference }) => {
                    const info = byName.get(member.instance);
                    const status =
                        info?.snapshot?.status ??
                        (info === undefined
                            ? "unknown"
                            : info.enabled
                              ? "unavailable"
                              : "disabled");
                    const projection =
                        member.instance === ctx.instance || reference.current
                            ? "\tcurrent=true"
                            : reference.handle !== undefined
                              ? `\thandle=${reference.handle}`
                              : "";
                    const desc =
                        member.description === undefined
                            ? ""
                            : `\tdescription=${member.description}`;
                    return `${member.instance}\t${member.workspace}\t${status}\tready=${info?.snapshot?.ready ?? false}${projection}${desc}`;
                })
                .join("\n")}\n`;
        },

        envList: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            if (instances.listEnvs === undefined) return "no workspace environments\n";
            const lines: string[] = [];
            for (const record of await instances.listEnvs()) {
                const visibleMembers = await projectVisibleEnvMembers(record, ctx);
                if (visibleMembers.length === 0) continue;
                const primary =
                    visibleMembers.find((entry) => entry.member.instance === record.instance) ??
                    visibleMembers[0]!;
                const desc =
                    primary.member.description === undefined
                        ? ""
                        : `\tdescription=${primary.member.description}`;
                lines.push(
                    `${primary.member.instance}:${primary.member.workspace}\tmembers=${visibleMembers.length}${desc}`,
                );
            }
            return lines.length === 0 ? "no workspace environments\n" : `${lines.join("\n")}\n`;
        },

        list: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const tag = typeof args.tag === "string" ? args.tag.trim() : undefined;
            if (args.tag !== undefined && !tag) throw new TypeError("instance list [--tag <tag>]");
            const values = await instances.list();
            const filtered =
                tag === undefined
                    ? values
                    : values.filter((value) => value.tags?.includes(tag) === true);
            const projected = await Promise.all(
                filtered.map(async (value) => {
                    const reference = await ctx.instanceReference?.(value.name);
                    return reference === undefined ? undefined : { reference, value };
                }),
            );
            return renderList(
                projected.filter((entry): entry is InstanceProjection => entry !== undefined),
            );
        },

        logs: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const name = args.instance as string;
            await requireReference(ctx, name);
            if (args.follow !== true) return renderLogs(await instances.readLogs(name));
            const io = ctx.io;
            if (io === undefined)
                throw new TypeError("instance logs -f requires streaming CLI I/O");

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
                onGap: emitNewLogs,
                signal: ctx.signal,
            });
            return "";
        },

        status: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const name = args.instance as string;
            const reference = await requireReference(ctx, name);
            return renderSnapshot(await instances.snapshot(name), reference);
        },
    });
}

async function projectVisibleEnvMembers(
    record: ExtensionWorkspaceEnvRecord,
    ctx: CodeObjectInvocationContext,
): Promise<
    Array<{ readonly member: ExtensionWorkspaceEnvTarget; readonly reference: InstanceReference }>
> {
    const members: ExtensionWorkspaceEnvTarget[] = [
        {
            ...(record.description === undefined ? {} : { description: record.description }),
            instance: record.instance,
            workspace: record.workspace,
        },
        ...record.environments,
    ];
    const projected = await Promise.all(
        members.map(async (member) => {
            const reference = await ctx.instanceReference?.(member.instance);
            return reference === undefined ? undefined : { member, reference };
        }),
    );
    return projected.filter(
        (
            item,
        ): item is {
            readonly member: ExtensionWorkspaceEnvTarget;
            readonly reference: InstanceReference;
        } => item !== undefined,
    );
}

function renderList(values: readonly InstanceProjection[]): string {
    if (values.length === 0) return "no instances\n";
    return `${values
        .map(({ reference, value }) => {
            const status = value.snapshot?.status ?? (value.enabled ? "unavailable" : "disabled");
            const projection = reference.current
                ? "\tcurrent=true"
                : reference.handle !== undefined
                  ? `\thandle=${reference.handle}`
                  : "";
            const tags =
                value.tags !== undefined && value.tags.length > 0
                    ? `\ttags=${value.tags.join(",")}`
                    : "";
            return `${value.name}\t${status}\tready=${value.snapshot?.ready ?? false}${projection}${tags}`;
        })
        .join("\n")}\n`;
}

function renderSnapshot(value: ExtensionInstanceSnapshot, reference: InstanceReference): string {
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
    if (value.lastErrorCode !== undefined || value.lastErrorMessage !== undefined) {
        lines.push(`lastErrorCode: ${value.lastErrorCode ?? "-"}`);
        lines.push(`lastErrorMessage: ${value.lastErrorMessage ?? "-"}`);
    }
    return `${lines.join("\n")}\n`;
}

function renderLogs(
    entries: Awaited<ReturnType<ExtensionInstanceObserveCapability["readLogs"]>>,
): string {
    return entries.length === 0
        ? ""
        : `${entries.map((e) => `[${e.seq}] ${e.stream} ${e.message.replace(/\n$/u, "")}`).join("\n")}\n`;
}

async function requireReference(
    ctx: CodeObjectInvocationContext,
    name: string,
): Promise<InstanceReference> {
    const reference = await ctx.instanceReference?.(name);
    if (reference !== undefined) return reference;
    throw new TypeError(`Instance ${name} is unavailable in the current Context.`);
}

async function resolveAdminTarget(
    target: string,
    ctx: CodeObjectInvocationContext,
    includeDisabled: boolean,
): Promise<string> {
    if (ctx.resolveInstanceTarget !== undefined) {
        const resolved = await ctx.resolveInstanceTarget(target, {
            autoAttach: false,
            ...(includeDisabled ? { includeDisabled: true } : {}),
        });
        if (resolved === undefined)
            throw new TypeError(`Instance ${target} is unavailable in the current Context.`);
        return resolved.instance;
    }
    if (ctx.localOwner === true && ctx.audience === "native") return target;
    throw new TypeError(`Instance ${target} is unavailable in the current Context.`);
}
