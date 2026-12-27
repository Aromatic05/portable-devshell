import {
    resolveEffectiveAllowedInstances as resolveBridgeAllowedInstances,
    type BridgeToolSurface,
} from "@portable-devshell/harness-bridge-devshell";
import { parseAgentPath } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import type { BridgeScopeGrant } from "../bridge/ToolCatalog.js";
import { threadScope, type OrchestratorRuntime } from "./Queues.js";
export const resolveExposureMode = (
    kind: C.DriverKind,
    mode: C.ToolDiscoveryMode,
): C.McpToolExposureMode => (mode === "eager" || kind === "claude" ? "eager" : "deferred-proxy");
export function resolveEffectiveAllowedInstances(
    project: C.ProjectRecord | undefined,
    primary: string,
    boundaryAllowed?: readonly string[],
): readonly string[] | undefined {
    const projLevel = project?.attachedEnvironments
        ? resolveBridgeAllowedInstances(
              project.allowedInstances,
              project.attachedEnvironments,
              primary.trim() || "local",
          )
        : project?.allowedInstances
          ? [...project.allowedInstances]
          : undefined;
    if (!boundaryAllowed) return projLevel;
    if (!projLevel) return [...boundaryAllowed];
    const allowed = new Set(projLevel.map((s) => s.trim()).filter(Boolean));
    return [...new Set(boundaryAllowed.map((s) => s.trim()).filter((s) => s && allowed.has(s)))];
}
export function getEffectivePermissionPolicy(
    rt: OrchestratorRuntime,
    thread: C.ThreadRecord,
): C.EffectivePermissionPolicy {
    const gs = rt.store.getGlobalSettings();
    const proj = rt.store.getProject(thread.projectId);
    const drv = rt.store.getDriverConfig(thread.driverInstanceId);
    const depth = Math.max(0, parseAgentPath(thread.path).segments.length - 1);
    const approvalProfile: C.ApprovalProfile =
        thread.approvalProfile ??
        proj?.defaultApprovalProfile ??
        drv?.defaultApprovalProfile ??
        gs.defaultApprovalProfile;
    const baseExec: C.ExecutionMode =
        thread.executionMode ??
        proj?.defaultExecutionMode ??
        drv?.defaultExecutionMode ??
        gs.defaultExecutionMode;
    const allowedInstances = resolveEffectiveAllowedInstances(
        proj,
        thread.target.instance,
        thread.capabilityBoundary?.allowedInstances,
    );
    const def = compactObj({
        executionMode: baseExec,
        workspaceScope: thread.target.worktree ? "worktree-only" : "project-root",
        canSpawn: depth < rt.maxAgentDepth,
        maxDepth: Math.max(0, rt.maxAgentDepth - depth),
        maxAutoWakeups: rt.maxAutoWakeups,
        allowedInstances,
    }) as C.CapabilityBoundary;
    const cb = thread.capabilityBoundary;
    const boundary: C.CapabilityBoundary = cb
        ? (compactObj({
              ...def,
              ...cb,
              allowedInstances,
              executionMode:
                  baseExec === "devshell-strict" || cb.executionMode === "devshell-strict"
                      ? "devshell-strict"
                      : baseExec === "devshell-disabled" || cb.executionMode === "devshell-disabled"
                        ? "devshell-disabled"
                        : cb.executionMode,
          }) as C.CapabilityBoundary)
        : def;
    return {
        approvalProfile,
        boundary,
        rules: rt.store.listEffectivePermissionRules(thread.projectId, thread.id),
    };
}
export function buildScopeGrant(
    rt: OrchestratorRuntime,
    thread: C.ThreadRecord,
    policy: C.EffectivePermissionPolicy,
    opts: {
        driverKind?: C.DriverKind;
        primaryInstance?: string;
        isLocalHost?: boolean;
        allowedInstances?: readonly string[];
        toolSurface?: BridgeToolSurface;
    } = {},
): BridgeScopeGrant {
    const gs = rt.store.getGlobalSettings();
    const kind = opts.driverKind ?? thread.driverKind;
    const depth = Math.max(0, parseAgentPath(thread.path).segments.length - 1);
    return compactObj({
        threadId: thread.id,
        sid: thread.sid,
        selfPath: thread.path,
        projectId: thread.projectId,
        driverKind: kind,
        executionMode: policy.boundary.executionMode,
        exposureMode: resolveExposureMode(kind, gs.toolDiscoveryMode),
        enableProgrammaticToolCalling: gs.enableProgrammaticToolCalling === true,
        approvalProfile: policy.approvalProfile,
        policy,
        workspacePath: thread.target.worktree?.path ?? thread.target.path,
        primaryInstance: opts.primaryInstance ?? (thread.target.instance.trim() || "local"),
        maxDepth: depth + policy.boundary.maxDepth,
        currentDepth: depth,
        canSpawn: policy.boundary.canSpawn && policy.boundary.maxDepth > 0,
        parentThreadId: thread.parentThreadId,
        parentPath: thread.parentPath,
        isLocalHost: opts.isLocalHost,
        allowedInstances: opts.allowedInstances ?? policy.boundary.allowedInstances,
        toolSurface: opts.toolSurface,
    }) as BridgeScopeGrant;
}
export function emitPerms(
    rt: OrchestratorRuntime,
    t: C.ThreadRecord,
    extra?: {
        approvalProfile?: C.ApprovalProfile;
        boundary?: C.CapabilityBoundary;
        rules?: readonly C.PermissionRule[];
    },
): void {
    rt.emit(
        {
            type: "permissions.updated",
            projectId: t.projectId,
            sid: t.sid,
            threadId: t.id,
            rules: [...(extra?.rules ?? rt.store.listEffectivePermissionRules(t.projectId, t.id))],
            ...compactObj({ approvalProfile: extra?.approvalProfile, boundary: extra?.boundary }),
        },
        threadScope(t),
    );
}
export function emitPermissionsForRule(
    rt: OrchestratorRuntime,
    projectId?: string,
    threadId?: string,
): void {
    if (threadId) {
        const th = rt.store.getThread(threadId);
        if (th) emitPerms(rt, th);
        return;
    }
    if (projectId) {
        rt.emit(
            {
                type: "permissions.updated",
                projectId,
                rules: rt.store.listPermissionRules({ scope: "project", projectId }),
            },
            { projectId },
        );
        for (const t of rt.store.listThreads({ projectId })) emitPerms(rt, t);
    }
}
