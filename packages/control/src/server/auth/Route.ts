import type { McpOAuthApprovalService } from "@portable-devshell/mcp";
import {
    ControlObject,
    Errors,
    Input,
    controlErrorCodes,
    requirePort,
    type AuthExplainRequest,
    type AuthExplainResult,
    type ControlObjectSpec,
    type ControlPortContext,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../../context/Api.js";
import type {
    AuthDecision,
    AuthDecisionLayer,
    EffectiveSpace,
    ObjectCoreRuntime,
    Principal,
} from "../../object/Api.js";
import {
    ObjectError,
    downgradeOwnerPrincipal,
    ownerPrincipalFromControlSubject,
    statelessContextIdForInstance,
} from "../../object/Public.js";

interface ResolvedDowngradeSpace {
    readonly ctxId: string;
    readonly entryInstanceId: string;
    readonly entryInstanceName: string;
    readonly space: Extract<EffectiveSpace, { kind: "context" }>;
    readonly stateless: boolean;
}
interface ResolveDowngradeSpaceOptions {
    readonly contexts?: Pick<ContextApi, "registry">;
    readonly objectCore: ObjectCoreRuntime;
    readonly resolveContextEntryInstance?: (ctxId: string) => string | undefined;
}

export interface AuthAdminPorts {
    listOAuthClients?(): Promise<JsonValue> | JsonValue;
    listOAuthGrants?(): Promise<JsonValue> | JsonValue;
    listPairCodes?(): Promise<JsonValue> | JsonValue;
    listSessions?(): Promise<JsonValue> | JsonValue;
    revokeOAuthGrant?(grantId: string): Promise<boolean> | boolean;
    revokePairCode?(codeId: string): Promise<boolean> | boolean;
    revokeSession?(sessionId: string): Promise<boolean> | boolean;
}

export function createAuthControlObject(options: {
    admin?: AuthAdminPorts;
    approvals(): McpOAuthApprovalService | undefined;
    contexts?: Pick<ContextApi, "registry">;
    objectCore?: ObjectCoreRuntime;
    resolveContextEntryInstance?(ctxId: string): string | undefined;
    status(): JsonValue;
}): ControlObjectSpec {
    const approvals = () =>
        requirePort(options.approvals(), "MCP OAuth approvals are not available.");
    return ControlObject.define({
        objectId: "/control/auth",
        methods: {
            decideApproval: ControlObject.ownerWrite(
                async (input, ctx) =>
                    (await approvals().decide(
                        readMcpApprovalId(input),
                        readMcpApprovalDecision(input),
                        ctx.portContext?.peer ?? "cli",
                    )) as never,
            ),
            explain: ControlObject.ownerRead((input, ctx) => {
                const owner = ownerPrincipalFromControlSubject(ctx.portContext?.subject);
                if (!owner)
                    throw Errors.remote(
                        controlErrorCodes.ownerAccessDenied,
                        "auth.explain requires Owner authority.",
                    );
                const core = requirePort(
                    options.objectCore,
                    "Object authorization core is not available.",
                );
                const parsed = readAuthExplainInput(input);
                const principal =
                    !parsed.as || parsed.as === "root"
                        ? owner
                        : downgradeOwnerPrincipal(
                              owner,
                              resolveDowngradeSpace(parsed.as, {
                                  contexts: options.contexts,
                                  objectCore: core,
                                  resolveContextEntryInstance: options.resolveContextEntryInstance,
                              }).space,
                          );
                const trace: string[] = [];
                const d = core.dispatcher.explain(principal, parsed.path, parsed.method, trace);
                const res: AuthExplainResult = {
                    actor: principal.actor,
                    allowed: d.allowed,
                    ...(d.code ? { code: d.code } : {}),
                    effectiveSpace: principal.effectiveSpace,
                    layer: d.layer,
                    method: d.method ?? parsed.method,
                    path: d.path ?? parsed.path,
                    reason: d.reason,
                    ...(d.targetUuid ? { targetUuid: d.targetUuid } : {}),
                    trace,
                };
                return res as unknown as JsonValue;
            }),
            listApprovals: ControlObject.ownerRead(async () => (await approvals().list()) as never),
            listOAuthClients: ControlObject.ownerRead(async () =>
                options.admin?.listOAuthClients === undefined
                    ? []
                    : await options.admin.listOAuthClients(),
            ),
            listOAuthGrants: ControlObject.ownerRead(async () =>
                options.admin?.listOAuthGrants === undefined
                    ? []
                    : await options.admin.listOAuthGrants(),
            ),
            listPairCodes: ControlObject.ownerRead(async () =>
                options.admin?.listPairCodes === undefined
                    ? []
                    : await options.admin.listPairCodes(),
            ),
            listSessions: ControlObject.ownerRead(async () =>
                options.admin?.listSessions === undefined ? [] : await options.admin.listSessions(),
            ),
            revokeOAuthGrant: ControlObject.ownerWrite(async (input) => {
                const rec = Input.record(input, "auth.revokeOAuthGrant");
                const grantId = Input.string(rec.grantId ?? rec.id, "grantId", { trim: true });
                const revoked =
                    options.admin?.revokeOAuthGrant === undefined
                        ? false
                        : await options.admin.revokeOAuthGrant(grantId);
                return { grantId, revoked };
            }),
            revokePairCode: ControlObject.ownerWrite(async (input) => {
                const rec = Input.record(input, "auth.revokePairCode");
                const codeId = Input.string(rec.id ?? rec.codeId, "id", { trim: true });
                const revoked =
                    options.admin?.revokePairCode === undefined
                        ? false
                        : await options.admin.revokePairCode(codeId);
                return { id: codeId, revoked };
            }),
            revokeSession: ControlObject.ownerWrite(async (input) => {
                const rec = Input.record(input, "auth.revokeSession");
                const sessionId = Input.string(rec.id ?? rec.sessionId, "id", { trim: true });
                const revoked =
                    options.admin?.revokeSession === undefined
                        ? false
                        : await options.admin.revokeSession(sessionId);
                return { id: sessionId, revoked };
            }),
            status: ControlObject.ownerRead(() => options.status()),
        },
    });
}

export function resolveDowngradeSpace(
    asSpace: string,
    options: ResolveDowngradeSpaceOptions,
): ResolvedDowngradeSpace {
    const spec = asSpace.trim();
    if (!spec || spec === "root")
        throw Errors.invalidTarget(`Invalid downgrade space selector "${asSpace}".`);
    const core = options.objectCore;
    const mk = (
        ctxId: string,
        entryInstanceId: string,
        entryInstanceName: string,
        stateless: boolean,
    ): ResolvedDowngradeSpace => ({
        ctxId,
        entryInstanceId,
        entryInstanceName,
        stateless,
        space: Object.freeze({
            ctxId,
            entryInstanceId,
            entryInstanceName,
            kind: "context",
            ...(stateless ? { stateless: true } : {}),
        }),
    });
    if (spec.startsWith("instance:") || spec.startsWith("stateless:")) {
        const key = spec.slice(spec.indexOf(":") + 1).trim();
        if (!key) throw Errors.invalidTarget(`Invalid instance space selector "${spec}".`);
        const inst = core.registry.getInstanceByName(key) ?? core.registry.getInstanceById(key);
        if (!inst)
            throw Errors.remote(
                controlErrorCodes.instanceNotFound,
                `Instance "${key}" was not found.`,
            );
        return mk(statelessContextIdForInstance(inst.id), inst.id, inst.name, true);
    }
    const ctxId = (spec.startsWith("ctx:") ? spec.slice(4) : spec).trim();
    if (!ctxId) throw Errors.invalidTarget(`Invalid context space selector "${spec}".`);
    options.contexts?.registry.syncObjectRegistry?.();
    const ctx = core.registry.getContext(ctxId);
    if (ctx) {
        if (ctx.status !== "active")
            throw Errors.invalidTarget(
                `Context "${ctxId}" is ${ctx.status} and cannot be entered.`,
            );
        const entry = core.registry.getInstanceById(ctx.entryInstanceId);
        if (!entry)
            throw Errors.remote(
                controlErrorCodes.instanceNotFound,
                `Entry instance for context "${ctxId}" was not found.`,
            );
        return mk(ctx.ctxId, ctx.entryInstanceId, entry.name, ctx.stateless);
    }
    const entryName =
        options.contexts?.registry.getEntryInstance?.(ctxId) ??
        options.resolveContextEntryInstance?.(ctxId);
    const entry = entryName ? core.registry.getInstanceByName(entryName) : undefined;
    if (entry) return mk(ctxId, entry.id, entry.name, false);
    throw Errors.invalidTarget(`Context "${ctxId}" was not found.`);
}

export function resolveDowngradedOwnerSpace(
    asSpace: string,
    context: ControlPortContext,
    options: Omit<ResolveDowngradeSpaceOptions, "objectCore"> & {
        readonly objectCore?: ObjectCoreRuntime;
    },
    auditPath: string,
    method: string,
    denyCode: string,
) {
    const owner = ownerPrincipalFromControlSubject(context.subject);
    if (!owner) {
        const reason = `${auditPath === "/control/code" ? "Code Mode" : "CLI"} --as downgrade requires Owner authority.`;
        options.objectCore?.dispatcher.recordAudit(
            fallbackAuditPrincipal(context),
            auditPath,
            method,
            {
                allowed: false,
                code: "object.permissionDenied",
                layer: "space",
                method,
                path: auditPath,
                reason,
            },
        );
        throw Errors.remote(controlErrorCodes.ownerAccessDenied, reason);
    }
    const core = requirePort(options.objectCore, "Object authorization core is not available.");
    let resolved: ResolvedDowngradeSpace;
    try {
        resolved = resolveDowngradeSpace(asSpace, { ...options, objectCore: core });
    } catch (error) {
        recordErrorAudit(core, owner, auditPath, method, error);
        throw error;
    }
    const principal = downgradeOwnerPrincipal(owner, resolved.space);
    const view = core.projection.project(resolved.space);
    if (!view.contextActive) {
        const reason = `Context space "${asSpace}" is inactive or unavailable.`;
        const entryPath = `/instances/${resolved.entryInstanceName}/${auditPath.replace(/^\/control\//u, "")}`;
        core.dispatcher.recordAudit(principal, entryPath, method, {
            allowed: false,
            code: "object.notFound",
            layer: "space",
            method,
            path: entryPath,
            reason,
        });
        throw Errors.remote(denyCode, reason);
    }
    return { core, principal, resolved, view };
}

export const fallbackAuditPrincipal = (ctx: {
    readonly requestId: string;
    readonly sourceHost: string;
    readonly subject?: { readonly id: string };
}): Principal => ({
    actor: { kind: "system", subjectId: ctx.subject?.id ?? ctx.sourceHost },
    audience: "human",
    effectiveSpace: { kind: "root" },
    requestId: ctx.requestId,
});

const DENY_MSG_RE =
    /requires (?:local )?owner authority|restricted to the (?:native )?local owner|not authorized|cannot override ctxid|cannot target the control "host"|method .* is unavailable|unknown (?:method|.* subcommand)|is disabled|is unavailable|is not available|is not accessible|is masked|security\.remote|permission denied|access denied|is not mounted|cannot exceed/iu;
const DENY_CODES = new Set<string>([
    controlErrorCodes.ownerAccessDenied,
    controlErrorCodes.cliAccessDenied,
    controlErrorCodes.codeAccessDenied,
    controlErrorCodes.debugAccessDenied,
    controlErrorCodes.invalidTarget,
    controlErrorCodes.instanceNotFound,
]);

function classifyAuditDenyError(
    error: unknown,
    path: string,
    method: string,
    targetUuid?: string,
): AuthDecision | undefined {
    const extra = targetUuid === undefined ? {} : { targetUuid };
    if (error instanceof ObjectError)
        return {
            allowed: false,
            code: error.code,
            layer: error.layer,
            method,
            path,
            reason: error.message,
            ...extra,
        };
    const code = Errors.code(error);
    const msg = Errors.message(error);
    if (
        (code !== undefined &&
            (DENY_CODES.has(code) ||
                /(?:access|permission)denied|forbidden|unauthorized/iu.test(code))) ||
        DENY_MSG_RE.test(msg)
    ) {
        const layer: AuthDecisionLayer = /masked/iu.test(msg)
            ? "mask"
            : /security\.remote|not accessible|cannot exceed/iu.test(msg)
              ? "remote-acl"
              : /cannot target the control "host"|cannot override ctxid|inactive|downgrade requires/iu.test(
                      msg,
                  )
                ? "space"
                : /unknown (?:method|.* subcommand)|requires (?:local )?owner authority|restricted to the (?:native )?local owner|not authorized|permission denied|access denied|is not mounted|method .* is unavailable/iu.test(
                        msg,
                    ) || code === controlErrorCodes.ownerAccessDenied
                  ? "visibility"
                  : /is disabled|is unavailable|is not available/iu.test(msg)
                    ? "status"
                    : "visibility";
        return {
            allowed: false,
            code: "object.notFound",
            layer,
            method,
            path,
            reason: msg,
            ...extra,
        };
    }
    return undefined;
}

export function recordAllowAudit(
    objectCore: ObjectCoreRuntime | undefined,
    principal: Principal,
    path: string,
    method: string,
    targetUuid?: string,
): void {
    if (!objectCore) return;
    objectCore.dispatcher.recordAudit(principal, path, method, {
        allowed: true,
        layer: "allowed",
        method,
        path,
        reason: "Authorized.",
        ...(targetUuid === undefined ? {} : { targetUuid }),
    });
}

export function recordErrorAudit(
    objectCore: ObjectCoreRuntime | undefined,
    principal: Principal,
    path: string,
    method: string,
    error: unknown,
    targetUuid?: string,
): AuthDecision | undefined {
    const denied = classifyAuditDenyError(error, path, method, targetUuid);
    if (denied && objectCore) objectCore.dispatcher.recordAudit(principal, path, method, denied);
    return denied;
}

export const requireCli = (
    ctx: ControlPortContext,
    code: string,
    msg: string,
    audit?: {
        readonly method: string;
        readonly objectCore?: ObjectCoreRuntime | undefined;
        readonly path: string;
    },
): void => {
    if (ctx.peer === "cli") return;
    const error = Errors.remote(code, msg);
    if (audit?.objectCore !== undefined)
        recordErrorAudit(
            audit.objectCore,
            ownerPrincipalFromControlSubject(ctx.subject) ?? fallbackAuditPrincipal(ctx),
            audit.path,
            audit.method,
            error,
        );
    throw error;
};

function readAuthExplainInput(payload?: JsonValue): AuthExplainRequest {
    if (!Input.isRecord(payload)) {
        throw Errors.invalidTarget("auth.explain requires { path, method }.");
    }
    const path = typeof payload.path === "string" ? payload.path.trim() : "";
    const method = typeof payload.method === "string" ? payload.method.trim() : "";
    if (path.length === 0 || method.length === 0) {
        throw Errors.invalidTarget("auth.explain requires non-empty path and method.");
    }
    if (payload.as !== undefined) {
        if (typeof payload.as !== "string" || payload.as.trim().length === 0) {
            throw Errors.invalidTarget(
                "auth.explain optional 'as' target must be a non-empty string.",
            );
        }
        return { as: payload.as.trim(), method, path };
    }
    return { method, path };
}

export function readMcpApprovalId(payload?: JsonValue): string {
    if (
        !Input.isRecord(payload) ||
        typeof payload.approvalId !== "string" ||
        payload.approvalId.length === 0
    ) {
        throw Errors.invalidTarget("mcp.decideApproval requires approvalId.");
    }
    return payload.approvalId;
}

export function readMcpApprovalDecision(payload?: JsonValue): "approve" | "deny" {
    if (
        !Input.isRecord(payload) ||
        (payload.decision !== "approve" && payload.decision !== "deny")
    ) {
        throw Errors.invalidTarget("mcp.decideApproval requires decision approve or deny.");
    }
    return payload.decision;
}
