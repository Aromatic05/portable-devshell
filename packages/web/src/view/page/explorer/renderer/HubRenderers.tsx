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
import {
    ActionBanners,
    ActionBtn,
    asRecord,
    asRecords,
    asStrings,
    CellStack,
    CompactInput,
    ContextSecretsEditor,
    CopyButton,
    DataTable,
    ExplorerSection,
    extractRecords,
    formatLocalTime,
    InlineConfirmButton,
    nonEmptyStr,
    StatusTag,
    str,
    SummaryStrip,
    TableShell,
    useAsyncAction,
    useRpcQuery,
} from "../shell/Primitives.js";
import type { ExplorerNodeContext } from "./Registry.js";

function parsePipeline(raw: JsonValue | undefined): ToolCallPipelineDescription | undefined {
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const hooks = (value: JsonValue | undefined): ToolCallPipelineHookDescriptor[] =>
        asRecords(value).map((item) => ({
            hook: str(item.hook, ""),
            id: str(item.id, ""),
            ...(typeof item.owner === "string" ? { owner: item.owner } : {}),
        }));
    return {
        executors: asStrings(rec.executors),
        inboundReview: hooks(rec.inboundReview),
        inboundRewrite: hooks(rec.inboundRewrite),
        outboundReview: hooks(rec.outboundReview),
        outboundRewrite: hooks(rec.outboundRewrite),
    };
}

function parseTraces(raw: JsonValue | undefined): ToolCallExecutionTrace[] {
    return extractRecords(raw, "traces") as unknown as ToolCallExecutionTrace[];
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
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const [selectedInstance, setSelectedInstance] = useState(fixedInstance ?? "");
    const [toolFilter, setToolFilter] = useState("");
    const [debouncedToolFilter, setDebouncedToolFilter] = useState("");
    const [statusFilter, setStatusFilter] = useState<"all" | "completed" | "failed" | "rejected">(
        "all",
    );
    const [expandedCallId, setExpandedCallId] = useState<string | undefined>(undefined);
    const [expandedTrace, setExpandedTrace] = useState<ToolCallExecutionTrace | undefined>(
        undefined,
    );
    const traceReqRef = useRef(0);
    const expandedCallIdRef = useRef<string | undefined>(undefined);
    expandedCallIdRef.current = expandedCallId;
    const effectiveInstance = fixedInstance ?? (selectedInstance.trim() || undefined);

    useEffect(() => {
        const timer = window.setTimeout(() => setDebouncedToolFilter(toolFilter.trim()), 250);
        return () => window.clearTimeout(timer);
    }, [toolFilter]);

    const pipelineQuery = useRpcQuery(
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

    const tracesQuery = useRpcQuery(async () => {
        const payload: Record<string, JsonValue> = { limit: 50 };
        if (debouncedToolFilter) payload.toolName = debouncedToolFilter;
        if (!fixedInstance && effectiveInstance) payload.instance = effectiveInstance;
        const res = fixedInstance
            ? await ctx.invoke(`/instances/${fixedInstance}/toolcalls`, "recentTraces", payload)
            : await ctx.invoke("/control/toolcalls", "recent", payload);
        return parseTraces(res);
    }, [ctx.activeSpace.id, debouncedToolFilter, effectiveInstance, fixedInstance]);

    const failureQuery = useRpcQuery(
        async () =>
            fixedInstance
                ? asRecord(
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
    const stages: readonly {
        readonly items: readonly ToolCallPipelineHookDescriptor[];
        readonly key: string;
        readonly label: string;
    }[] = pipeline
        ? [
              { items: pipeline.inboundReview, key: "in-review", label: "1. Inbound Review" },
              { items: pipeline.inboundRewrite, key: "in-rewrite", label: "2. Inbound Rewrite" },
              {
                  items: pipeline.executors.map((name) => ({ hook: name, id: name })),
                  key: "executors",
                  label: "3. Executors",
              },
              { items: pipeline.outboundRewrite, key: "out-rewrite", label: "4. Outbound Rewrite" },
              { items: pipeline.outboundReview, key: "out-review", label: "5. Outbound Review" },
          ]
        : [];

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
                const detail = asRecord(
                    await ctx.invoke("/control/toolcalls", "getTrace", { callId: trace.callId }),
                );
                if (reqId !== traceReqRef.current || expandedCallIdRef.current !== trace.callId) {
                    return;
                }
                if (detail && Input.isRecord(detail.trace)) {
                    setExpandedTrace(detail.trace as unknown as ToolCallExecutionTrace);
                }
            } catch {
                // Keep summary trace if getTrace is unavailable.
            }
        }
    };

    const totalHooks = pipeline
        ? pipeline.inboundReview.length +
          pipeline.inboundRewrite.length +
          pipeline.outboundRewrite.length +
          pipeline.outboundReview.length
        : 0;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Pipeline Hooks", value: totalHooks },
                        { label: "Executors", value: pipeline?.executors.length ?? 0 },
                        { label: "Recent Traces", value: traces.length },
                        ...(failureQuery.data
                            ? [
                                  {
                                      label: "Failures",
                                      value: `${str(failureQuery.data.failed, "0")} / ${str(failureQuery.data.total, "0")}`,
                                  },
                              ]
                            : []),
                    ]}
                />
                <div className="explorer-inline-form">
                    {!fixedInstance ? (
                        <select
                            aria-label="Filter pipeline by instance"
                            className="explorer-compact-input"
                            onChange={(e) => setSelectedInstance(e.target.value)}
                            value={selectedInstance}
                        >
                            <option value="">All instances</option>
                            {instances.map((inst) => (
                                <option key={inst.name} value={inst.name}>
                                    {inst.name}
                                </option>
                            ))}
                        </select>
                    ) : null}
                    <CompactInput
                        ariaLabel="Filter traces by tool name"
                        onChange={setToolFilter}
                        placeholder="Filter tool name…"
                        type="search"
                        value={toolFilter}
                    />
                    <ActionBtn
                        disabled={pipelineQuery.loading || tracesQuery.loading}
                        label="Refresh"
                        onClick={() => {
                            void pipelineQuery.reload();
                            void tracesQuery.reload();
                            if (fixedInstance) void failureQuery.reload();
                        }}
                    />
                </div>
            </div>

            <ActionBanners error={pipelineQuery.error ?? tracesQuery.error} />

            <ExplorerSection
                title={`Pipeline Execution Order${effectiveInstance ? ` · ${effectiveInstance}` : ""}`}
            >
                <DataTable
                    columns={["Stage", "Hooks / Executors"]}
                    empty="Loading pipeline topology…"
                    items={stages}
                    keyOf={(stage) => stage.key}
                    renderRow={(stage) => (
                        <>
                            <td className="explorer-mono">{stage.label}</td>
                            <td>
                                {stage.items.length === 0 ? (
                                    <span className="explorer-muted">None</span>
                                ) : (
                                    <div className="explorer-cap-pills">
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
                                                <span
                                                    className="explorer-tag neutral explorer-mono"
                                                    key={`${stage.key}:${item.id}:${idx}`}
                                                    title={`id=${item.id}`}
                                                >
                                                    {item.hook}
                                                </span>
                                            ),
                                        )}
                                    </div>
                                )}
                            </td>
                        </>
                    )}
                />
            </ExplorerSection>

            <ExplorerSection
                actions={
                    <div
                        aria-label="Filter traces by status"
                        className="explorer-chips"
                        role="group"
                    >
                        {(["all", "rejected", "failed", "completed"] as const).map((st) => (
                            <button
                                className={`explorer-toggle-chip${statusFilter === st ? " active" : ""}`}
                                key={st}
                                onClick={() => setStatusFilter(st)}
                                type="button"
                            >
                                {st}
                            </button>
                        ))}
                    </div>
                }
                title={`Recent Call Traces (${filteredTraces.length})`}
            >
                <TableShell
                    columns={["Call / Tool", "Instance", "Steps", "Status", "Started"]}
                    empty={
                        traces.length === 0
                            ? "No recent tool call traces recorded yet."
                            : `No ${statusFilter} traces match the current filter.`
                    }
                    isEmpty={filteredTraces.length === 0}
                >
                    {filteredTraces.map((trace) => {
                        const isOpen = expandedCallId === trace.callId;
                        const activeTrace =
                            isOpen && expandedTrace?.callId === trace.callId
                                ? expandedTrace
                                : trace;
                        const started = formatLocalTime(trace.startedAtMs, true);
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
                                        <div className="explorer-cell-stack">
                                            <ActionBtn
                                                className="explorer-mono"
                                                onClick={() => void toggleTrace(trace)}
                                                variant="link"
                                            >
                                                {isOpen ? "▾ " : "▸ "}
                                                {trace.toolName}
                                            </ActionBtn>
                                            <span className="explorer-muted explorer-mono">
                                                {trace.callId}
                                            </span>
                                        </div>
                                    </td>
                                    <td className="explorer-mono">{trace.instance}</td>
                                    <td className="explorer-muted">
                                        {Array.isArray(trace.steps) ? trace.steps.length : 0}
                                    </td>
                                    <td>
                                        <StatusTag status={trace.status} />
                                    </td>
                                    <td
                                        className="explorer-mono explorer-muted"
                                        title={started.full}
                                    >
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
                                {isOpen ? (
                                    <tr className="explorer-trace-detail-row">
                                        <td colSpan={5}>
                                            <div className="explorer-card-panel">
                                                <div className="explorer-section-bar">
                                                    <span className="explorer-mono explorer-muted">
                                                        Trace for {trace.toolName} ({trace.callId})
                                                    </span>
                                                    <a
                                                        className="explorer-link-btn"
                                                        href={auditHref}
                                                    >
                                                        Open in Audit →
                                                    </a>
                                                </div>
                                                <DataTable
                                                    columns={[
                                                        "Stage",
                                                        "Hook / Owner",
                                                        "Outcome",
                                                        "Duration",
                                                    ]}
                                                    empty={
                                                        <span className="explorer-muted">
                                                            No hook steps recorded.
                                                        </span>
                                                    }
                                                    items={activeTrace.steps}
                                                    keyOf={(step, idx) =>
                                                        `${step.stage}:${step.id}:${idx}`
                                                    }
                                                    renderRow={(step) => (
                                                        <>
                                                            <td className="explorer-mono">
                                                                {step.stage}
                                                            </td>
                                                            <td className="explorer-mono">
                                                                <span>{step.hook}</span>
                                                                {step.owner ? (
                                                                    <>
                                                                        {" "}
                                                                        <ActionBtn
                                                                            className="explorer-mono"
                                                                            label={`(${step.owner})`}
                                                                            onClick={() =>
                                                                                ctx.navigate(
                                                                                    `/extensions/${step.owner}`,
                                                                                )
                                                                            }
                                                                            variant="link"
                                                                        />{" "}
                                                                        <ActionBtn
                                                                            label="Config"
                                                                            onClick={() =>
                                                                                ctx.navigate(
                                                                                    `/config/extensions/${step.owner}`,
                                                                                )
                                                                            }
                                                                            title={`Open /config/extensions/${step.owner}`}
                                                                            variant="link"
                                                                        />
                                                                    </>
                                                                ) : null}
                                                            </td>
                                                            <td className="explorer-muted">
                                                                {"decision" in step ? (
                                                                    <>
                                                                        <StatusTag
                                                                            label={step.decision}
                                                                            status={
                                                                                step.decision ===
                                                                                "reject"
                                                                                    ? "denied"
                                                                                    : "active"
                                                                            }
                                                                        />
                                                                        {step.reason
                                                                            ? ` — ${step.reason}`
                                                                            : ""}
                                                                    </>
                                                                ) : (
                                                                    <span>
                                                                        {step.kindBefore} →{" "}
                                                                        {step.kindAfter}
                                                                        {step.changedPaths.length >
                                                                        0
                                                                            ? ` · changed: ${step.changedPaths.join(", ")}`
                                                                            : step.changed
                                                                              ? " · modified"
                                                                              : " · unchanged"}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            <td className="explorer-mono explorer-muted">
                                                                {step.durationMs}ms
                                                            </td>
                                                        </>
                                                    )}
                                                />
                                            </div>
                                        </td>
                                    </tr>
                                ) : null}
                            </Fragment>
                        );
                    })}
                </TableShell>
            </ExplorerSection>
        </div>
    );
}

interface SkillCatalogItem {
    readonly description: string;
    readonly extensionId?: string;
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
        readonly hash: string;
        readonly inSync: boolean;
        readonly localHash: string | null;
        readonly name: string;
        readonly projectedAt: string;
        readonly source: string;
    }[];
    readonly tags: readonly string[];
}

function projectionBadge(hasLocal: boolean, inSync: boolean): { label: string; status: string } {
    if (!hasLocal) return { label: "not pushed", status: "neutral" };
    return inSync
        ? { label: "in sync", status: "active" }
        : { label: "out of sync", status: "warn" };
}

export function SkillHubView({ ctx }: { ctx: ExplorerNodeContext }) {
    const action = useAsyncAction();
    const [search, setSearch] = useState("");
    const [previewSkill, setPreviewSkill] = useState<
        | { readonly files: readonly string[]; readonly name: string; readonly path: string }
        | undefined
    >(undefined);
    const [previewContent, setPreviewContent] = useState<string | undefined>(undefined);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewError, setPreviewError] = useState<string | undefined>(undefined);
    const [selectedProjection, setSelectedProjection] = useState<
        | {
              readonly catalogHash: string;
              readonly enabled: boolean;
              readonly inSync: boolean;
              readonly instance: string;
              readonly localHash: string | null;
              readonly projectedAt?: string;
              readonly skillName: string;
          }
        | undefined
    >(undefined);
    const openFileReqRef = useRef(0);

    const catalogQuery = useRpcQuery(
        async () =>
            extractRecords(
                await ctx.invoke("/control/skills", "catalog", {}),
                "skills",
            ) as unknown as SkillCatalogItem[],
        [ctx.activeSpace.id],
    );
    const projectionsQuery = useRpcQuery(
        async () =>
            extractRecords(
                await ctx.invoke("/control/skills", "projections", {}),
                "instances",
            ) as unknown as SkillProjectionInstance[],
        [ctx.activeSpace.id],
    );

    const skills = catalogQuery.data ?? [];
    const projInstances = projectionsQuery.data ?? [];
    const filteredSkills = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return skills;
        return skills.filter(
            (s) =>
                s.name.toLowerCase().includes(q) ||
                s.source.toLowerCase().includes(q) ||
                s.description.toLowerCase().includes(q),
        );
    }, [search, skills]);

    const openFile = async (name: string, path: string, files: readonly string[]) => {
        const reqId = ++openFileReqRef.current;
        setPreviewSkill({ files, name, path });
        setPreviewLoading(true);
        setPreviewError(undefined);
        try {
            const res = asRecord(await ctx.invoke("/control/skills", "read", { name, path }));
            if (reqId !== openFileReqRef.current) return;
            setPreviewContent(typeof res?.content === "string" ? res.content : "");
        } catch (err) {
            if (reqId !== openFileReqRef.current) return;
            setPreviewError(Errors.message(err));
            setPreviewContent(undefined);
        } finally {
            if (reqId === openFileReqRef.current) setPreviewLoading(false);
        }
    };

    const pushSkills = (
        key: string,
        payload: Record<string, JsonValue>,
        notice: string,
        onSuccess?: () => void,
    ) =>
        action.run(
            key,
            async () => {
                const res = asRecord(await ctx.invoke("/control/skills", "push", payload));
                await projectionsQuery.reload();
                if (res && typeof res.failedCount === "number" && res.failedCount > 0) {
                    const failedItems = asRecords(res.results)
                        .filter((r) => r.ok === false || typeof r.error === "string")
                        .map((r) => {
                            const target = [r.instance, r.name]
                                .filter((x): x is string => typeof x === "string")
                                .join("/");
                            const reason = str(r.error ?? r.message, "push failed");
                            return target ? `${target}: ${reason}` : reason;
                        });
                    const detail =
                        failedItems.length > 0 ? ` (${failedItems.slice(0, 3).join("; ")})` : "";
                    const succeeded =
                        typeof res.count === "number" ? `${res.count} succeeded, ` : "";
                    throw new Error(
                        `Skill push completed with errors: ${succeeded}${res.failedCount} failed${detail}.`,
                    );
                }
                onSuccess?.();
            },
            notice,
        );

    const enabledInstances = projInstances.filter((i) => i.enabled).map((i) => i.instance);
    const busy = action.busyKey !== undefined || ctx.disabled;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Catalog Skills", value: skills.length },
                        { label: "Target Instances", value: projInstances.length },
                    ]}
                />
                <div className="explorer-inline-form">
                    <CompactInput
                        ariaLabel="Filter skills"
                        onChange={setSearch}
                        placeholder="Filter skills…"
                        type="search"
                        value={search}
                    />
                    {enabledInstances.length > 0 && skills.length > 0 ? (
                        <InlineConfirmButton
                            armedContent={
                                <span className="explorer-muted">
                                    Targets: {enabledInstances.join(", ")}
                                </span>
                            }
                            busyLabel="Syncing…"
                            className="explorer-exec-btn sm"
                            confirmLabel={`Confirm Sync (${enabledInstances.length})`}
                            disabled={busy}
                            isBusy={action.busyKey === "sync-all"}
                            label="Sync All"
                            onConfirm={() =>
                                void pushSkills(
                                    "sync-all",
                                    { all: true, instances: enabledInstances },
                                    `Synced all skills to ${enabledInstances.length} instance(s).`,
                                )
                            }
                        />
                    ) : null}
                    <ActionBtn
                        disabled={catalogQuery.loading || projectionsQuery.loading}
                        label="Refresh"
                        onClick={() => {
                            void catalogQuery.reload();
                            void projectionsQuery.reload();
                        }}
                    />
                </div>
            </div>

            <ActionBanners
                error={action.error ?? catalogQuery.error ?? projectionsQuery.error}
                notice={action.notice}
            />

            <ExplorerSection title={`Skill Catalog (${filteredSkills.length})`}>
                <DataTable
                    columns={["Skill", "Source", "Description", "Files", "Action"]}
                    empty="No skills found in catalog."
                    items={filteredSkills}
                    keyOf={(skill) => skill.name}
                    renderRow={(skill) => (
                        <>
                            <td className="explorer-mono">{skill.name}</td>
                            <td>
                                <span className="explorer-tag neutral explorer-mono">
                                    {skill.source}
                                </span>
                            </td>
                            <td className="explorer-muted">{skill.description || "—"}</td>
                            <td className="explorer-muted">{skill.files.length}</td>
                            <td>
                                <ActionBtn
                                    label="Read SKILL.md"
                                    onClick={() =>
                                        void openFile(skill.name, "SKILL.md", skill.files)
                                    }
                                />
                            </td>
                        </>
                    )}
                />
            </ExplorerSection>

            {previewSkill ? (
                <ExplorerSection
                    actions={
                        <div className="explorer-inline-form">
                            {previewSkill.files.length > 1 ? (
                                <select
                                    aria-label="Select skill file"
                                    className="explorer-compact-input"
                                    onChange={(e) =>
                                        void openFile(
                                            previewSkill.name,
                                            e.target.value,
                                            previewSkill.files,
                                        )
                                    }
                                    value={previewSkill.path}
                                >
                                    {previewSkill.files.map((f) => (
                                        <option key={f} value={f}>
                                            {f}
                                        </option>
                                    ))}
                                </select>
                            ) : null}
                            <ActionBtn label="Close" onClick={() => setPreviewSkill(undefined)} />
                        </div>
                    }
                    title={
                        <>
                            {previewSkill.name} · <code>{previewSkill.path}</code>
                        </>
                    }
                >
                    {previewError ? (
                        <div className="explorer-banner deny">{previewError}</div>
                    ) : previewLoading ? (
                        <p className="explorer-muted">Loading file…</p>
                    ) : (
                        <pre className="explorer-invoke-output">{previewContent ?? ""}</pre>
                    )}
                </ExplorerSection>
            ) : null}

            <ExplorerSection title="Multi-Instance Projection Matrix">
                <DataTable
                    columns={["Instance", "Projected Skills", "Action"]}
                    empty="No instances configured for projection."
                    items={projInstances}
                    keyOf={(inst) => inst.instance}
                    renderRow={(inst) => {
                        const byName = new Map(inst.skills.map((s) => [s.name, s]));
                        return (
                            <>
                                <td>
                                    <CellStack
                                        mono
                                        primary={inst.instance}
                                        secondary={`${inst.provider}${inst.enabled ? "" : " · disabled"}`}
                                    />
                                </td>
                                <td>
                                    <div className="explorer-cap-pills">
                                        {skills.map((skill) => {
                                            const proj = byName.get(skill.name);
                                            const badge = projectionBadge(
                                                Boolean(proj),
                                                proj?.inSync === true,
                                            );
                                            return (
                                                <ActionBtn
                                                    key={skill.name}
                                                    onClick={() =>
                                                        setSelectedProjection({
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
                                                    <span className="explorer-mono">
                                                        {skill.name}
                                                    </span>
                                                    <StatusTag
                                                        label={badge.label}
                                                        status={badge.status}
                                                    />
                                                </ActionBtn>
                                            );
                                        })}
                                    </div>
                                </td>
                                <td>
                                    <ActionBtn
                                        busy={action.busyKey === `push-inst:${inst.instance}`}
                                        busyLabel="Pushing…"
                                        disabled={!inst.enabled || skills.length === 0 || busy}
                                        label="Push All"
                                        onClick={() =>
                                            void pushSkills(
                                                `push-inst:${inst.instance}`,
                                                { all: true, instance: inst.instance },
                                                `Synced all skills to ${inst.instance}.`,
                                            )
                                        }
                                    />
                                </td>
                            </>
                        );
                    }}
                />
                {selectedProjection ? (
                    <div
                        aria-label="Skill projection inspector"
                        className="explorer-card-panel"
                        role="region"
                    >
                        <div className="explorer-section-bar">
                            <strong>
                                Projection: <code>{selectedProjection.skillName}</code> →{" "}
                                <code>{selectedProjection.instance}</code>
                            </strong>
                            <ActionBtn
                                label="Close"
                                onClick={() => setSelectedProjection(undefined)}
                            />
                        </div>
                        <div className="explorer-kv-grid">
                            {(
                                [
                                    [
                                        "Status",
                                        <StatusTag
                                            key="st"
                                            {...projectionBadge(
                                                selectedProjection.localHash !== null,
                                                selectedProjection.inSync,
                                            )}
                                        />,
                                    ],
                                    [
                                        "Catalog hash",
                                        <code className="explorer-mono" key="ch">
                                            {selectedProjection.catalogHash}
                                        </code>,
                                    ],
                                    [
                                        "Local hash",
                                        <code className="explorer-mono" key="lh">
                                            {selectedProjection.localHash ?? "not pushed"}
                                        </code>,
                                    ],
                                    [
                                        "Projected at",
                                        <span className="explorer-mono" key="pa">
                                            {selectedProjection.projectedAt
                                                ? formatLocalTime(selectedProjection.projectedAt)
                                                      .short
                                                : "—"}
                                        </span>,
                                    ],
                                ] as const
                            ).map(([label, val]) => (
                                <div className="explorer-kv-item" key={label}>
                                    <span className="explorer-muted">{label}</span>
                                    {val}
                                </div>
                            ))}
                        </div>
                        <div className="explorer-action-row">
                            <InlineConfirmButton
                                busyLabel="Pushing…"
                                className="explorer-exec-btn sm"
                                confirmLabel="Confirm Push"
                                disabled={!selectedProjection.enabled || busy}
                                isBusy={
                                    action.busyKey ===
                                    `push:${selectedProjection.instance}:${selectedProjection.skillName}`
                                }
                                label="Push / Overwrite"
                                onConfirm={() =>
                                    void pushSkills(
                                        `push:${selectedProjection.instance}:${selectedProjection.skillName}`,
                                        {
                                            instance: selectedProjection.instance,
                                            name: selectedProjection.skillName,
                                        },
                                        `Pushed "${selectedProjection.skillName}" to ${selectedProjection.instance}.`,
                                        () => setSelectedProjection(undefined),
                                    )
                                }
                            />
                        </div>
                    </div>
                ) : null}
            </ExplorerSection>
        </div>
    );
}

export function ContextDetailView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const ctxId = ctx.node.name;
    const action = useAsyncAction();
    const [attachInstance, setAttachInstance] = useState("");
    const [attachWorkspace, setAttachWorkspace] = useState("");

    const detailQuery = useRpcQuery(
        async () => asRecord(await ctx.invoke(`/contexts/${ctxId}`, "get", {})),
        [ctxId, ctx.activeSpace.id],
    );
    const secretsQuery = useRpcQuery(async () => {
        try {
            return extractRecords(
                await ctx.invoke("/control/secret", "list", { ctxId }),
                "secrets",
            );
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctxId, ctx.activeSpace.id]);

    const record = detailQuery.data ?? asRecord(ctx.stateSnapshot);
    const status = str(record?.status, ctx.node.header?.status ?? "active");
    const environments = asRecords(record?.environments);
    const secrets = secretsQuery.data ?? [];
    const busy = action.busyKey !== undefined || ctx.disabled;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Status", value: <StatusTag status={status} /> },
                    { label: "Environments", value: environments.length },
                    { label: "Context Secrets", value: secrets.length },
                    ...(typeof record?.expiresAt === "string"
                        ? [{ label: "Expires", value: formatLocalTime(record.expiresAt).short }]
                        : []),
                ]}
            />

            <div className="explorer-action-row">
                <ActionBtn
                    className="sm"
                    disabled={ctx.disabled}
                    label={`Inspect as ctx:${ctxId.slice(0, 12)}`}
                    onClick={() => ctx.navigateRoute?.({ page: "explorer", space: `ctx:${ctxId}` })}
                    variant="exec"
                />
                <ActionBtn
                    busy={action.busyKey === "renew"}
                    busyLabel="Renewing…"
                    disabled={busy}
                    label="Renew"
                    onClick={() =>
                        void action.run(
                            "renew",
                            async () => {
                                await ctx.invoke(`/contexts/${ctxId}`, "renew", {});
                                await detailQuery.reload();
                                await ctx.refresh();
                            },
                            "Context renewed.",
                        )
                    }
                />
                <InlineConfirmButton
                    busyLabel="Disabling…"
                    confirmLabel="Confirm Disable"
                    disabled={busy}
                    isBusy={action.busyKey === "disable"}
                    label="Disable"
                    onConfirm={() =>
                        void action.run(
                            "disable",
                            async () => {
                                await ctx.invoke(`/contexts/${ctxId}`, "disable", {});
                                await detailQuery.reload();
                                await ctx.refresh();
                            },
                            "Context disabled.",
                        )
                    }
                />
                <CopyButton label="Copy Context ID" value={ctxId} />
            </div>

            <ActionBanners error={action.error ?? detailQuery.error} notice={action.notice} />

            <ExplorerSection title={`Attached Environments (${environments.length})`}>
                <div className="explorer-inline-form">
                    <select
                        aria-label="Attach instance"
                        className="explorer-compact-input"
                        onChange={(e) => setAttachInstance(e.target.value)}
                        value={attachInstance}
                    >
                        <option value="">Select instance…</option>
                        {instances.map((i) => (
                            <option key={i.name} value={i.name}>
                                {i.name}
                            </option>
                        ))}
                    </select>
                    <CompactInput
                        ariaLabel="Workspace path"
                        onChange={setAttachWorkspace}
                        placeholder="Workspace path (optional)"
                        value={attachWorkspace}
                    />
                    <ActionBtn
                        disabled={!attachInstance.trim() || busy}
                        label="Attach"
                        onClick={() =>
                            void action.run(
                                "attach",
                                async () => {
                                    await ctx.invoke(`/contexts/${ctxId}`, "attach", {
                                        instance: attachInstance.trim(),
                                        ...(attachWorkspace.trim()
                                            ? { workspace: attachWorkspace.trim() }
                                            : {}),
                                    });
                                    setAttachWorkspace("");
                                    await detailQuery.reload();
                                },
                                `Attached ${attachInstance.trim()}.`,
                            )
                        }
                    />
                </div>
                <DataTable
                    columns={["Instance", "Workspace", "Handle", "Action"]}
                    empty="No environments attached yet."
                    items={environments}
                    keyOf={(env, idx) => `${str(env.instance, String(idx))}:${idx}`}
                    renderRow={(env, idx) => {
                        const inst = str(env.instance, String(idx));
                        const handle = nonEmptyStr(env.handle);
                        return (
                            <>
                                <td className="explorer-mono">{inst}</td>
                                <td className="explorer-mono explorer-muted">
                                    {str(env.workspace)}
                                </td>
                                <td className="explorer-mono explorer-muted">
                                    {handle ?? "entry"}
                                </td>
                                <td>
                                    {handle ? (
                                        <InlineConfirmButton
                                            busyLabel="Masking…"
                                            confirmLabel="Confirm Mask"
                                            disabled={busy}
                                            isBusy={action.busyKey === `mask:${handle}`}
                                            label="Mask"
                                            onConfirm={() =>
                                                void action.run(
                                                    `mask:${handle}`,
                                                    async () => {
                                                        await ctx.invoke(
                                                            `/contexts/${ctxId}`,
                                                            "mask",
                                                            { handle },
                                                        );
                                                        await detailQuery.reload();
                                                    },
                                                    `Masked remote handle ${handle}.`,
                                                )
                                            }
                                        />
                                    ) : (
                                        <span className="explorer-muted">—</span>
                                    )}
                                </td>
                            </>
                        );
                    }}
                />
            </ExplorerSection>

            <ExplorerSection title={`Context Secrets (${secrets.length})`}>
                <ContextSecretsEditor
                    action={action}
                    ctxId={ctxId}
                    disabled={ctx.disabled}
                    emptyMessage="No ephemeral secrets in this context."
                    invoke={ctx.invoke}
                    onReload={() => secretsQuery.reload()}
                    path="/control/secret"
                    secrets={secrets}
                    submitLabel="+ Set Secret"
                />
            </ExplorerSection>
        </div>
    );
}

export function WorkspaceEnvsView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const action = useAsyncAction();
    const [entryInstance, setEntryInstance] = useState("");
    const [workspace, setWorkspace] = useState("");
    const [targetInstance, setTargetInstance] = useState("");
    const [targetWorkspace, setTargetWorkspace] = useState("");

    const query = useRpcQuery(
        async () => asRecords(await ctx.invoke("/instances/workspace-envs", "list", {})),
        [ctx.activeSpace.id],
    );
    const items = query.data ?? [];
    const busy = action.busyKey !== undefined || ctx.disabled;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip items={[{ label: "Workspace Envs", value: items.length }]} />
                <ActionBtn
                    disabled={query.loading}
                    label="Refresh"
                    onClick={() => void query.reload()}
                />
            </div>
            <ActionBanners error={action.error ?? query.error} notice={action.notice} />

            <ExplorerSection title="Add / Update Workspace Environment Binding">
                <div className="explorer-inline-form">
                    <CompactInput
                        ariaLabel="Entry instance"
                        list="explorer-wsenv-instances"
                        onChange={setEntryInstance}
                        placeholder="Entry instance"
                        value={entryInstance}
                    />
                    <datalist id="explorer-wsenv-instances">
                        {instances.map((i) => (
                            <option key={i.name} value={i.name} />
                        ))}
                    </datalist>
                    <CompactInput
                        ariaLabel="Entry workspace"
                        onChange={setWorkspace}
                        placeholder="Entry workspace path"
                        value={workspace}
                    />
                    <CompactInput
                        ariaLabel="Target instance"
                        list="explorer-wsenv-instances"
                        onChange={setTargetInstance}
                        placeholder="Target instance"
                        value={targetInstance}
                    />
                    <CompactInput
                        ariaLabel="Target workspace"
                        onChange={setTargetWorkspace}
                        placeholder="Target workspace path"
                        value={targetWorkspace}
                    />
                    <ActionBtn
                        className="sm"
                        disabled={
                            !entryInstance.trim() ||
                            !workspace.trim() ||
                            !targetInstance.trim() ||
                            !targetWorkspace.trim() ||
                            busy
                        }
                        label="Save Binding"
                        onClick={() =>
                            void action.run(
                                "set",
                                async () => {
                                    await ctx.invoke("/instances/workspace-envs", "set", {
                                        environments: [
                                            {
                                                instance: targetInstance.trim(),
                                                workspace: targetWorkspace.trim(),
                                            },
                                        ],
                                        instance: entryInstance.trim(),
                                        workspace: workspace.trim(),
                                    });
                                    setWorkspace("");
                                    setTargetWorkspace("");
                                    await query.reload();
                                },
                                `Saved workspace env binding for ${entryInstance.trim()}.`,
                            )
                        }
                        variant="exec"
                    />
                </div>
            </ExplorerSection>

            <DataTable
                columns={["Entry Instance", "Workspace", "Target Environments", "Actions"]}
                empty="No workspace environment bindings configured."
                items={items}
                keyOf={(item, idx) => `${str(item.instance)}:${str(item.workspace)}:${idx}`}
                renderRow={(item, idx) => {
                    const inst = str(item.instance);
                    const ws = str(item.workspace);
                    const envs = asRecords(item.environments);
                    const rowKey = `${inst}:${ws}:${idx}`;
                    return (
                        <>
                            <td className="explorer-mono">{inst}</td>
                            <td className="explorer-mono explorer-muted">{ws}</td>
                            <td className="explorer-mono explorer-muted">
                                {envs
                                    .map((e) =>
                                        typeof e.workspace === "string"
                                            ? `${str(e.instance)}:${e.workspace}`
                                            : str(e.instance),
                                    )
                                    .join(", ") || "—"}
                            </td>
                            <td>
                                <div className="explorer-inline-form">
                                    <ActionBtn
                                        disabled={busy}
                                        label="Validate"
                                        onClick={() =>
                                            void action.run(
                                                `val:${rowKey}`,
                                                async () => {
                                                    const res = asRecord(
                                                        await ctx.invoke(
                                                            "/instances/workspace-envs",
                                                            "validate",
                                                            { instance: inst, workspace: ws },
                                                        ),
                                                    );
                                                    if (res?.ok === false) {
                                                        const issues = Array.isArray(res.issues)
                                                            ? res.issues
                                                                  .map((iss) =>
                                                                      typeof iss === "string"
                                                                          ? iss
                                                                          : Input.isRecord(iss)
                                                                            ? str(
                                                                                  iss.message ??
                                                                                      iss.reason ??
                                                                                      iss.code,
                                                                                  JSON.stringify(
                                                                                      iss,
                                                                                  ),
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
                                                    }
                                                },
                                                "Workspace env binding is valid.",
                                            )
                                        }
                                    />
                                    <InlineConfirmButton
                                        busyLabel="Deleting…"
                                        confirmLabel="Confirm Delete"
                                        disabled={busy}
                                        isBusy={action.busyKey === `del:${rowKey}`}
                                        label="Delete"
                                        onConfirm={() =>
                                            void action.run(
                                                `del:${rowKey}`,
                                                async () => {
                                                    await ctx.invoke(
                                                        "/instances/workspace-envs",
                                                        "delete",
                                                        { instance: inst, workspace: ws },
                                                    );
                                                    await query.reload();
                                                },
                                                `Deleted workspace env for ${inst}.`,
                                            )
                                        }
                                    />
                                </div>
                            </td>
                        </>
                    );
                }}
            />
        </div>
    );
}

export function InstanceApprovalsView({
    ctx,
    instance,
}: {
    ctx: ExplorerNodeContext;
    instance: string;
}) {
    const action = useAsyncAction();
    const path = `/instances/${instance}/approvals`;
    const query = useRpcQuery(
        async () => asRecords(await ctx.invoke(path, "list", {})),
        [path, ctx.activeSpace.id],
    );
    const items = query.data ?? [];
    const busy = action.busyKey !== undefined || ctx.disabled;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Instance", mono: true, value: instance },
                        { label: "Approvals", value: items.length },
                    ]}
                />
                <ActionBtn
                    disabled={query.loading}
                    label="Refresh"
                    onClick={() => void query.reload()}
                />
            </div>
            <ActionBanners error={action.error ?? query.error} notice={action.notice} />
            <DataTable
                columns={["Approval", "Tool / Summary", "Status", "Actions"]}
                empty={`No approval requests for ${instance}.`}
                items={items}
                keyOf={(item, idx) => str(item.approvalId ?? item.id, String(idx))}
                renderRow={(item, idx) => {
                    const id = str(item.approvalId ?? item.id, String(idx));
                    const st = str(item.status, "pending");
                    const toolTitle = str(item.toolName ?? item.command, "Tool call");
                    const inputSummary = nonEmptyStr(item.inputSummary, item.summary);
                    const reason = nonEmptyStr(item.reason);
                    const riskLevel = nonEmptyStr(item.riskLevel);
                    const source = nonEmptyStr(item.source);
                    const expVal =
                        typeof item.expiresAt === "string" ? item.expiresAt : item.expiresAtMs;
                    const expiresAt =
                        typeof expVal === "string" || typeof expVal === "number"
                            ? formatLocalTime(expVal)
                            : undefined;
                    const decide = (decision: "approve" | "deny") =>
                        action.run(
                            `${decision}:${id}`,
                            async () => {
                                await ctx.invoke(path, "decide", { approvalId: id, decision });
                                await query.reload();
                            },
                            decision === "approve" ? "Approved request." : "Denied request.",
                        );
                    return (
                        <>
                            <td>
                                <CellStack
                                    mono
                                    primary={id}
                                    secondary={
                                        source ? (
                                            <span className="explorer-mono">source: {source}</span>
                                        ) : undefined
                                    }
                                />
                            </td>
                            <td>
                                <div className="explorer-cell-stack">
                                    <span className="explorer-mono">
                                        <strong>{toolTitle}</strong>
                                        {riskLevel ? (
                                            <>
                                                {" "}
                                                <StatusTag
                                                    label={`risk: ${riskLevel}`}
                                                    status={
                                                        riskLevel === "high" ||
                                                        riskLevel === "critical"
                                                            ? "error"
                                                            : riskLevel === "medium"
                                                              ? "pending"
                                                              : "neutral"
                                                    }
                                                />
                                            </>
                                        ) : null}
                                    </span>
                                    {inputSummary ? (
                                        <code className="explorer-mono explorer-muted">
                                            {inputSummary}
                                        </code>
                                    ) : null}
                                    {reason ? (
                                        <span className="explorer-muted">Reason: {reason}</span>
                                    ) : null}
                                </div>
                            </td>
                            <td>
                                <CellStack
                                    primary={<StatusTag status={st} />}
                                    secondary={
                                        expiresAt ? (
                                            <span title={expiresAt.full}>
                                                exp {expiresAt.short}
                                            </span>
                                        ) : undefined
                                    }
                                />
                            </td>
                            <td>
                                {st === "pending" ? (
                                    <div className="explorer-inline-form">
                                        <ActionBtn
                                            active
                                            disabled={busy}
                                            label="Approve"
                                            onClick={() => void decide("approve")}
                                        />
                                        <InlineConfirmButton
                                            busyLabel="Denying…"
                                            confirmLabel="Confirm Deny"
                                            disabled={busy}
                                            isBusy={action.busyKey === `deny:${id}`}
                                            label="Deny"
                                            onConfirm={() => void decide("deny")}
                                        />
                                    </div>
                                ) : (
                                    <span className="explorer-muted">—</span>
                                )}
                            </td>
                        </>
                    );
                }}
            />
        </div>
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
    const action = useAsyncAction();

    const goalsQuery = useRpcQuery(
        async () => extractRecords(await ctx.invoke(path, "getGoals", {}), "goals"),
        [path, ctx.activeSpace.id],
    );
    const goals = goalsQuery.data ?? [];

    const loadWaits = (ctxId: string) =>
        action.run("waits", async () => {
            setWaits(extractRecords(await ctx.invoke(path, "getWaits", { ctxId }), "waits"));
        });

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Instance", mono: true, value: instance },
                        { label: "Active Goals", value: goals.length },
                    ]}
                />
                <ActionBtn
                    disabled={goalsQuery.loading}
                    label="Refresh"
                    onClick={() => void goalsQuery.reload()}
                />
            </div>
            <ActionBanners error={action.error ?? goalsQuery.error} />

            <ExplorerSection title={`Goals (${goals.length})`}>
                <DataTable
                    columns={["Goal", "Objective", "Status / Workspace", "Action"]}
                    empty={`No active goals on ${instance}.`}
                    items={goals}
                    keyOf={(g, idx) => `${str(g.goalId ?? g.id, String(idx))}:${idx}`}
                    renderRow={(g, idx) => {
                        const goalId = str(g.goalId ?? g.id, String(idx));
                        const objective = str(g.objective ?? g.goal ?? g.title ?? g.description);
                        const workspaceText = nonEmptyStr(g.workspace);
                        const noteText = nonEmptyStr(g.note);
                        const ctxIdVal = nonEmptyStr(g.ctxId, g.createdByCtxId);
                        return (
                            <>
                                <td className="explorer-mono">{goalId}</td>
                                <td>
                                    <CellStack primary={objective} secondary={noteText} />
                                </td>
                                <td>
                                    <CellStack
                                        primary={<StatusTag status={str(g.status, "active")} />}
                                        secondary={
                                            workspaceText ? (
                                                <span className="explorer-mono">
                                                    {workspaceText}
                                                </span>
                                            ) : undefined
                                        }
                                    />
                                </td>
                                <td>
                                    {ctxIdVal ? (
                                        <ActionBtn
                                            label="Inspect Waits"
                                            onClick={() => {
                                                setWaitCtxId(ctxIdVal);
                                                void loadWaits(ctxIdVal);
                                            }}
                                        />
                                    ) : (
                                        <span className="explorer-muted">—</span>
                                    )}
                                </td>
                            </>
                        );
                    }}
                />
            </ExplorerSection>

            <ExplorerSection title="Waits">
                <div className="explorer-inline-form">
                    <CompactInput
                        ariaLabel="Context ID for waits"
                        onChange={setWaitCtxId}
                        placeholder="Context ID"
                        value={waitCtxId}
                    />
                    <ActionBtn
                        disabled={!waitCtxId.trim() || action.busyKey !== undefined}
                        label="Load Waits"
                        onClick={() => void loadWaits(waitCtxId.trim())}
                    />
                </div>
                <DataTable
                    columns={["Wait ID", "Context", "Status"]}
                    empty="No waits loaded."
                    items={waits}
                    keyOf={(w, idx) => str(w.waitId ?? w.id, String(idx))}
                    renderRow={(w) => (
                        <>
                            <td className="explorer-mono">{str(w.waitId ?? w.id)}</td>
                            <td className="explorer-mono explorer-muted">{str(w.ctxId)}</td>
                            <td>
                                <StatusTag status={str(w.status, "waiting")} />
                            </td>
                        </>
                    )}
                />
            </ExplorerSection>
        </div>
    );
}

export function InstanceTerminalsView({
    ctx,
    instance,
}: {
    ctx: ExplorerNodeContext;
    instance: string;
}) {
    const action = useAsyncAction();
    const path = `/instances/${instance}/terminals`;
    const query = useRpcQuery(
        async () => asRecords(await ctx.invoke(path, "list", {})),
        [path, ctx.activeSpace.id],
    );
    const terminals = query.data ?? [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Instance", mono: true, value: instance },
                        { label: "Terminals", value: terminals.length },
                    ]}
                />
                <div className="explorer-inline-form">
                    <a
                        className="explorer-btn primary"
                        href={webRouteHref({ instance, page: "terminal", tab: "instances" })}
                    >
                        Open Terminal →
                    </a>
                    <ActionBtn
                        disabled={query.loading}
                        label="Refresh"
                        onClick={() => void query.reload()}
                    />
                </div>
            </div>
            <ActionBanners error={action.error ?? query.error} notice={action.notice} />
            <DataTable
                columns={["Terminal ID", "State", "Generation / Version", "Action"]}
                empty={`No active terminal sessions on ${instance}.`}
                items={terminals}
                keyOf={(term, idx) => str(term.terminalId ?? term.id, String(idx))}
                renderRow={(term, idx) => {
                    const id = str(term.terminalId ?? term.id, String(idx));
                    const generation = typeof term.generation === "number" ? term.generation : 0;
                    const version = typeof term.version === "number" ? term.version : 0;
                    return (
                        <>
                            <td className="explorer-mono">{id}</td>
                            <td>
                                <StatusTag status={str(term.state, "running")} />
                            </td>
                            <td className="explorer-mono explorer-muted">
                                gen {generation} · v{version}
                            </td>
                            <td>
                                <InlineConfirmButton
                                    busyLabel="Killing…"
                                    confirmLabel="Confirm Kill"
                                    disabled={action.busyKey !== undefined || ctx.disabled}
                                    isBusy={action.busyKey === `kill:${id}`}
                                    label="Kill"
                                    onConfirm={() =>
                                        void action.run(
                                            `kill:${id}`,
                                            async () => {
                                                await ctx.invoke(path, "kill", {
                                                    generation,
                                                    terminalId: id,
                                                    version,
                                                });
                                                await query.reload();
                                            },
                                            `Killed terminal ${id}.`,
                                        )
                                    }
                                />
                            </td>
                        </>
                    );
                }}
            />
        </div>
    );
}
