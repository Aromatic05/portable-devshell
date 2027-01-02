import { ControlOfflineError } from "@portable-devshell/harness-bridge-devshell";
import type {
    JsonObject,
    JsonValue,
    RpcErrorShape,
    RpcMethodName,
    RpcResult,
} from "@portable-devshell/harness-contracts";

import { WorktreeOwnershipError } from "../../domains/workspace/Types.js";

export type RpcScope = "read" | "operate" | "admin";

const RPC_SCOPE_RANK: Readonly<Record<RpcScope, number>> = {
    read: 0,
    operate: 1,
    admin: 2,
};

const ADMIN_EXACT_METHODS = new Set(["projects.delete", "workspace.trustHook"]);
const ADMIN_MUTATING_DOMAINS = new Set([
    "providers",
    "settings",
    "permissions",
    "channels",
    "automation",
]);
const READ_DOMAINS = new Set(["sync", "search", "export", "prompts"]);
const READ_ACTION_RE =
    /^(?:list|get|read|search|preview|gitStatus|gitDiff|gitBranches|transcript|activity)/u;

export function hasRequiredScope(actual: RpcScope, required: RpcScope): boolean {
    return RPC_SCOPE_RANK[actual] >= RPC_SCOPE_RANK[required];
}

export function inferRpcScope(method: string, mutating?: boolean): RpcScope {
    if (ADMIN_EXACT_METHODS.has(method)) return "admin";
    const dot = method.indexOf(".");
    const domain = dot === -1 ? method : method.slice(0, dot);
    const action = dot === -1 ? "" : method.slice(dot + 1);
    if (domain === "providers" && action.startsWith("auth")) return "admin";
    if (ADMIN_MUTATING_DOMAINS.has(domain)) {
        return mutating === false || (mutating === undefined && READ_ACTION_RE.test(action))
            ? "read"
            : "admin";
    }
    if (mutating === true) return "operate";
    if (mutating === false) return "read";
    if (READ_DOMAINS.has(domain) || READ_ACTION_RE.test(action)) return "read";
    return "operate";
}

export interface RpcCallContext {
    readonly signal: AbortSignal;
    readonly requestId?: string;
    readonly scope?: RpcScope;
}

export type RpcRouteHandler<R = unknown> = (
    params: JsonObject,
    ctx: RpcCallContext,
) => Promise<R> | R;

export interface RpcRouteDefinition {
    readonly method: string;
    readonly mutating: boolean;
    readonly scope: RpcScope;
    readonly handler: RpcRouteHandler;
}

export class RpcRouteError extends Error {
    readonly code: string;
    readonly status: number;
    readonly details?: JsonValue;

    constructor(code: string, message: string, status = 400, details?: JsonValue) {
        super(message);
        this.name = "RpcRouteError";
        this.code = code;
        this.status = status;
        if (details !== undefined) this.details = details;
    }

    toShape(): RpcErrorShape {
        return {
            code: this.code,
            message: this.message,
            ...(this.details !== undefined ? { details: this.details } : {}),
        };
    }
}

export function toRpcErrorShape(error: unknown): {
    readonly status: number;
    readonly error: RpcErrorShape;
} {
    if (error instanceof RpcRouteError) return { status: error.status, error: error.toShape() };
    if (error instanceof ControlOfflineError) {
        return { status: 503, error: { code: "control.offline", message: error.message } };
    }
    if (error instanceof WorktreeOwnershipError) {
        return {
            status: 409,
            error: { code: error.code, message: error.message, details: { reason: error.reason } },
        };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/\bnot found\b/iu.test(message)) {
        return { status: 404, error: { code: "rpc.not_found", message } };
    }
    if (/\bmust not be empty\b|\brequired\b|\binvalid\b/iu.test(message)) {
        return { status: 400, error: { code: "rpc.invalid_params", message } };
    }
    return { status: 500, error: { code: "rpc.internal", message } };
}

/** Lightweight `<domain>.<method>` JSON-RPC dispatcher with drain protection (R32). */
export class DomainRouteRegistry {
    private readonly routes = new Map<string, RpcRouteDefinition>();
    private draining = false;

    setDraining(draining: boolean): void {
        this.draining = draining;
    }

    isDraining(): boolean {
        return this.draining;
    }

    register<M extends RpcMethodName>(
        method: M,
        handler: RpcRouteHandler<RpcResult<M>>,
        opts?: { readonly mutating?: boolean; readonly scope?: RpcScope },
    ): void;
    register(
        method: string,
        handler: RpcRouteHandler,
        opts: { readonly mutating?: boolean; readonly scope?: RpcScope } = {},
    ): void {
        const key = method.trim();
        if (!key) throw new Error("RPC method name must not be empty");
        const scope = opts.scope ?? inferRpcScope(key, opts.mutating);
        this.routes.set(key, { method: key, mutating: opts.mutating ?? false, scope, handler });
    }

    getRouteScope(method: string): RpcScope {
        return this.routes.get(method)?.scope ?? inferRpcScope(method);
    }

    has(method: string): boolean {
        return this.routes.has(method);
    }

    listMethods(): string[] {
        return Array.from(this.routes.keys()).sort();
    }

    async dispatch(
        method: string,
        rawParams: unknown,
        ctx: RpcCallContext,
    ): Promise<JsonValue | undefined> {
        const route = this.routes.get(method);
        if (!route) {
            throw new RpcRouteError("rpc.method_not_found", `Unknown RPC method "${method}"`, 404);
        }
        if (ctx.scope !== undefined && !hasRequiredScope(ctx.scope, route.scope)) {
            throw new RpcRouteError(
                "auth.forbidden",
                `Forbidden: insufficient scope "${ctx.scope}" for "${method}" (requires "${route.scope}")`,
                403,
                { scope: ctx.scope, requiredScope: route.scope },
            );
        }
        if (this.draining && route.mutating) {
            throw new RpcRouteError(
                "daemon.draining",
                `Daemon is draining and rejecting mutating method "${method}"`,
                503,
            );
        }
        let params: JsonObject;
        if (rawParams === undefined || rawParams === null) {
            params = {};
        } else if (typeof rawParams === "object" && !Array.isArray(rawParams)) {
            params = rawParams as JsonObject;
        } else {
            throw new RpcRouteError("rpc.invalid_params", "RPC params must be a JSON object", 400);
        }
        return (await route.handler(params, ctx)) as JsonValue | undefined;
    }
}
