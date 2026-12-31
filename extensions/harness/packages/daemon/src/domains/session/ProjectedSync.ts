import {
    compactObject,
    type InteractMode,
    type Thread,
    type ThreadStatus,
} from "@portable-devshell/harness-contracts";
import type { HarnessHandle, NativeSubagentSnapshot } from "@portable-devshell/harness-driver-core";

import type { LiveRegistry } from "./LiveRegistry.js";
import type { LiveThread } from "./LiveThread.js";
import {
    newId,
    settleElapsedMs,
    type InsertThreadRowInput,
    type SessionStore,
} from "./SessionStore.js";

function topoSortSnapshots(
    nodes: readonly NativeSubagentSnapshot[],
): readonly NativeSubagentSnapshot[] {
    const byExt = new Map(
        nodes.filter((n) => n.externalId).map((n) => [n.externalId!, n] as const),
    );
    const visited = new Set<NativeSubagentSnapshot>();
    const out: NativeSubagentSnapshot[] = [];
    const visit = (node: NativeSubagentSnapshot, stack: Set<NativeSubagentSnapshot>) => {
        if (visited.has(node) || stack.has(node)) return;
        stack.add(node);
        const parent = node.parentExternalId ? byExt.get(node.parentExternalId) : undefined;
        if (parent) visit(parent, stack);
        stack.delete(node);
        visited.add(node);
        out.push(node);
    };
    for (const n of nodes) visit(n, new Set());
    return out;
}

function computeProjectedTiming(
    existing: Thread,
    nextStatus: ThreadStatus,
    nowIso: string,
    nowMs: number,
): { readonly activeSince?: string; readonly elapsedMs: number } {
    if (nextStatus === "running") {
        return { activeSince: existing.activeSince ?? nowIso, elapsedMs: existing.elapsedMs };
    }
    return existing.status === "running"
        ? { elapsedMs: settleElapsedMs(existing.elapsedMs, existing.activeSince, nowMs) }
        : { elapsedMs: existing.elapsedMs };
}

export class ProjectedSync {
    constructor(
        private readonly s: SessionStore,
        private readonly liveRegistry: LiveRegistry,
        private readonly bindTimeoutMs: number,
    ) {}

    handleSnapshot(hostThreadId: string, rawNodes: readonly NativeSubagentSnapshot[]): void {
        const host = this.s.getThread(hostThreadId);
        if (!host) return;
        const live = this.liveRegistry.get(hostThreadId);
        const caps = {
            canInteract: Boolean(live?.handle?.interactNativeSubagent),
            canInterrupt: Boolean(live?.handle?.interruptNativeSubagent),
        };
        const now = this.s.nowIso();
        const nowMs = Date.parse(now);
        const nodes = topoSortSnapshots(rawNodes);

        const byExt = new Map<string, Thread>();
        const byCall = new Map<string, Thread>();
        for (const t of this.s.listThreads(host.sessionId)) {
            if (t.backing.kind !== "projected" || t.backing.hostThreadId !== hostThreadId) continue;
            if (t.backing.externalId) byExt.set(t.backing.externalId, t);
            else if (t.spawnedBy?.callId) byCall.set(t.spawnedBy.callId, t);
        }

        this.s.commitTx("thread.projected_synced", () => {
            const changed: Thread[] = [];
            for (const node of nodes) {
                if (node.externalId) {
                    const existing =
                        byExt.get(node.externalId) ??
                        (node.callId ? byCall.get(node.callId) : undefined);
                    if (existing) {
                        const wasUnbound =
                            existing.backing.kind === "projected" && !existing.backing.externalId;
                        const activeTool = node.status === "running" ? node.activeTool : undefined;
                        const timing = computeProjectedTiming(existing, node.status, now, nowMs);
                        const displayName =
                            node.displayName ||
                            existing.displayName ||
                            node.agentType ||
                            node.externalId.slice(0, 8);
                        const agentType = node.agentType ?? existing.agentType;
                        const model = node.model ?? existing.model;

                        if (
                            !wasUnbound &&
                            existing.status === node.status &&
                            existing.activeTool === activeTool &&
                            existing.activeSince === timing.activeSince &&
                            existing.elapsedMs === timing.elapsedMs &&
                            existing.displayName === displayName &&
                            existing.agentType === agentType &&
                            existing.model === model
                        ) {
                            continue;
                        }
                        if (wasUnbound) {
                            live?.clearProjectedBindTimer(existing.id);
                            if (existing.spawnedBy?.callId)
                                byCall.delete(existing.spawnedBy.callId);
                        }
                        this.s.run(
                            `UPDATE threads
                             SET status = ?, backing_json = ?, external_id = ?, display_name = ?,
                                 agent_type = ?, model = ?, active_tool = ?, active_since = ?,
                                 elapsed_ms = ?, revision = ?, updated_at = ?
                             WHERE id = ?`,
                            node.status,
                            JSON.stringify({
                                kind: "projected",
                                hostThreadId,
                                externalId: node.externalId,
                                capabilities: caps,
                            }),
                            node.externalId,
                            displayName ?? null,
                            agentType ?? null,
                            model ?? null,
                            activeTool ?? null,
                            timing.activeSince ?? null,
                            timing.elapsedMs,
                            existing.revision + 1,
                            now,
                            existing.id,
                        );
                        const updated = this.s.getThread(existing.id)!;
                        byExt.set(node.externalId, updated);
                        changed.push(updated);
                    } else {
                        const parentId =
                            (node.parentExternalId
                                ? byExt.get(node.parentExternalId)?.id
                                : undefined) ?? hostThreadId;
                        const id = newId("thr");
                        const displayName =
                            node.displayName || node.agentType || node.externalId.slice(0, 8);
                        this.s.insertThreadRow(
                            compactObject({
                                id,
                                sessionId: host.sessionId,
                                parentThreadId: parentId,
                                segment: this.s.allocateUniqueChildSegment(
                                    host.sessionId,
                                    parentId,
                                    displayName,
                                ),
                                displayName,
                                agentType: node.agentType,
                                spawnedBy: node.callId
                                    ? {
                                          turnId: live?.activeTurnId ?? "native",
                                          callId: node.callId,
                                      }
                                    : undefined,
                                role: "subagent" as const,
                                status: node.status,
                                backing: {
                                    kind: "projected" as const,
                                    hostThreadId,
                                    externalId: node.externalId,
                                    capabilities: caps,
                                },
                                externalId: node.externalId,
                                driverInstanceId: host.driverInstanceId,
                                driverKind: host.driverKind,
                                model: node.model,
                                activeTool: node.status === "running" ? node.activeTool : undefined,
                                activeSince: node.status === "running" ? now : undefined,
                                createdAt: node.createdAt ?? node.updatedAt ?? now,
                                updatedAt: node.updatedAt ?? now,
                            }) as InsertThreadRowInput,
                        );
                        const created = this.s.getThread(id)!;
                        byExt.set(node.externalId, created);
                        changed.push(created);
                    }
                } else if (node.callId && live && !byCall.has(node.callId)) {
                    const created = this.insertUnboundInTx(
                        host,
                        live.activeTurnId ?? "native",
                        node.callId,
                        node.displayName || node.agentType || "subagent",
                        caps,
                        now,
                    );
                    byCall.set(node.callId, created);
                    changed.push(created);
                    this.scheduleBindTimeout(live, created.id);
                }
            }
            return {
                result: changed,
                skipPublish: changed.length === 0,
                payload: { hostThreadId, threads: changed },
            };
        });
        this.liveRegistry.syncKeepAwake();
    }

    ensureUnboundRow(live: LiveThread, turnId: string, callId: string, label: string): void {
        const host = this.s.getThread(live.threadId);
        if (!host || this.findUnboundByCall(live.threadId, callId)) return;
        const caps = {
            canInteract: Boolean(live.handle?.interactNativeSubagent),
            canInterrupt: Boolean(live.handle?.interruptNativeSubagent),
        };
        const created = this.s.commitTx("thread.created", () => {
            const row = this.insertUnboundInTx(host, turnId, callId, label, caps, this.s.nowIso());
            return { result: row, payload: { thread: row } };
        });
        this.scheduleBindTimeout(live, created.id);
        this.liveRegistry.syncKeepAwake();
    }

    startBindTimerForCall(live: LiveThread, callId: string): void {
        const row = this.findUnboundByCall(live.threadId, callId);
        if (row && !live.projectedBindTimers.has(row.id)) this.scheduleBindTimeout(live, row.id);
    }

    async interact(
        thread: Thread,
        input: { readonly message: string; readonly mode: InteractMode },
        ensureHostHandle: (hostThreadId: string) => Promise<HarnessHandle>,
    ): Promise<void> {
        if (thread.backing.kind !== "projected" || !thread.backing.externalId) {
            throw new Error(`Projected thread "${thread.id}" has no bound externalId`);
        }
        const hostHandle = await ensureHostHandle(thread.backing.hostThreadId);
        if (!hostHandle.interactNativeSubagent) {
            throw new Error(
                `Driver "${thread.driverKind}" does not support native subagent interaction`,
            );
        }
        await hostHandle.interactNativeSubagent(thread.backing.externalId, input);
    }

    private insertUnboundInTx(
        host: Thread,
        turnId: string,
        callId: string,
        label: string,
        caps: { readonly canInteract: boolean; readonly canInterrupt: boolean },
        now: string,
    ): Thread {
        const id = newId("thr");
        this.s.insertThreadRow({
            id,
            sessionId: host.sessionId,
            parentThreadId: host.id,
            segment: this.s.allocateUniqueChildSegment(host.sessionId, host.id, label),
            displayName: label,
            spawnedBy: { turnId, callId },
            role: "subagent",
            status: "running",
            backing: { kind: "projected", hostThreadId: host.id, capabilities: caps },
            driverInstanceId: host.driverInstanceId,
            driverKind: host.driverKind,
            activeSince: now,
            createdAt: now,
        });
        return this.s.getThread(id)!;
    }

    private scheduleBindTimeout(live: LiveThread, projectedThreadId: string): void {
        const timer = setTimeout(() => {
            live.projectedBindTimers.delete(projectedThreadId);
            const cur = this.s.getThread(projectedThreadId);
            if (!cur || cur.backing.kind !== "projected" || cur.backing.externalId) return;
            const now = this.s.nowIso();
            this.s.commitTx("thread.updated", () => {
                this.s.run(
                    `UPDATE threads
                     SET status = 'failed', active_since = NULL, active_tool = NULL,
                         elapsed_ms = ?, revision = ?, updated_at = ?
                     WHERE id = ? AND external_id IS NULL`,
                    settleElapsedMs(cur.elapsedMs, cur.activeSince, Date.parse(now)),
                    cur.revision + 1,
                    now,
                    projectedThreadId,
                );
                const updated = this.s.getThread(projectedThreadId)!;
                return { result: updated, payload: { thread: updated } };
            });
            this.liveRegistry.syncKeepAwake();
        }, this.bindTimeoutMs);
        timer.unref();
        live.setProjectedBindTimer(projectedThreadId, timer);
    }

    private findUnboundByCall(hostThreadId: string, callId: string): Thread | undefined {
        const host = this.s.getThread(hostThreadId);
        return host
            ? this.s
                  .listThreads(host.sessionId)
                  .find(
                      (t) =>
                          t.backing.kind === "projected" &&
                          t.backing.hostThreadId === hostThreadId &&
                          !t.backing.externalId &&
                          t.spawnedBy?.callId === callId,
                  )
            : undefined;
    }
}
