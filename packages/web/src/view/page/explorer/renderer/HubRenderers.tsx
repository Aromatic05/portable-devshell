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
    CopyButton,
    encodeUtf8Base64,
    formatLocalTime,
    InlineConfirmButton,
    StatusTag,
    str,
    SummaryStrip,
    useAsyncAction,
    useRpcQuery,
} from "../shell/Primitives.js";
import type { ExplorerNodeContext } from "./Registry.js";

function parsePipeline(raw: JsonValue | undefined): ToolCallPipelineDescription | undefined {
    if (!Input.isRecord(raw)) return undefined;
    const hooks = (value: JsonValue | undefined): ToolCallPipelineHookDescriptor[] =>
        Array.isArray(value)
            ? value
                  .filter((item): item is Record<string, JsonValue> => Input.isRecord(item))
                  .map((item) => ({
                      hook: str(item.hook, ""),
                      id: str(item.id, ""),
                      ...(typeof item.owner === "string" ? { owner: item.owner } : {}),
                  }))
            : [];
    const executors = Array.isArray(raw.executors)
        ? raw.executors.filter((item): item is string => typeof item === "string")
        : [];
    return {
        executors,
        inboundReview: hooks(raw.inboundReview),
        inboundRewrite: hooks(raw.inboundRewrite),
        outboundReview: hooks(raw.outboundReview),
        outboundRewrite: hooks(raw.outboundRewrite),
    };
}

function parseTraces(raw: JsonValue | undefined): ToolCallExecutionTrace[] {
    const arr =
        Input.isRecord(raw) && Array.isArray(raw.traces)
            ? raw.traces
            : Array.isArray(raw)
              ? raw
              : [];
    return arr.filter((item): item is Record<string, JsonValue> =>
        Input.isRecord(item),
    ) as unknown as ToolCallExecutionTrace[];
}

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

    const pipelineQuery = useRpcQuery(async () => {
        const res = await ctx.invoke(
            "/control/toolcalls",
            "pipeline",
            effectiveInstance ? { instance: effectiveInstance } : {},
        );
        return parsePipeline(res);
    }, [ctx.activeSpace.id, effectiveInstance]);

    const tracesQuery = useRpcQuery(async () => {
        const res = fixedInstance
            ? await ctx.invoke(`/instances/${fixedInstance}/toolcalls`, "recentTraces", {
                  limit: 50,
                  ...(debouncedToolFilter ? { toolName: debouncedToolFilter } : {}),
              })
            : await ctx.invoke("/control/toolcalls", "recent", {
                  limit: 50,
                  ...(effectiveInstance ? { instance: effectiveInstance } : {}),
                  ...(debouncedToolFilter ? { toolName: debouncedToolFilter } : {}),
              });
        return parseTraces(res);
    }, [ctx.activeSpace.id, debouncedToolFilter, effectiveInstance, fixedInstance]);

    const failureQuery = useRpcQuery(
        async () => {
            if (!fixedInstance) return undefined;
            const res = await ctx.invoke(
                `/instances/${fixedInstance}/toolcalls`,
                "failureSummary",
                { limit: 100 },
            );
            return Input.isRecord(res) ? res : undefined;
        },
        [ctx.activeSpace.id, fixedInstance],
        Boolean(fixedInstance),
    );

    const pipeline = pipelineQuery.data;
    const traces = tracesQuery.data ?? [];
    const filteredTraces = useMemo(() => {
        if (statusFilter === "all") return traces;
        return traces.filter((t) => {
            const st = String(t.status ?? "").toLowerCase();
            if (statusFilter === "rejected") {
                return st === "rejected" || st === "denied" || st === "blocked";
            }
            if (statusFilter === "failed") return st === "failed" || st === "error";
            if (statusFilter === "completed") {
                return st === "completed" || st === "succeeded" || st === "ok";
            }
            return true;
        });
    }, [statusFilter, traces]);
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
              {
                  items: pipeline.outboundRewrite,
                  key: "out-rewrite",
                  label: "4. Outbound Rewrite",
              },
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
                const detail = await ctx.invoke("/control/toolcalls", "getTrace", {
                    callId: trace.callId,
                });
                if (reqId !== traceReqRef.current || expandedCallIdRef.current !== trace.callId) {
                    return;
                }
                if (Input.isRecord(detail) && Input.isRecord(detail.trace)) {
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
                    <input
                        aria-label="Filter traces by tool name"
                        className="explorer-compact-input"
                        onChange={(e) => setToolFilter(e.target.value)}
                        placeholder="Filter tool name…"
                        type="search"
                        value={toolFilter}
                    />
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={pipelineQuery.loading || tracesQuery.loading}
                        onClick={() => {
                            void pipelineQuery.reload();
                            void tracesQuery.reload();
                            if (fixedInstance) void failureQuery.reload();
                        }}
                        type="button"
                    >
                        Refresh
                    </button>
                </div>
            </div>

            {pipelineQuery.error || tracesQuery.error ? (
                <div className="explorer-banner deny" role="alert">
                    {pipelineQuery.error ?? tracesQuery.error}
                </div>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>
                        Pipeline Execution Order
                        {effectiveInstance ? ` · ${effectiveInstance}` : ""}
                    </h3>
                </div>
                {stages.length === 0 ? (
                    <p className="explorer-empty-hint">Loading pipeline topology…</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Stage</th>
                                <th>Hooks / Executors</th>
                            </tr>
                        </thead>
                        <tbody>
                            {stages.map((stage) => (
                                <tr key={stage.key}>
                                    <td className="explorer-mono">{stage.label}</td>
                                    <td>
                                        {stage.items.length === 0 ? (
                                            <span className="explorer-muted">None</span>
                                        ) : (
                                            <div className="explorer-cap-pills">
                                                {stage.items.map((item, idx) =>
                                                    item.owner ? (
                                                        <button
                                                            className="explorer-cap-pill explorer-mono"
                                                            key={`${stage.key}:${item.id}:${idx}`}
                                                            onClick={() =>
                                                                ctx.navigate(
                                                                    `/extensions/${item.owner}`,
                                                                )
                                                            }
                                                            title={`Open extension ${item.owner} (id=${item.id})`}
                                                            type="button"
                                                        >
                                                            {item.hook} ({item.owner})
                                                        </button>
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
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Recent Call Traces ({filteredTraces.length})</h3>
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
                </div>
                {filteredTraces.length === 0 ? (
                    <p className="explorer-empty-hint">
                        {traces.length === 0
                            ? "No recent tool call traces recorded yet."
                            : `No ${statusFilter} traces match the current filter.`}
                    </p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Call / Tool</th>
                                <th>Instance</th>
                                <th>Steps</th>
                                <th>Status</th>
                                <th>Started</th>
                            </tr>
                        </thead>
                        <tbody>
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
                                                    <button
                                                        className="explorer-link-btn explorer-mono"
                                                        onClick={() => void toggleTrace(trace)}
                                                        type="button"
                                                    >
                                                        {isOpen ? "▾ " : "▸ "}
                                                        {trace.toolName}
                                                    </button>
                                                    <span className="explorer-muted explorer-mono">
                                                        {trace.callId}
                                                    </span>
                                                </div>
                                            </td>
                                            <td className="explorer-mono">{trace.instance}</td>
                                            <td className="explorer-muted">
                                                {Array.isArray(trace.steps)
                                                    ? trace.steps.length
                                                    : 0}
                                            </td>
                                            <td>
                                                <StatusTag status={trace.status} />
                                            </td>
                                            <td
                                                className="explorer-mono explorer-muted"
                                                title={started.full}
                                            >
                                                <div className="explorer-cell-stack">
                                                    <span>{started.short}</span>
                                                    <a
                                                        className="explorer-link-btn"
                                                        href={auditHref}
                                                    >
                                                        Audit →
                                                    </a>
                                                </div>
                                            </td>
                                        </tr>
                                        {isOpen ? (
                                            <tr className="explorer-trace-detail-row">
                                                <td colSpan={5}>
                                                    <div className="explorer-card-panel">
                                                        <div className="explorer-section-bar">
                                                            <span className="explorer-mono explorer-muted">
                                                                Trace for {trace.toolName} (
                                                                {trace.callId})
                                                            </span>
                                                            <a
                                                                className="explorer-link-btn"
                                                                href={auditHref}
                                                            >
                                                                Open in Audit →
                                                            </a>
                                                        </div>
                                                        {activeTrace.steps.length === 0 ? (
                                                            <span className="explorer-muted">
                                                                No hook steps recorded.
                                                            </span>
                                                        ) : (
                                                            <table className="explorer-table">
                                                                <thead>
                                                                    <tr>
                                                                        <th>Stage</th>
                                                                        <th>Hook / Owner</th>
                                                                        <th>Outcome</th>
                                                                        <th>Duration</th>
                                                                    </tr>
                                                                </thead>
                                                                <tbody>
                                                                    {activeTrace.steps.map(
                                                                        (step, idx) => (
                                                                            <tr
                                                                                key={`${step.stage}:${step.id}:${idx}`}
                                                                            >
                                                                                <td className="explorer-mono">
                                                                                    {step.stage}
                                                                                </td>
                                                                                <td className="explorer-mono">
                                                                                    <span>
                                                                                        {step.hook}
                                                                                    </span>
                                                                                    {step.owner ? (
                                                                                        <>
                                                                                            {" "}
                                                                                            <button
                                                                                                className="explorer-link-btn explorer-mono"
                                                                                                onClick={() =>
                                                                                                    ctx.navigate(
                                                                                                        `/extensions/${step.owner}`,
                                                                                                    )
                                                                                                }
                                                                                                type="button"
                                                                                            >
                                                                                                (
                                                                                                {
                                                                                                    step.owner
                                                                                                }
                                                                                                )
                                                                                            </button>{" "}
                                                                                            <button
                                                                                                className="explorer-link-btn"
                                                                                                onClick={() =>
                                                                                                    ctx.navigate(
                                                                                                        `/config/extensions/${step.owner}`,
                                                                                                    )
                                                                                                }
                                                                                                title={`Open /config/extensions/${step.owner}`}
                                                                                                type="button"
                                                                                            >
                                                                                                Config
                                                                                            </button>
                                                                                        </>
                                                                                    ) : null}
                                                                                </td>
                                                                                <td className="explorer-muted">
                                                                                    {"decision" in
                                                                                    step ? (
                                                                                        <>
                                                                                            <StatusTag
                                                                                                status={
                                                                                                    step.decision ===
                                                                                                    "reject"
                                                                                                        ? "denied"
                                                                                                        : "active"
                                                                                                }
                                                                                                label={
                                                                                                    step.decision
                                                                                                }
                                                                                            />
                                                                                            {step.reason
                                                                                                ? ` — ${step.reason}`
                                                                                                : ""}
                                                                                        </>
                                                                                    ) : (
                                                                                        <span>
                                                                                            {
                                                                                                step.kindBefore
                                                                                            }{" "}
                                                                                            →{" "}
                                                                                            {
                                                                                                step.kindAfter
                                                                                            }
                                                                                            {step
                                                                                                .changedPaths
                                                                                                .length >
                                                                                            0
                                                                                                ? ` · changed: ${step.changedPaths.join(", ")}`
                                                                                                : step.changed
                                                                                                  ? " · modified"
                                                                                                  : " · unchanged"}
                                                                                        </span>
                                                                                    )}
                                                                                </td>
                                                                                <td className="explorer-mono explorer-muted">
                                                                                    {
                                                                                        step.durationMs
                                                                                    }
                                                                                    ms
                                                                                </td>
                                                                            </tr>
                                                                        ),
                                                                    )}
                                                                </tbody>
                                                            </table>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        ) : null}
                                    </Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>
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

    const catalogQuery = useRpcQuery(async () => {
        const res = await ctx.invoke("/control/skills", "catalog", {});
        const arr = Input.isRecord(res) && Array.isArray(res.skills) ? res.skills : [];
        return arr.filter((x): x is Record<string, JsonValue> =>
            Input.isRecord(x),
        ) as unknown as SkillCatalogItem[];
    }, [ctx.activeSpace.id]);

    const projectionsQuery = useRpcQuery(async () => {
        const res = await ctx.invoke("/control/skills", "projections", {});
        const arr = Input.isRecord(res) && Array.isArray(res.instances) ? res.instances : [];
        return arr.filter((x): x is Record<string, JsonValue> =>
            Input.isRecord(x),
        ) as unknown as SkillProjectionInstance[];
    }, [ctx.activeSpace.id]);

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
            const res = await ctx.invoke("/control/skills", "read", { name, path });
            if (reqId !== openFileReqRef.current) return;
            setPreviewContent(
                Input.isRecord(res) && typeof res.content === "string" ? res.content : "",
            );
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
                const res = await ctx.invoke("/control/skills", "push", payload);
                await projectionsQuery.reload();
                if (
                    Input.isRecord(res) &&
                    typeof res.failedCount === "number" &&
                    res.failedCount > 0
                ) {
                    const failedItems = Array.isArray(res.results)
                        ? res.results
                              .filter(
                                  (r): r is Record<string, JsonValue> =>
                                      Input.isRecord(r) &&
                                      (r.ok === false || typeof r.error === "string"),
                              )
                              .map((r) => {
                                  const target = [r.instance, r.name]
                                      .filter((x): x is string => typeof x === "string")
                                      .join("/");
                                  const reason = str(r.error ?? r.message, "push failed");
                                  return target ? `${target}: ${reason}` : reason;
                              })
                        : [];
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
                    <input
                        aria-label="Filter skills"
                        className="explorer-compact-input"
                        onChange={(e) => setSearch(e.target.value)}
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
                            disabled={action.busyKey !== undefined || ctx.disabled}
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
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={catalogQuery.loading || projectionsQuery.loading}
                        onClick={() => {
                            void catalogQuery.reload();
                            void projectionsQuery.reload();
                        }}
                        type="button"
                    >
                        Refresh
                    </button>
                </div>
            </div>

            {catalogQuery.error || projectionsQuery.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? catalogQuery.error ?? projectionsQuery.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Skill Catalog ({filteredSkills.length})</h3>
                </div>
                {filteredSkills.length === 0 ? (
                    <p className="explorer-empty-hint">No skills found in catalog.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Skill</th>
                                <th>Source</th>
                                <th>Description</th>
                                <th>Files</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredSkills.map((skill) => (
                                <tr key={skill.name}>
                                    <td className="explorer-mono">{skill.name}</td>
                                    <td>
                                        <span className="explorer-tag neutral explorer-mono">
                                            {skill.source}
                                        </span>
                                    </td>
                                    <td className="explorer-muted">{skill.description || "—"}</td>
                                    <td className="explorer-muted">{skill.files.length}</td>
                                    <td>
                                        <button
                                            className="explorer-tonal-btn sm"
                                            onClick={() =>
                                                void openFile(skill.name, "SKILL.md", skill.files)
                                            }
                                            type="button"
                                        >
                                            Read SKILL.md
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>

            {previewSkill ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>
                            {previewSkill.name} · <code>{previewSkill.path}</code>
                        </h3>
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
                            <button
                                className="explorer-tonal-btn sm"
                                onClick={() => setPreviewSkill(undefined)}
                                type="button"
                            >
                                Close
                            </button>
                        </div>
                    </div>
                    {previewError ? (
                        <div className="explorer-banner deny">{previewError}</div>
                    ) : previewLoading ? (
                        <p className="explorer-muted">Loading file…</p>
                    ) : (
                        <pre className="explorer-invoke-output">{previewContent ?? ""}</pre>
                    )}
                </section>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Multi-Instance Projection Matrix</h3>
                </div>
                {projInstances.length === 0 ? (
                    <p className="explorer-empty-hint">No instances configured for projection.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Projected Skills</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {projInstances.map((inst) => {
                                const byName = new Map(inst.skills.map((s) => [s.name, s]));
                                return (
                                    <tr key={inst.instance}>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <span className="explorer-mono">
                                                    {inst.instance}
                                                </span>
                                                <span className="explorer-muted">
                                                    {inst.provider}
                                                    {inst.enabled ? "" : " · disabled"}
                                                </span>
                                            </div>
                                        </td>
                                        <td>
                                            <div className="explorer-cap-pills">
                                                {skills.map((skill) => {
                                                    const proj = byName.get(skill.name);
                                                    const status = !proj
                                                        ? "neutral"
                                                        : proj.inSync
                                                          ? "active"
                                                          : "warn";
                                                    const label = !proj
                                                        ? "not pushed"
                                                        : proj.inSync
                                                          ? "in sync"
                                                          : "out of sync";
                                                    return (
                                                        <button
                                                            className="explorer-cap-pill"
                                                            key={skill.name}
                                                            onClick={() =>
                                                                setSelectedProjection({
                                                                    catalogHash: skill.hash,
                                                                    enabled: inst.enabled,
                                                                    inSync: proj?.inSync === true,
                                                                    instance: inst.instance,
                                                                    localHash:
                                                                        proj?.localHash ?? null,
                                                                    projectedAt: proj?.projectedAt,
                                                                    skillName: skill.name,
                                                                })
                                                            }
                                                            title={`Inspect projection drift for ${skill.name} on ${inst.instance}`}
                                                            type="button"
                                                        >
                                                            <span className="explorer-mono">
                                                                {skill.name}
                                                            </span>
                                                            <StatusTag
                                                                label={label}
                                                                status={status}
                                                            />
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        </td>
                                        <td>
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={
                                                    !inst.enabled ||
                                                    skills.length === 0 ||
                                                    action.busyKey !== undefined ||
                                                    ctx.disabled
                                                }
                                                onClick={() =>
                                                    void pushSkills(
                                                        `push-inst:${inst.instance}`,
                                                        { all: true, instance: inst.instance },
                                                        `Synced all skills to ${inst.instance}.`,
                                                    )
                                                }
                                                type="button"
                                            >
                                                {action.busyKey === `push-inst:${inst.instance}`
                                                    ? "Pushing…"
                                                    : "Push All"}
                                            </button>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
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
                            <button
                                className="explorer-tonal-btn sm"
                                onClick={() => setSelectedProjection(undefined)}
                                type="button"
                            >
                                Close
                            </button>
                        </div>
                        <div className="explorer-kv-grid">
                            <div className="explorer-kv-item">
                                <span className="explorer-muted">Status</span>
                                <StatusTag
                                    label={
                                        selectedProjection.localHash === null
                                            ? "not pushed"
                                            : selectedProjection.inSync
                                              ? "in sync"
                                              : "out of sync"
                                    }
                                    status={
                                        selectedProjection.localHash === null
                                            ? "neutral"
                                            : selectedProjection.inSync
                                              ? "active"
                                              : "warn"
                                    }
                                />
                            </div>
                            <div className="explorer-kv-item">
                                <span className="explorer-muted">Catalog hash</span>
                                <code className="explorer-mono">
                                    {selectedProjection.catalogHash}
                                </code>
                            </div>
                            <div className="explorer-kv-item">
                                <span className="explorer-muted">Local hash</span>
                                <code className="explorer-mono">
                                    {selectedProjection.localHash ?? "not pushed"}
                                </code>
                            </div>
                            <div className="explorer-kv-item">
                                <span className="explorer-muted">Projected at</span>
                                <span className="explorer-mono">
                                    {selectedProjection.projectedAt
                                        ? formatLocalTime(selectedProjection.projectedAt).short
                                        : "—"}
                                </span>
                            </div>
                        </div>
                        <div className="explorer-action-row">
                            <InlineConfirmButton
                                busyLabel="Pushing…"
                                className="explorer-exec-btn sm"
                                confirmLabel="Confirm Push"
                                disabled={
                                    !selectedProjection.enabled ||
                                    action.busyKey !== undefined ||
                                    ctx.disabled
                                }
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
            </section>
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
    const [secretKey, setSecretKey] = useState("");
    const [secretVal, setSecretVal] = useState("");
    const [secretTtl, setSecretTtl] = useState("");

    const detailQuery = useRpcQuery(async () => {
        const res = await ctx.invoke(`/contexts/${ctxId}`, "get", {});
        return Input.isRecord(res) ? res : undefined;
    }, [ctxId, ctx.activeSpace.id]);

    const secretsQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke("/control/secret", "list", { ctxId });
            const arr = Input.isRecord(res) && Array.isArray(res.secrets) ? res.secrets : [];
            return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctxId, ctx.activeSpace.id]);

    const record =
        detailQuery.data ?? (Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined);
    const status = str(record?.status, ctx.node.header?.status ?? "active");
    const environments = Array.isArray(record?.environments)
        ? record.environments.filter((x): x is Record<string, JsonValue> => Input.isRecord(x))
        : [];
    const secrets = secretsQuery.data ?? [];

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
                <button
                    className="explorer-exec-btn sm"
                    disabled={ctx.disabled}
                    onClick={() => ctx.navigateRoute?.({ page: "explorer", space: `ctx:${ctxId}` })}
                    type="button"
                >
                    Inspect as ctx:{ctxId.slice(0, 12)}
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    disabled={action.busyKey !== undefined || ctx.disabled}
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
                    type="button"
                >
                    {action.busyKey === "renew" ? "Renewing…" : "Renew"}
                </button>
                <InlineConfirmButton
                    busyLabel="Disabling…"
                    confirmLabel="Confirm Disable"
                    disabled={action.busyKey !== undefined || ctx.disabled}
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

            {detailQuery.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? detailQuery.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Attached Environments ({environments.length})</h3>
                </div>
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
                    <input
                        aria-label="Workspace path"
                        className="explorer-compact-input"
                        onChange={(e) => setAttachWorkspace(e.target.value)}
                        placeholder="Workspace path (optional)"
                        type="text"
                        value={attachWorkspace}
                    />
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={
                            !attachInstance.trim() || action.busyKey !== undefined || ctx.disabled
                        }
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
                        type="button"
                    >
                        Attach
                    </button>
                </div>
                {environments.length === 0 ? (
                    <p className="explorer-empty-hint">No environments attached yet.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Workspace</th>
                                <th>Handle</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {environments.map((env, idx) => {
                                const inst = str(env.instance, String(idx));
                                const handle =
                                    typeof env.handle === "string" && env.handle.length > 0
                                        ? env.handle
                                        : undefined;
                                return (
                                    <tr key={`${inst}:${idx}`}>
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
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
                                                    }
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
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Context Secrets ({secrets.length})</h3>
                </div>
                <div className="explorer-inline-form">
                    <input
                        aria-label="Context secret key"
                        className="explorer-compact-input"
                        onChange={(e) => setSecretKey(e.target.value)}
                        placeholder="KEY"
                        type="text"
                        value={secretKey}
                    />
                    <input
                        aria-label="Context secret value"
                        className="explorer-compact-input"
                        onChange={(e) => setSecretVal(e.target.value)}
                        placeholder="Secret value"
                        type="password"
                        value={secretVal}
                    />
                    <input
                        aria-label="Context secret TTL"
                        className="explorer-compact-input"
                        onChange={(e) => setSecretTtl(e.target.value)}
                        placeholder="TTL sec"
                        style={{ maxWidth: "100px" }}
                        type="number"
                        value={secretTtl}
                    />
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={
                            !secretKey.trim() ||
                            !secretVal ||
                            action.busyKey !== undefined ||
                            ctx.disabled
                        }
                        onClick={() =>
                            void action.run(
                                "ctx-secret-set",
                                async () => {
                                    const ttl = Number(secretTtl);
                                    await ctx.invoke("/control/secret", "set", {
                                        bytesBase64: encodeUtf8Base64(secretVal),
                                        ctxId,
                                        key: secretKey.trim(),
                                        ...(secretTtl.trim() && Number.isFinite(ttl) && ttl > 0
                                            ? { ttlSec: Math.floor(ttl) }
                                            : {}),
                                    });
                                    setSecretKey("");
                                    setSecretVal("");
                                    setSecretTtl("");
                                    await secretsQuery.reload();
                                },
                                `Stored context secret ${secretKey.trim()}.`,
                            )
                        }
                        type="button"
                    >
                        + Set Secret
                    </button>
                </div>
                {secrets.length === 0 ? (
                    <p className="explorer-empty-hint">No ephemeral secrets in this context.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Key</th>
                                <th>Source</th>
                                <th>Expires</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {secrets.map((sec) => {
                                const k = str(sec.key, "");
                                return (
                                    <tr key={k}>
                                        <td className="explorer-mono">{k}</td>
                                        <td className="explorer-muted">{str(sec.source)}</td>
                                        <td className="explorer-muted">
                                            {typeof sec.expiresAt === "string" ||
                                            typeof sec.expiresAtMs === "number"
                                                ? formatLocalTime(
                                                      typeof sec.expiresAt === "string"
                                                          ? sec.expiresAt
                                                          : sec.expiresAtMs,
                                                  ).short
                                                : "—"}
                                        </td>
                                        <td>
                                            <InlineConfirmButton
                                                busyLabel="Deleting…"
                                                confirmLabel="Confirm Delete"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                isBusy={action.busyKey === `del-sec:${k}`}
                                                label="Delete"
                                                onConfirm={() =>
                                                    void action.run(
                                                        `del-sec:${k}`,
                                                        async () => {
                                                            await ctx.invoke(
                                                                "/control/secret",
                                                                "delete",
                                                                { ctxId, key: k },
                                                            );
                                                            await secretsQuery.reload();
                                                        },
                                                        `Deleted context secret ${k}.`,
                                                    )
                                                }
                                            />
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>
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

    const query = useRpcQuery(async () => {
        const res = await ctx.invoke("/instances/workspace-envs", "list", {});
        const arr = Array.isArray(res) ? res : [];
        return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
    }, [ctx.activeSpace.id]);

    const items = query.data ?? [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip items={[{ label: "Workspace Envs", value: items.length }]} />
                <button
                    className="explorer-tonal-btn sm"
                    disabled={query.loading}
                    onClick={() => void query.reload()}
                    type="button"
                >
                    Refresh
                </button>
            </div>
            {query.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? query.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Add / Update Workspace Environment Binding</h3>
                </div>
                <div className="explorer-inline-form">
                    <input
                        aria-label="Entry instance"
                        className="explorer-compact-input"
                        list="explorer-wsenv-instances"
                        onChange={(e) => setEntryInstance(e.target.value)}
                        placeholder="Entry instance"
                        type="text"
                        value={entryInstance}
                    />
                    <datalist id="explorer-wsenv-instances">
                        {instances.map((i) => (
                            <option key={i.name} value={i.name} />
                        ))}
                    </datalist>
                    <input
                        aria-label="Entry workspace"
                        className="explorer-compact-input"
                        onChange={(e) => setWorkspace(e.target.value)}
                        placeholder="Entry workspace path"
                        type="text"
                        value={workspace}
                    />
                    <input
                        aria-label="Target instance"
                        className="explorer-compact-input"
                        list="explorer-wsenv-instances"
                        onChange={(e) => setTargetInstance(e.target.value)}
                        placeholder="Target instance"
                        type="text"
                        value={targetInstance}
                    />
                    <input
                        aria-label="Target workspace"
                        className="explorer-compact-input"
                        onChange={(e) => setTargetWorkspace(e.target.value)}
                        placeholder="Target workspace path"
                        type="text"
                        value={targetWorkspace}
                    />
                    <button
                        className="explorer-exec-btn sm"
                        disabled={
                            !entryInstance.trim() ||
                            !workspace.trim() ||
                            !targetInstance.trim() ||
                            !targetWorkspace.trim() ||
                            action.busyKey !== undefined ||
                            ctx.disabled
                        }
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
                        type="button"
                    >
                        Save Binding
                    </button>
                </div>
            </section>

            {items.length === 0 ? (
                <p className="explorer-empty-hint">No workspace environment bindings configured.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Entry Instance</th>
                            <th>Workspace</th>
                            <th>Target Environments</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((item, idx) => {
                            const inst = str(item.instance);
                            const ws = str(item.workspace);
                            const envs = Array.isArray(item.environments)
                                ? item.environments.filter((e): e is Record<string, JsonValue> =>
                                      Input.isRecord(e),
                                  )
                                : [];
                            const rowKey = `${inst}:${ws}:${idx}`;
                            return (
                                <tr key={rowKey}>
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
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                onClick={() =>
                                                    void action.run(
                                                        `val:${rowKey}`,
                                                        async () => {
                                                            const res = await ctx.invoke(
                                                                "/instances/workspace-envs",
                                                                "validate",
                                                                { instance: inst, workspace: ws },
                                                            );
                                                            if (
                                                                Input.isRecord(res) &&
                                                                res.ok === false
                                                            ) {
                                                                const issues = Array.isArray(
                                                                    res.issues,
                                                                )
                                                                    ? res.issues
                                                                          .map((iss) =>
                                                                              typeof iss ===
                                                                              "string"
                                                                                  ? iss
                                                                                  : Input.isRecord(
                                                                                          iss,
                                                                                      )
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
                                                type="button"
                                            >
                                                Validate
                                            </button>
                                            <InlineConfirmButton
                                                busyLabel="Deleting…"
                                                confirmLabel="Confirm Delete"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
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
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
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
    const query = useRpcQuery(async () => {
        const res = await ctx.invoke(path, "list", {});
        const arr = Array.isArray(res) ? res : [];
        return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
    }, [path, ctx.activeSpace.id]);
    const items = query.data ?? [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Instance", mono: true, value: instance },
                        { label: "Approvals", value: items.length },
                    ]}
                />
                <button
                    className="explorer-tonal-btn sm"
                    disabled={query.loading}
                    onClick={() => void query.reload()}
                    type="button"
                >
                    Refresh
                </button>
            </div>
            {query.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? query.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}
            {items.length === 0 ? (
                <p className="explorer-empty-hint">No approval requests for {instance}.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Approval</th>
                            <th>Tool / Summary</th>
                            <th>Status</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((item, idx) => {
                            const id = str(item.approvalId ?? item.id, String(idx));
                            const st = str(item.status, "pending");
                            const toolTitle = str(item.toolName ?? item.command, "Tool call");
                            const inputSummary =
                                typeof item.inputSummary === "string" && item.inputSummary.trim()
                                    ? item.inputSummary.trim()
                                    : typeof item.summary === "string" && item.summary.trim()
                                      ? item.summary.trim()
                                      : undefined;
                            const reason =
                                typeof item.reason === "string" && item.reason.trim()
                                    ? item.reason.trim()
                                    : undefined;
                            const riskLevel =
                                typeof item.riskLevel === "string" && item.riskLevel.trim()
                                    ? item.riskLevel.trim()
                                    : undefined;
                            const source =
                                typeof item.source === "string" && item.source.trim()
                                    ? item.source.trim()
                                    : undefined;
                            const expiresAt =
                                typeof item.expiresAt === "string" ||
                                typeof item.expiresAtMs === "number"
                                    ? formatLocalTime(
                                          typeof item.expiresAt === "string"
                                              ? item.expiresAt
                                              : item.expiresAtMs,
                                      )
                                    : undefined;
                            return (
                                <tr key={id}>
                                    <td>
                                        <div className="explorer-cell-stack">
                                            <span className="explorer-mono">{id}</span>
                                            {source ? (
                                                <span className="explorer-muted explorer-mono">
                                                    source: {source}
                                                </span>
                                            ) : null}
                                        </div>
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
                                                <span className="explorer-muted">
                                                    Reason: {reason}
                                                </span>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td>
                                        <div className="explorer-cell-stack">
                                            <StatusTag status={st} />
                                            {expiresAt ? (
                                                <span
                                                    className="explorer-muted"
                                                    title={expiresAt.full}
                                                >
                                                    exp {expiresAt.short}
                                                </span>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td>
                                        {st === "pending" ? (
                                            <div className="explorer-inline-form">
                                                <button
                                                    className="explorer-tonal-btn sm active"
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
                                                    }
                                                    onClick={() =>
                                                        void action.run(
                                                            `approve:${id}`,
                                                            async () => {
                                                                await ctx.invoke(path, "decide", {
                                                                    approvalId: id,
                                                                    decision: "approve",
                                                                });
                                                                await query.reload();
                                                            },
                                                            "Approved request.",
                                                        )
                                                    }
                                                    type="button"
                                                >
                                                    Approve
                                                </button>
                                                <InlineConfirmButton
                                                    busyLabel="Denying…"
                                                    confirmLabel="Confirm Deny"
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
                                                    }
                                                    isBusy={action.busyKey === `deny:${id}`}
                                                    label="Deny"
                                                    onConfirm={() =>
                                                        void action.run(
                                                            `deny:${id}`,
                                                            async () => {
                                                                await ctx.invoke(path, "decide", {
                                                                    approvalId: id,
                                                                    decision: "deny",
                                                                });
                                                                await query.reload();
                                                            },
                                                            "Denied request.",
                                                        )
                                                    }
                                                />
                                            </div>
                                        ) : (
                                            <span className="explorer-muted">—</span>
                                        )}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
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

    const goalsQuery = useRpcQuery(async () => {
        const res = await ctx.invoke(path, "getGoals", {});
        const arr = Input.isRecord(res) && Array.isArray(res.goals) ? res.goals : [];
        return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
    }, [path, ctx.activeSpace.id]);

    const goals = goalsQuery.data ?? [];

    const loadWaits = (ctxId: string) =>
        action.run("waits", async () => {
            const res = await ctx.invoke(path, "getWaits", { ctxId });
            const arr = Input.isRecord(res) && Array.isArray(res.waits) ? res.waits : [];
            setWaits(arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)));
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
                <button
                    className="explorer-tonal-btn sm"
                    disabled={goalsQuery.loading}
                    onClick={() => void goalsQuery.reload()}
                    type="button"
                >
                    Refresh
                </button>
            </div>
            {goalsQuery.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? goalsQuery.error}
                </div>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Goals ({goals.length})</h3>
                </div>
                {goals.length === 0 ? (
                    <p className="explorer-empty-hint">No active goals on {instance}.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Goal</th>
                                <th>Objective</th>
                                <th>Status / Workspace</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {goals.map((g, idx) => {
                                const goalId = str(g.goalId ?? g.id, String(idx));
                                const objective = str(
                                    g.objective ?? g.goal ?? g.title ?? g.description,
                                );
                                const status = str(g.status, "active");
                                const workspaceText =
                                    typeof g.workspace === "string" && g.workspace.trim()
                                        ? g.workspace.trim()
                                        : undefined;
                                const noteText =
                                    typeof g.note === "string" && g.note.trim()
                                        ? g.note.trim()
                                        : undefined;
                                const ctxIdVal =
                                    typeof g.ctxId === "string" && g.ctxId.trim()
                                        ? g.ctxId.trim()
                                        : typeof g.createdByCtxId === "string" &&
                                            g.createdByCtxId.trim()
                                          ? g.createdByCtxId.trim()
                                          : undefined;
                                return (
                                    <tr key={`${goalId}:${idx}`}>
                                        <td className="explorer-mono">{goalId}</td>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <span>{objective}</span>
                                                {noteText ? (
                                                    <span className="explorer-muted">
                                                        {noteText}
                                                    </span>
                                                ) : null}
                                            </div>
                                        </td>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <StatusTag status={status} />
                                                {workspaceText ? (
                                                    <span className="explorer-mono explorer-muted">
                                                        {workspaceText}
                                                    </span>
                                                ) : null}
                                            </div>
                                        </td>
                                        <td>
                                            {ctxIdVal ? (
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    onClick={() => {
                                                        setWaitCtxId(ctxIdVal);
                                                        void loadWaits(ctxIdVal);
                                                    }}
                                                    type="button"
                                                >
                                                    Inspect Waits
                                                </button>
                                            ) : (
                                                <span className="explorer-muted">—</span>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Waits</h3>
                </div>
                <div className="explorer-inline-form">
                    <input
                        aria-label="Context ID for waits"
                        className="explorer-compact-input"
                        onChange={(e) => setWaitCtxId(e.target.value)}
                        placeholder="Context ID"
                        type="text"
                        value={waitCtxId}
                    />
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={!waitCtxId.trim() || action.busyKey !== undefined}
                        onClick={() => void loadWaits(waitCtxId.trim())}
                        type="button"
                    >
                        Load Waits
                    </button>
                </div>
                {waits.length === 0 ? (
                    <p className="explorer-empty-hint">No waits loaded.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Wait ID</th>
                                <th>Context</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            {waits.map((w, idx) => (
                                <tr key={str(w.waitId ?? w.id, String(idx))}>
                                    <td className="explorer-mono">{str(w.waitId ?? w.id)}</td>
                                    <td className="explorer-mono explorer-muted">{str(w.ctxId)}</td>
                                    <td>
                                        <StatusTag status={str(w.status, "waiting")} />
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>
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
    const query = useRpcQuery(async () => {
        const res = await ctx.invoke(path, "list", {});
        const arr = Array.isArray(res) ? res : [];
        return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
    }, [path, ctx.activeSpace.id]);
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
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={query.loading}
                        onClick={() => void query.reload()}
                        type="button"
                    >
                        Refresh
                    </button>
                </div>
            </div>
            {query.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? query.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}
            {terminals.length === 0 ? (
                <p className="explorer-empty-hint">No active terminal sessions on {instance}.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Terminal ID</th>
                            <th>State</th>
                            <th>Generation / Version</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {terminals.map((term, idx) => {
                            const id = str(term.terminalId ?? term.id, String(idx));
                            const generation =
                                typeof term.generation === "number" ? term.generation : 0;
                            const version = typeof term.version === "number" ? term.version : 0;
                            return (
                                <tr key={id}>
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
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}
