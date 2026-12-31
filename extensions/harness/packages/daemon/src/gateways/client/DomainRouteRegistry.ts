import { ControlOfflineError } from "@portable-devshell/harness-bridge-devshell";
import type {
    JsonObject,
    JsonValue,
    RpcErrorShape,
    RpcMethodName,
    RpcResult,
} from "@portable-devshell/harness-contracts";

import { WorktreeOwnershipError } from "../../domains/workspace/Types.js";

export interface RpcCallContext {
    readonly signal: AbortSignal;
    readonly requestId?: string;
}

export type RpcRouteHandler<R = unknown> = (
    params: JsonObject,
    ctx: RpcCallContext,
) => Promise<R> | R;

export interface RpcRouteDefinition {
    readonly method: string;
    readonly mutating: boolean;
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
        opts?: { readonly mutating?: boolean },
    ): void;
    register(
        method: string,
        handler: RpcRouteHandler,
        opts: { readonly mutating?: boolean } = {},
    ): void {
        const key = method.trim();
        if (!key) throw new Error("RPC method name must not be empty");
        this.routes.set(key, { method: key, mutating: opts.mutating ?? false, handler });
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
