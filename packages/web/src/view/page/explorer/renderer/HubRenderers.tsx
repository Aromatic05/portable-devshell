import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
    Errors,
    Input,
    type JsonValue,
    type ToolCallExecutionTrace,
    type ToolCallPipelineDescription,
    type ToolCallPipelineHookDescriptor,
} from "@portable-devshell/shared";

import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import { webRouteHref } from "../../../../app/Route.js";
import * as P from "../shell/Primitives.js";
import {
    ActionBtn,
    CellStack,
    DataTable,
    ExplorerSection,
    Muted,
    NavLink,
    OverviewBar,
    RefreshBtn,
    Row,
    Stack,
    StatusTag,
    str,
    Tag,
} from "../shell/Primitives.js";
import type { ExplorerNodeContext } from "./Registry.js";

function parsePipeline(raw: JsonValue | undefined): ToolCallPipelineDescription | undefined {
    const rec = P.asRecord(raw);
    if (!rec) return undefined;
    const hooks = (v: JsonValue | undefined): ToolCallPipelineHookDescriptor[] =>
        P.asRecords(v).map((i) => ({
            hook: str(i.hook, ""),
            id: str(i.id, ""),
            ...(typeof i.owner === "string" ? { owner: i.owner } : {}),
        }));
    return {
        executors: P.asStrings(rec.executors),
        inboundReview: hooks(rec.inboundReview),
        inboundRewrite: hooks(rec.inboundRewrite),
        outboundReview: hooks(rec.outboundReview),
        outboundRewrite: hooks(rec.outboundRewrite),
    };
}

const TRACE_STATUS_GROUPS = {
    completed: new Set(["completed", "succeeded", "ok"]),
    failed: new Set(["failed", "error"]),
    rejected: new Set(["rejected", "denied", "blocked"]),
} as const;

export function ToolCallHubView({
    ctx,
    instance: fixedInstance,
}: {
    ctx: ExplorerNodeContext;
    instance?: string;
}) {
    const { instances } = useDomainSnapshot(useWebDomains().instances);
    const [selectedInstance, setSelectedInstance] = useState(fixedInstance ?? "");
    const [toolFilter, setToolFilter] = useState("");
    const [debouncedTool, setDebouncedTool] = useState("");
    const [statusFilter, setStatusFilter] = useState<"all" | "completed" | "failed" | "rejected">(
        "all",
    );
    const [expandedCallId, setExpandedCallId] = useState<string>();
    const [expandedTrace, setExpandedTrace] = useState<ToolCallExecutionTrace>();
    const traceReqRef = useRef(0);
    const expandedRef = useRef<string | undefined>(undefined);
    expandedRef.current = expandedCallId;
    const effectiveInstance = fixedInstance ?? (selectedInstance.trim() || undefined);

    useEffect(() => {
        const t = window.setTimeout(() => setDebouncedTool(toolFilter.trim()), 250);
        return () => window.clearTimeout(t);
    }, [toolFilter]);

    const pipelineQuery = P.useRpcQuery(
        async () =>
            parsePipeline(
                await ctx.invoke(
                    "/control/toolcalls",
                    "pipeline",
                    effectiveInstance ? { instance: effectiveInstance } : {},
                ),
            ),
        [ctx.activeSpace.id, effectiveInstance],
    );
    const tracesQuery = P.useRpcQuery(async () => {
        const payload: Record<string, JsonValue> = {
            limit: 50,
            ...(debouncedTool ? { toolName: debouncedTool } : {}),
            ...(!fixedInstance && effectiveInstance ? { instance: effectiveInstance } : {}),
        };
        const res = fixedInstance
            ? await ctx.invoke(`/instances/${fixedInstance}/toolcalls`, "recentTraces", payload)
            : await ctx.invoke("/control/toolcalls", "recent", payload);
        return P.extractRecords(res, "traces") as unknown as ToolCallExecutionTrace[];
    }, [ctx.activeSpace.id, debouncedTool, effectiveInstance, fixedInstance]);
    const failureQuery = P.useRpcQuery(
        async () =>
            fixedInstance
                ? P.asRecord(
                      await ctx.invoke(`/instances/${fixedInstance}/toolcalls`, "failureSummary", {
                          limit: 100,
                      }),
                  )
                : undefined,
        [ctx.activeSpace.id, fixedInstance],
        Boolean(fixedInstance),
    );

    const pipeline = pipelineQuery.data;
    const traces = tracesQuery.data ?? [];
    const filteredTraces = useMemo(
        () =>
            statusFilter === "all"
                ? traces
                : traces.filter((t) =>
                      TRACE_STATUS_GROUPS[statusFilter].has(String(t.status ?? "").toLowerCase()),
                  ),
        [statusFilter, traces],
    );
    const stages = pipeline
        ? [
              ["in-review", "1. Inbound Review", pipeline.inboundReview],
              ["in-rewrite", "2. Inbound Rewrite", pipeline.inboundRewrite],
              [
                  "executors",
                  "3. Executors",
                  pipeline.executors.map((name): ToolCallPipelineHookDescriptor => ({
                      hook: name,
                      id: name,
                  })),
              ],
              ["out-rewrite", "4. Outbound Rewrite", pipeline.outboundRewrite],
              ["out-review", "5. Outbound Review", pipeline.outboundReview],
          ].map(([key, label, items]) => ({
              items: items as readonly ToolCallPipelineHookDescriptor[],
              key: key as string,
              label: label as string,
          }))
        : [];
    const totalHooks = pipeline
        ? pipeline.inboundReview.length +
          pipeline.inboundRewrite.length +
          pipeline.outboundRewrite.length +
          pipeline.outboundReview.length
        : 0;

    const toggleTrace = async (trace: ToolCallExecutionTrace) => {
        if (expandedCallId === trace.callId) {
            traceReqRef.current += 1;
            setExpandedCallId(undefined);
            setExpandedTrace(undefined);
            return;
        }
        const reqId = ++traceReqRef.current;
        setExpandedCallId(trace.callId);
        setExpandedTrace(trace);
        if (!Array.isArray(trace.steps) || trace.steps.length === 0) {
            try {
                const detail = P.asRecord(
                    await ctx.invoke("/control/toolcalls", "getTrace", { callId: trace.callId }),
                );
                if (
                    reqId === traceReqRef.current &&
                    expandedRef.current === trace.callId &&
                    Input.isRecord(detail?.trace)
                ) {
                    setExpandedTrace(detail.trace as unknown as ToolCallExecutionTrace);
                }
            } catch {
                // Keep summary trace if getTrace is unavailable.
            }
        }
    };

    const renderStepCells = (step: ToolCallExecutionTrace["steps"][number]) => [
        ["mono", step.stage] as const,
        [
            "mono",
            <>
                <span>{step.hook}</span>
                {step.owner && (
                    <>
                        {" "}
                        <NavLink
                            className="explorer-mono"
                            label={`(${step.owner})`}
                            nav={ctx.navigate}
                            to={`/extensions/${step.owner}`}
                        />{" "}
                        <NavLink
                            label="Config"
                            nav={ctx.navigate}
                            title={`Open /config/extensions/${step.owner}`}
                            to={`/config/extensions/${step.owner}`}
                        />
                    </>
                )}
            </>,
        ] as const,
        [
            "muted",
            "decision" in step ? (
                <>
                    <StatusTag
                        label={step.decision}
                        status={step.decision === "reject" ? "denied" : "active"}
                    />
                    {step.reason ? ` — ${step.reason}` : ""}
                </>
            ) : (
                <span>
                    {step.kindBefore} → {step.kindAfter}
                    {step.changedPaths.length > 0
                        ? ` · changed: ${step.changedPaths.join(", ")}`
                        : step.changed
                          ? " · modified"
                          : " · unchanged"}
                </span>
            ),
        ] as const,
        ["mono muted", `${step.durationMs}ms`] as const,
    ];

    const renderTraceRow = (trace: ToolCallExecutionTrace) => {
        const isOpen = expandedCallId === trace.callId;
        const activeTrace =
            isOpen && expandedTrace?.callId === trace.callId ? expandedTrace : trace;
        const started = P.formatLocalTime(trace.startedAtMs, true);
        const auditHref = webRouteHref({
            callId: trace.callId,
            instance: trace.instance,
            page: "audit",
            view: "call",
        });
        return (
            <Fragment key={trace.callId}>
                <tr>
                    <td>
                        <CellStack
                            primary={
                                <ActionBtn
                                    className="explorer-mono"
                                    onClick={() => void toggleTrace(trace)}
                                    variant="link"
                                >
                                    {isOpen ? "▾ " : "▸ "}
                                    {trace.toolName}
                                </ActionBtn>
                            }
                            secondary={trace.callId}
                            secondaryMono
                        />
                    </td>
                    <td className="explorer-mono">{trace.instance}</td>
                    <td className="explorer-muted">
                        {Array.isArray(trace.steps) ? trace.steps.length : 0}
                    </td>
                    <td>
                        <StatusTag status={trace.status} />
                    </td>
                    <td className="explorer-mono explorer-muted" title={started.full}>
                        <CellStack
                            primary={started.short}
                            secondary={
                                <a className="explorer-link-btn" href={auditHref}>
                                    Audit →
                                </a>
                            }
                        />
                    </td>
                </tr>
                {isOpen && (
                    <tr className="explorer-trace-detail-row">
                        <td colSpan={5}>
                            <div className="explorer-card-panel">
                                <div className="explorer-section-bar">
                                    <span className="explorer-mono explorer-muted">
                                        Trace for {trace.toolName} ({trace.callId})
                                    </span>
                                    <a className="explorer-link-btn" href={auditHref}>
                                        Open in Audit →
                                    </a>
                                </div>
                                <DataTable
                                    cells={renderStepCells}
                                    columns="Stage|Hook / Owner|Outcome|Duration"
                                    empty={<Muted>No hook steps recorded.</Muted>}
                                    items={activeTrace.steps}
                                    keyOf={(step, idx) => `${step.stage}:${step.id}:${idx}`}
                                />
                            </div>
                        </td>
                    </tr>
                )}
            </Fragment>
        );
    };

    return (
        <Stack>
            <OverviewBar
                actions={
                    <Row>
                        {!fixedInstance && (
                            <P.CompactSelect
                                ariaLabel="Filter pipeline by instance"
                                onChange={setSelectedInstance}
                                options={instances.map((i) => i.name)}
                                placeholder="All instances"
                                value={selectedInstance}
                            />
                        )}
                        <P.CompactInput
                            ariaLabel="Filter traces by tool name"
                            onChange={setToolFilter}
                            placeholder="Filter tool name…"
                            type="search"
                            value={toolFilter}
                        />
                        <RefreshBtn
                            disabled={pipelineQuery.loading || tracesQuery.loading}
                            onClick={() => (
                                void pipelineQuery.reload(),
                                void tracesQuery.reload(),
                                fixedInstance && void failureQuery.reload()
                            )}
                        />
                    </Row>
                }
                items={[
                    ["Pipeline Hooks", totalHooks],
                    ["Executors", pipeline?.executors.length ?? 0],
                    ["Recent Traces", traces.length],
                    failureQuery.data && [
                        "Failures",
                        `${str(failureQuery.data.failed, "0")} / ${str(failureQuery.data.total, "0")}`,
                    ],
                ]}
            />
            <P.ActionBanners error={pipelineQuery.error ?? tracesQuery.error} />
            <ExplorerSection
                title={`Pipeline Execution Order${effectiveInstance ? ` · ${effectiveInstance}` : ""}`}
            >
                <DataTable
                    cells={(stage) => [
                        ["mono", stage.label],
                        stage.items.length === 0 ? (
                            <Muted>None</Muted>
                        ) : (
                            <P.Pills>
                                {stage.items.map((item, idx) =>
                                    item.owner ? (
                                        <ActionBtn
                                            className="explorer-mono"
                                            key={`${stage.key}:${item.id}:${idx}`}
                                            label={`${item.hook} (${item.owner})`}
                                            onClick={() =>
                                                ctx.navigate(`/extensions/${item.owner}`)
                                            }
                                            title={`Open extension ${item.owner} (id=${item.id})`}
                                            variant="pill"
                                        />
                                    ) : (
                                        <Tag
                                            key={`${stage.key}:${item.id}:${idx}`}
                                            mono
                                            title={`id=${item.id}`}
                                        >
                                            {item.hook}
                                        </Tag>
                                    ),
                                )}
                            </P.Pills>
                        ),
                    ]}
                    columns="Stage|Hooks / Executors"
                    empty="Loading pipeline topology…"
                    items={stages}
                    keyOf="key"
                />
            </ExplorerSection>
            <ExplorerSection
                actions={
                    <P.ChipGroup
                        active={statusFilter}
                        ariaLabel="Filter traces by status"
                        items={["all", "rejected", "failed", "completed"]}
                        onChange={setStatusFilter}
                        role="group"
                    />
                }
                title={`Recent Call Traces (${filteredTraces.length})`}
            >
                <P.TableShell
                    columns="Call / Tool|Instance|Steps|Status|Started"
                    empty={
                        traces.length === 0
                            ? "No recent tool call traces recorded yet."
                            : `No ${statusFilter} traces match the current filter.`
                    }
                    isEmpty={filteredTraces.length === 0}
                >
                    {filteredTraces.map(renderTraceRow)}
                </P.TableShell>
            </ExplorerSection>
        </Stack>
    );
}

interface SkillCatalogItem {
    readonly description: string;
    readonly files: readonly string[];
    readonly hash: string;
    readonly name: string;
    readonly source: string;
}

interface SkillProjectionInstance {
    readonly enabled: boolean;
    readonly instance: string;
    readonly provider: string;
    readonly skills: readonly {
        readonly inSync: boolean;
        readonly localHash: string | null;
        readonly name: string;
        readonly projectedAt: string;
    }[];
}

const projectionBadge = (hasLocal: boolean, inSync: boolean) =>
    !hasLocal
        ? { label: "not pushed", status: "neutral" }
        : inSync
          ? { label: "in sync", status: "active" }
          : { label: "out of sync", status: "warn" };

export function SkillHubView({ ctx }: { ctx: ExplorerNodeContext }) {
    const rpc = P.useRpcActions(ctx);
    const [preview, setPreview] = useState<{
        readonly content?: string;
        readonly error?: string;
        readonly files: readonly string[];
        readonly loading: boolean;
        readonly name: string;
        readonly path: string;
    }>();
    const [selectedProj, setSelectedProj] = useState<{
        readonly catalogHash: string;
        readonly enabled: boolean;
        readonly inSync: boolean;
        readonly instance: string;
        readonly localHash: string | null;
        readonly projectedAt?: string;
        readonly skillName: string;
    }>();
    const openFileReqRef = useRef(0);

    const catalogQuery = P.useListQuery<SkillCatalogItem>(ctx, "/control/skills", "catalog", {
        key: "skills",
    });
    const projectionsQuery = P.useListQuery<SkillProjectionInstance>(
        ctx,
        "/control/skills",
        "projections",
        { key: "instances" },
    );
    const skills = catalogQuery.data ?? [];
    const projInstances = projectionsQuery.data ?? [];
    const sf = P.useSearchFilter(skills, {
        matchesQuery: (s, q) => `${s.name} ${s.source} ${s.description}`.toLowerCase().includes(q),
    });

    const openFile = async (name: string, path: string, files: readonly string[]) => {
        const reqId = ++openFileReqRef.current;
        setPreview({ files, loading: true, name, path });
        try {
            const res = P.asRecord(await ctx.invoke("/control/skills", "read", { name, path }));
            if (reqId === openFileReqRef.current)
                setPreview({
                    content: typeof res?.content === "string" ? res.content : "",
                    files,
                    loading: false,
                    name,
                    path,
                });
        } catch (err) {
            if (reqId === openFileReqRef.current)
                setPreview({ error: Errors.message(err), files, loading: false, name, path });
        }
    };

    const pushSkills = (
        key: string,
        payload: Record<string, JsonValue>,
        notice: string,
        onSuccess?: () => void,
    ) =>
        rpc.run(
            key,
            async () => {
                const res = P.asRecord(await ctx.invoke("/control/skills", "push", payload));
                await projectionsQuery.reload();
                if (res && typeof res.failedCount === "number" && res.failedCount > 0) {
                    const failed = P.asRecords(res.results)
                        .filter((r) => r.ok === false || typeof r.error === "string")
                        .map((r) => {
                            const tgt = [r.instance, r.name]
                                .filter((x): x is string => typeof x === "string")
                                .join("/");
                            const reason = str(r.error ?? r.message, "push failed");
                            return tgt ? `${tgt}: ${reason}` : reason;
                        });
                    const detail = failed.length > 0 ? ` (${failed.slice(0, 3).join("; ")})` : "";
                    const ok = typeof res.count === "number" ? `${res.count} succeeded, ` : "";
                    throw new Error(
                        `Skill push completed with errors: ${ok}${res.failedCount} failed${detail}.`,
                    );
                }
                onSuccess?.();
            },
            notice,
        );

    const enabledInstances = projInstances.filter((i) => i.enabled).map((i) => i.instance);

    const renderProjCells = (inst: SkillProjectionInstance): readonly P.TableCellSpec[] => {
        const byName = new Map(inst.skills.map((s) => [s.name, s]));
        return [
            <CellStack
                mono
                primary={inst.instance}
                secondary={`${inst.provider}${inst.enabled ? "" : " · disabled"}`}
            />,
            <P.Pills>
                {skills.map((skill) => {
                    const proj = byName.get(skill.name);
                    const badge = projectionBadge(Boolean(proj), proj?.inSync === true);
                    return (
                        <ActionBtn
                            key={skill.name}
                            onClick={() =>
                                setSelectedProj({
                                    catalogHash: skill.hash,
                                    enabled: inst.enabled,
                                    inSync: proj?.inSync === true,
                                    instance: inst.instance,
                                    localHash: proj?.localHash ?? null,
                                    projectedAt: proj?.projectedAt,
                                    skillName: skill.name,
                                })
                            }
                            title={`Inspect projection drift for ${skill.name} on ${inst.instance}`}
                            variant="pill"
                        >
                            <span className="explorer-mono">{skill.name}</span>
                            <StatusTag label={badge.label} status={badge.status} />
                        </ActionBtn>
                    );
                })}
            </P.Pills>,
            <ActionBtn
                busy={rpc.busyKey === `push-inst:${inst.instance}`}
                busyLabel="Pushing…"
                disabled={!inst.enabled || skills.length === 0 || rpc.busy}
                label="Push All"
                onClick={() =>
                    void pushSkills(
                        `push-inst:${inst.instance}`,
                        { all: true, instance: inst.instance },
                        `Synced all skills to ${inst.instance}.`,
                    )
                }
            />,
        ];
    };

    return (
        <Stack>
            <OverviewBar
                actions={
                    <Row>
                        <P.CompactInput
                            ariaLabel="Filter skills"
                            onChange={sf.setQuery}
                            placeholder="Filter skills…"
                            type="search"
                            value={sf.query}
                        />
                        {enabledInstances.length > 0 && skills.length > 0 && (
                            <P.InlineConfirmButton
                                armedContent={<Muted>Targets: {enabledInstances.join(", ")}</Muted>}
                                busyLabel="Syncing…"
                                className="explorer-exec-btn sm"
                                confirmLabel={`Confirm Sync (${enabledInstances.length})`}
                                disabled={rpc.busy}
                                isBusy={rpc.busyKey === "sync-all"}
                                label="Sync All"
                                onConfirm={() =>
                                    void pushSkills(
                                        "sync-all",
                                        { all: true, instances: enabledInstances },
                                        `Synced all skills to ${enabledInstances.length} instance(s).`,
                                    )
                                }
                            />
                        )}
                        <RefreshBtn
                            disabled={catalogQuery.loading || projectionsQuery.loading}
                            onClick={() => (
                                void catalogQuery.reload(),
                                void projectionsQuery.reload()
                            )}
                        />
                    </Row>
                }
                items={[
                    ["Catalog Skills", skills.length],
                    ["Target Instances", projInstances.length],
                ]}
            />
            <P.ActionBanners
                error={rpc.error ?? catalogQuery.error ?? projectionsQuery.error}
                notice={rpc.notice}
            />
            <ExplorerSection title={`Skill Catalog (${sf.filtered.length})`}>
                <DataTable
                    cells={(skill) => [
                        ["mono", skill.name],
                        <Tag mono>{skill.source}</Tag>,
                        ["muted", skill.description || "—"],
                        ["muted", skill.files.length],
                        <ActionBtn
                            label="Read SKILL.md"
                            onClick={() => void openFile(skill.name, "SKILL.md", skill.files)}
                        />,
                    ]}
                    columns="Skill|Source|Description|Files|Action"
                    empty="No skills found in catalog."
                    items={sf.filtered}
                    keyOf="name"
                />
            </ExplorerSection>
            {preview && (
                <ExplorerSection
                    actions={
                        <Row>
                            {preview.files.length > 1 && (
                                <P.CompactSelect
                                    ariaLabel="Select skill file"
                                    onChange={(f) => void openFile(preview.name, f, preview.files)}
                                    options={preview.files}
                                    value={preview.path}
                                />
                            )}
                            <ActionBtn label="Close" onClick={() => setPreview(undefined)} />
                        </Row>
                    }
                    title={
                        <>
                            {preview.name} · <code>{preview.path}</code>
                        </>
                    }
                >
                    {preview.error ? (
                        <P.Banner tone="deny">{preview.error}</P.Banner>
                    ) : preview.loading ? (
                        <p className="explorer-muted">Loading file…</p>
                    ) : (
                        <pre className="explorer-invoke-output">{preview.content ?? ""}</pre>
                    )}
                </ExplorerSection>
            )}
            <ExplorerSection title="Multi-Instance Projection Matrix">
                <DataTable
                    cells={renderProjCells}
                    columns="Instance|Projected Skills|Action"
                    empty="No instances configured for projection."
                    items={projInstances}
                    keyOf="instance"
                />
                {selectedProj &&
                    (() => {
                        const sp = selectedProj;
                        const pushKey = `push:${sp.instance}:${sp.skillName}`;
                        return (
                            <div
                                aria-label="Skill projection inspector"
                                className="explorer-card-panel"
                                role="region"
                            >
                                <div className="explorer-section-bar">
                                    <strong>
                                        Projection: <code>{sp.skillName}</code> →{" "}
                                        <code>{sp.instance}</code>
                                    </strong>
                                    <ActionBtn
                                        label="Close"
                                        onClick={() => setSelectedProj(undefined)}
                                    />
                                </div>
                                <P.KvGrid
                                    items={[
                                        [
                                            "Status",
                                            <StatusTag
                                                {...projectionBadge(
                                                    sp.localHash !== null,
                                                    sp.inSync,
                                                )}
                                            />,
                                        ],
                                        [
                                            "Catalog hash",
                                            <code className="explorer-mono">{sp.catalogHash}</code>,
                                        ],
                                        [
                                            "Local hash",
                                            <code className="explorer-mono">
                                                {sp.localHash ?? "not pushed"}
                                            </code>,
                                        ],
                                        [
                                            "Projected at",
                                            <span className="explorer-mono">
                                                {P.maybeLocalTime(sp.projectedAt)?.short ?? "—"}
                                            </span>,
                                        ],
                                    ]}
                                />
                                <div className="explorer-action-row">
                                    <P.InlineConfirmButton
                                        busyLabel="Pushing…"
                                        className="explorer-exec-btn sm"
                                        confirmLabel="Confirm Push"
                                        disabled={!sp.enabled || rpc.busy}
                                        isBusy={rpc.busyKey === pushKey}
                                        label="Push / Overwrite"
                                        onConfirm={() =>
                                            void pushSkills(
                                                pushKey,
                                                { instance: sp.instance, name: sp.skillName },
                                                `Pushed "${sp.skillName}" to ${sp.instance}.`,
                                                () => setSelectedProj(undefined),
                                            )
                                        }
                                    />
                                </div>
                            </div>
                        );
                    })()}
            </ExplorerSection>
        </Stack>
    );
}

export function ContextDetailView({ ctx }: { ctx: ExplorerNodeContext }) {
    const { instances } = useDomainSnapshot(useWebDomains().instances);
    const ctxId = ctx.node.name;
    const path = `/contexts/${ctxId}`;
    const rpc = P.useRpcActions(ctx);
    const [attachInstance, setAttachInstance] = useState("");
    const [attachWorkspace, setAttachWorkspace] = useState("");

    const detailQuery = P.useRpcQuery(
        async () => P.asRecord(await ctx.invoke(path, "get", {})),
        [ctxId, ctx.activeSpace.id],
    );
    const secretsQuery = P.useListQuery(ctx, "/control/secret", "list", {
        input: { ctxId },
        key: "secrets",
        optional: true,
    });
    const ctxRpc = rpc.on(path, { reload: detailQuery.reload });
    const record = detailQuery.data ?? P.asRecord(ctx.stateSnapshot);
    const environments = P.asRecords(record?.environments);
    const secrets = secretsQuery.data ?? [];

    return (
        <Stack>
            <P.SummaryStrip
                items={[
                    [
                        "Status",
                        <StatusTag
                            status={str(record?.status, ctx.node.header?.status ?? "active")}
                        />,
                    ],
                    ["Environments", environments.length],
                    ["Context Secrets", secrets.length],
                    typeof record?.expiresAt === "string" && [
                        "Expires",
                        P.formatLocalTime(record.expiresAt).short,
                    ],
                ]}
            />
            <div className="explorer-action-row">
                <ActionBtn
                    disabled={ctx.disabled}
                    label={`Inspect as ctx:${ctxId.slice(0, 12)}`}
                    onClick={() => ctx.navigateRoute?.({ page: "explorer", space: `ctx:${ctxId}` })}
                    variant="exec-sm"
                />
                {ctxRpc.btn(
                    "renew",
                    "Renew",
                    "renew",
                    {},
                    { notice: "Context renewed.", refresh: true },
                )}
                {ctxRpc.confirm(
                    "disable",
                    "Disable",
                    "disable",
                    {},
                    { notice: "Context disabled.", refresh: true },
                )}
                <P.CopyButton label="Copy Context ID" value={ctxId} />
            </div>
            <P.ActionBanners error={rpc.error ?? detailQuery.error} notice={rpc.notice} />
            <ExplorerSection title={`Attached Environments (${environments.length})`}>
                <Row>
                    <P.CompactSelect
                        ariaLabel="Attach instance"
                        onChange={setAttachInstance}
                        options={instances.map((i) => i.name)}
                        placeholder="Select instance…"
                        value={attachInstance}
                    />
                    <P.CompactInput
                        ariaLabel="Workspace path"
                        onChange={setAttachWorkspace}
                        placeholder="Workspace path (optional)"
                        value={attachWorkspace}
                    />
                    {ctxRpc.btn(
                        "attach",
                        "Attach",
                        "attach",
                        {
                            instance: attachInstance.trim(),
                            ...P.trimOpt("workspace", attachWorkspace),
                        },
                        {
                            disabled: !attachInstance.trim(),
                            notice: `Attached ${attachInstance.trim()}.`,
                            onDone: () => setAttachWorkspace(""),
                        },
                    )}
                </Row>
                <DataTable
                    cells={(env, idx) => {
                        const handle = P.nonEmptyStr(env.handle);
                        return [
                            ["mono", str(env.instance, String(idx))],
                            ["mono muted", str(env.workspace)],
                            ["mono muted", handle ?? "entry"],
                            handle ? (
                                ctxRpc.confirm(
                                    `mask:${handle}`,
                                    "Mask",
                                    "mask",
                                    { handle },
                                    { notice: `Masked remote handle ${handle}.` },
                                )
                            ) : (
                                <Muted />
                            ),
                        ];
                    }}
                    columns="Instance|Workspace|Handle|Action"
                    empty="No environments attached yet."
                    items={environments}
                    keyOf={(env, idx) => `${str(env.instance, String(idx))}:${idx}`}
                />
            </ExplorerSection>
            <ExplorerSection title={`Context Secrets (${secrets.length})`}>
                <P.ContextSecretsEditor
                    ctxId={ctxId}
                    emptyMessage="No ephemeral secrets in this context."
                    onReload={() => secretsQuery.reload()}
                    path="/control/secret"
                    rpc={rpc}
                    secrets={secrets}
                    submitLabel="+ Set Secret"
                />
            </ExplorerSection>
        </Stack>
    );
}

const EMPTY_WS_FORM = { entryInstance: "", targetInstance: "", targetWorkspace: "", workspace: "" };

export function WorkspaceEnvsView({ ctx }: { ctx: ExplorerNodeContext }) {
    const { instances } = useDomainSnapshot(useWebDomains().instances);
    const rpc = P.useRpcActions(ctx);
    const form = P.useFormState(EMPTY_WS_FORM);
    const query = P.useListQuery(ctx, "/instances/workspace-envs", "list");
    const wsRpc = rpc.on("/instances/workspace-envs", { reload: query.reload });
    const items = query.data ?? [];
    const validateRow = (rowKey: string, instance: string, workspace: string) =>
        void rpc.run(
            `val:${rowKey}`,
            async () => {
                const res = P.asRecord(
                    await ctx.invoke("/instances/workspace-envs", "validate", {
                        instance,
                        workspace,
                    }),
                );
                if (res?.ok !== false) return;
                const issues = Array.isArray(res.issues)
                    ? res.issues
                          .map((iss) =>
                              typeof iss === "string"
                                  ? iss
                                  : Input.isRecord(iss)
                                    ? str(
                                          iss.message ?? iss.reason ?? iss.code,
                                          JSON.stringify(iss),
                                      )
                                    : String(iss),
                          )
                          .filter(Boolean)
                    : [];
                throw new Error(
                    issues.length > 0
                        ? `Validation failed: ${issues.join("; ")}`
                        : "Workspace env binding validation failed.",
                );
            },
            "Workspace env binding is valid.",
        );
    const fv = form.values;

    return (
        <Stack>
            <OverviewBar
                actions={
                    <RefreshBtn disabled={query.loading} onClick={() => void query.reload()} />
                }
                items={[["Workspace Envs", items.length]]}
            />
            <P.ActionBanners error={rpc.error ?? query.error} notice={rpc.notice} />
            <ExplorerSection title="Add / Update Workspace Environment Binding">
                <Row>
                    <P.InlineFields
                        fields={[
                            [
                                "entryInstance",
                                "Entry instance",
                                { list: "explorer-wsenv-instances" },
                            ],
                            [
                                "workspace",
                                "Entry workspace",
                                { placeholder: "Entry workspace path" },
                            ],
                            [
                                "targetInstance",
                                "Target instance",
                                { list: "explorer-wsenv-instances" },
                            ],
                            [
                                "targetWorkspace",
                                "Target workspace",
                                { placeholder: "Target workspace path" },
                            ],
                        ]}
                        onChange={form.setField}
                        values={fv}
                    />
                    <P.Datalist
                        id="explorer-wsenv-instances"
                        items={instances.map((i) => i.name)}
                    />
                    {wsRpc.btn(
                        "set",
                        "Save Binding",
                        "set",
                        {
                            environments: [
                                {
                                    instance: fv.targetInstance.trim(),
                                    workspace: fv.targetWorkspace.trim(),
                                },
                            ],
                            instance: fv.entryInstance.trim(),
                            workspace: fv.workspace.trim(),
                        },
                        {
                            disabled: Object.values(fv).some((v) => !v.trim()),
                            notice: `Saved workspace env binding for ${fv.entryInstance.trim()}.`,
                            onDone: () =>
                                form.setValues((f) => ({
                                    ...f,
                                    targetWorkspace: "",
                                    workspace: "",
                                })),
                            variant: "exec-sm",
                        },
                    )}
                </Row>
            </ExplorerSection>
            <DataTable
                cells={(item, idx) => {
                    const inst = str(item.instance);
                    const ws = str(item.workspace);
                    const rowKey = `${inst}:${ws}:${idx}`;
                    const targets = P.asRecords(item.environments)
                        .map((e) =>
                            typeof e.workspace === "string"
                                ? `${str(e.instance)}:${e.workspace}`
                                : str(e.instance),
                        )
                        .join(", ");
                    return [
                        ["mono", inst],
                        ["mono muted", ws],
                        ["mono muted", targets || "—"],
                        <Row>
                            <ActionBtn
                                disabled={rpc.busy}
                                label="Validate"
                                onClick={() => validateRow(rowKey, inst, ws)}
                            />
                            {wsRpc.confirm(
                                `del:${rowKey}`,
                                "Delete",
                                "delete",
                                { instance: inst, workspace: ws },
                                { notice: `Deleted workspace env for ${inst}.` },
                            )}
                        </Row>,
                    ];
                }}
                columns="Entry Instance|Workspace|Target Environments|Actions"
                empty="No workspace environment bindings configured."
                items={items}
                keyOf={(item, idx) => `${str(item.instance)}:${str(item.workspace)}:${idx}`}
            />
        </Stack>
    );
}

export function InstanceApprovalsView({
    ctx,
    instance,
}: {
    ctx: ExplorerNodeContext;
    instance: string;
}) {
    const rpc = P.useRpcActions(ctx);
    const expandedInputs = P.useToggleSet();
    const path = `/instances/${instance}/approvals`;
    const query = P.useListQuery(ctx, path, "list");
    const items = query.data ?? [];

    useEffect(() => {
        expandedInputs.clear();
    }, [expandedInputs.clear, instance]);

    return (
        <Stack>
            <OverviewBar
                actions={
                    <RefreshBtn disabled={query.loading} onClick={() => void query.reload()} />
                }
                items={[
                    ["Instance", instance, { mono: true }],
                    ["Approvals", items.length],
                ]}
            />
            <P.ActionBanners error={rpc.error ?? query.error} notice={rpc.notice} />
            <DataTable
                cells={(item, idx) => {
                    const id = str(item.approvalId ?? item.id, String(idx));
                    const rowId = `${instance}:${id}`;
                    const st = str(item.status, "pending");
                    const inputSummary = P.nonEmptyStr(item.inputSummary, item.summary);
                    const originalInput =
                        typeof item.originalInput === "string" && item.originalInput.length > 0
                            ? item.originalInput
                            : undefined;
                    const reason = P.nonEmptyStr(item.reason);
                    const risk = P.nonEmptyStr(item.riskLevel);
                    const source = P.nonEmptyStr(item.source);
                    const exp = P.maybeLocalTime(
                        typeof item.expiresAt === "string" ? item.expiresAt : item.expiresAtMs,
                    );
                    const decide = (decision: "approve" | "deny") =>
                        void rpc.exec(
                            `${decision}:${rowId}`,
                            path,
                            "decide",
                            { approvalId: id, decision },
                            {
                                notice:
                                    decision === "approve"
                                        ? "Approved request."
                                        : "Denied request.",
                                reload: query.reload,
                            },
                        );
                    return [
                        <CellStack
                            mono
                            primary={id}
                            secondary={source ? `source: ${source}` : undefined}
                            secondaryMono
                        />,
                        <div className="explorer-cell-stack">
                            <span className="explorer-mono">
                                <strong>{str(item.toolName ?? item.command, "Tool call")}</strong>
                                {risk && (
                                    <>
                                        {" "}
                                        <StatusTag
                                            label={`risk: ${risk}`}
                                            status={
                                                risk === "high" || risk === "critical"
                                                    ? "error"
                                                    : risk === "medium"
                                                      ? "pending"
                                                      : "neutral"
                                            }
                                        />
                                    </>
                                )}
                            </span>
                            {inputSummary && (
                                <code className="explorer-mono explorer-muted">{inputSummary}</code>
                            )}
                            {originalInput !== undefined && (
                                <div>
                                    <ActionBtn
                                        label={
                                            expandedInputs.has(rowId)
                                                ? "Hide full input"
                                                : "Show full input"
                                        }
                                        onClick={() => expandedInputs.toggle(rowId)}
                                        variant="link"
                                    />
                                    {expandedInputs.has(rowId) && (
                                        <pre
                                            aria-label="Original approval input"
                                            className="explorer-stream-json"
                                            tabIndex={0}
                                        >
                                            {originalInput}
                                        </pre>
                                    )}
                                </div>
                            )}
                            {reason && <Muted>Reason: {reason}</Muted>}
                        </div>,
                        <CellStack
                            primary={<StatusTag status={st} />}
                            secondary={
                                exp ? <span title={exp.full}>exp {exp.short}</span> : undefined
                            }
                        />,
                        <P.ApprovalActions
                            action={rpc.action}
                            approveKey={`approve:${rowId}`}
                            busy={rpc.busy}
                            confirmApprove
                            denyKey={`deny:${rowId}`}
                            onApprove={() => decide("approve")}
                            onDeny={() => decide("deny")}
                            pending={st === "pending"}
                        />,
                    ];
                }}
                columns="Approval|Tool / Summary|Status|Actions"
                empty={`No approval requests for ${instance}.`}
                items={items}
                keyOf={(item, idx) => `${instance}:${str(item.approvalId ?? item.id, String(idx))}`}
            />
        </Stack>
    );
}

export function InstanceTasksView({
    ctx,
    instance,
}: {
    ctx: ExplorerNodeContext;
    instance: string;
}) {
    const path = `/instances/${instance}/tasks`;
    const [waitCtxId, setWaitCtxId] = useState("");
    const [waits, setWaits] = useState<readonly Record<string, JsonValue>[]>([]);
    const rpc = P.useRpcActions(ctx);
    const goalsQuery = P.useListQuery(ctx, path, "getGoals", { key: "goals" });
    const goals = goalsQuery.data ?? [];
    const loadWaits = (ctxId: string) =>
        rpc.run("waits", async () =>
            setWaits(P.extractRecords(await ctx.invoke(path, "getWaits", { ctxId }), "waits")),
        );

    return (
        <Stack>
            <OverviewBar
                actions={
                    <RefreshBtn
                        disabled={goalsQuery.loading}
                        onClick={() => void goalsQuery.reload()}
                    />
                }
                items={[
                    ["Instance", instance, { mono: true }],
                    ["Active Goals", goals.length],
                ]}
            />
            <P.ActionBanners error={rpc.error ?? goalsQuery.error} />
            <ExplorerSection title={`Goals (${goals.length})`}>
                <DataTable
                    cells={(g, idx) => {
                        const ws = P.nonEmptyStr(g.workspace);
                        const ctxIdVal = P.nonEmptyStr(g.ctxId, g.createdByCtxId);
                        return [
                            ["mono", str(g.goalId ?? g.id, String(idx))],
                            <CellStack
                                primary={str(g.objective ?? g.goal ?? g.title ?? g.description)}
                                secondary={P.nonEmptyStr(g.note)}
                            />,
                            <CellStack
                                primary={<StatusTag status={str(g.status, "active")} />}
                                secondary={ws}
                                secondaryMono
                            />,
                            ctxIdVal ? (
                                <ActionBtn
                                    label="Inspect Waits"
                                    onClick={() => (
                                        setWaitCtxId(ctxIdVal),
                                        void loadWaits(ctxIdVal)
                                    )}
                                />
                            ) : (
                                <Muted />
                            ),
                        ];
                    }}
                    columns="Goal|Objective|Status / Workspace|Action"
                    empty={`No active goals on ${instance}.`}
                    items={goals}
                    keyOf={(g, idx) => `${str(g.goalId ?? g.id, String(idx))}:${idx}`}
                />
            </ExplorerSection>
            <ExplorerSection title="Waits">
                <Row>
                    <P.CompactInput
                        ariaLabel="Context ID for waits"
                        onChange={setWaitCtxId}
                        placeholder="Context ID"
                        value={waitCtxId}
                    />
                    <ActionBtn
                        disabled={!waitCtxId.trim() || rpc.busyKey !== undefined}
                        label="Load Waits"
                        onClick={() => void loadWaits(waitCtxId.trim())}
                    />
                </Row>
                <DataTable
                    cells={(w) => [
                        ["mono", str(w.waitId ?? w.id)],
                        ["mono muted", str(w.ctxId)],
                        <StatusTag status={str(w.status, "waiting")} />,
                    ]}
                    columns="Wait ID|Context|Status"
                    empty="No waits loaded."
                    items={waits}
                    keyOf={(w, idx) => str(w.waitId ?? w.id, String(idx))}
                />
            </ExplorerSection>
        </Stack>
    );
}

export function InstanceTerminalsView({
    ctx,
    instance,
}: {
    ctx: ExplorerNodeContext;
    instance: string;
}) {
    const rpc = P.useRpcActions(ctx);
    const path = `/instances/${instance}/terminals`;
    const query = P.useListQuery(ctx, path, "list");
    const terminals = query.data ?? [];

    return (
        <Stack>
            <OverviewBar
                actions={
                    <Row>
                        <a
                            className="explorer-btn primary"
                            href={webRouteHref({ instance, page: "terminal", tab: "instances" })}
                        >
                            Open Terminal →
                        </a>
                        <RefreshBtn disabled={query.loading} onClick={() => void query.reload()} />
                    </Row>
                }
                items={[
                    ["Instance", instance, { mono: true }],
                    ["Terminals", terminals.length],
                ]}
            />
            <P.ActionBanners error={rpc.error ?? query.error} notice={rpc.notice} />
            <DataTable
                cells={(term, idx) => {
                    const id = str(term.terminalId ?? term.id, String(idx));
                    const generation = P.optNum(term.generation) ?? 0;
                    const version = P.optNum(term.version) ?? 0;
                    return [
                        ["mono", id],
                        <StatusTag status={str(term.state, "running")} />,
                        ["mono muted", `gen ${generation} · v${version}`],
                        rpc.confirm(
                            `kill:${id}`,
                            "Kill",
                            path,
                            "kill",
                            { generation, terminalId: id, version },
                            { notice: `Killed terminal ${id}.`, reload: query.reload },
                        ),
                    ];
                }}
                columns="Terminal ID|State|Generation / Version|Action"
                empty={`No active terminal sessions on ${instance}.`}
                items={terminals}
                keyOf={(term, idx) => str(term.terminalId ?? term.id, String(idx))}
            />
        </Stack>
    );
}
