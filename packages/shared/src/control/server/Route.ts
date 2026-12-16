// Shared route-definition vocabulary used by provider-side host/port routing.
// Request and response semantics stay in the owning domain Contract.

import { controlErrorCodes } from "../../types/Error.js";
import { createRemoteError } from "../../transport/Error.js";

import type { ControlClientKind } from "./Model.js";
import type { JsonValue } from "../../types/Json.js";
import type { MessageStream } from "../../transport/packet/Stream.js";

export interface ControlPeerSubject {
    readonly id: string;
    readonly kind: string;
}

/**
 * Authenticated Owner channels that carry identical logical Owner authority
 * over Control (`/control/*`, `/contexts/*`, and all Instance trees).
 *
 * Host-local filesystem operations (host `workingDirectory`, local-path
 * extension installation) separately check `isLocalHostControlSubject()`.
 */
export type OwnerControlChannel =
    | "local-socket"
    | "web-session"
    | "bearer-token"
    | "oauth2"
    | "pair-code";

export function resolveOwnerControlChannel(
    subject?: ControlPeerSubject,
): OwnerControlChannel | undefined {
    switch (subject?.kind) {
        case "local-owner":
            return "local-socket";
        case "web-session":
            return "web-session";
        case "bearer":
            return "bearer-token";
        case "oauth2":
            return "oauth2";
        case "pair-code":
            return "pair-code";
        default:
            return undefined;
    }
}

export function isOwnerControlSubject(subject?: ControlPeerSubject): boolean {
    return resolveOwnerControlChannel(subject) !== undefined;
}

export function isLocalHostControlSubject(
    subject?: ControlPeerSubject,
): boolean {
    return subject?.kind === "local-owner";
}

export function requireOwnerControlSubject(
    context: Pick<ControlPortContext, "subject">,
    message = "Operation requires Owner authority under /control.",
    code: string = controlErrorCodes.ownerAccessDenied,
): OwnerControlChannel {
    const channel = resolveOwnerControlChannel(context.subject);
    if (channel !== undefined) return channel;
    throw createRemoteError({
        code,
        message,
        retryable: false,
    });
}

export interface ControlPortRequest {
    readonly id: string;
    readonly name: string;
    readonly payload?: JsonValue;
}

export interface ControlPortContext {
    readonly connectionId: string;
    readonly host: string;
    readonly peer: ControlClientKind;
    readonly sourceHost: string;
    readonly protocolVersion?: string;
    readonly requestId: string;
    readonly signal: AbortSignal;
    readonly subject?: ControlPeerSubject;
    afterReply(action: () => Promise<void> | void): void;
}

export interface ControlStreamMessage {
    readonly name: string;
    readonly payload?: JsonValue;
    readonly seq?: number;
}

export type ControlPortHandler = (
    request: ControlPortRequest,
    context: ControlPortContext,
) => JsonValue | undefined | Promise<JsonValue | undefined>;

export type ControlPortStreamHandler = (
    stream: MessageStream,
    request: ControlPortRequest,
    context: ControlPortContext,
) => Promise<void> | void;

export interface ControlPortDefinition {
    readonly name: string;
    readonly operations: readonly {
        readonly name: string;
        readonly handle: ControlPortHandler;
    }[];
    readonly streams?: readonly {
        readonly name: string;
        readonly handle: ControlPortStreamHandler;
    }[];
}

export interface ControlHostDefinition {
    readonly host: string;
    readonly ports: readonly ControlPortDefinition[];
}

export function mergeControlPorts(
    ...ports: readonly ControlPortDefinition[]
): ControlPortDefinition {
    const first = ports[0];
    if (first === undefined)
        throw new Error("Cannot merge an empty port list.");
    if (ports.some((port) => port.name !== first.name))
        throw new Error("Cannot merge ports with different names.");
    const operations = ports.flatMap((port) => port.operations);
    const streams = ports.flatMap((port) => port.streams ?? []);
    const names = new Set<string>();
    for (const operation of [...operations, ...streams]) {
        if (names.has(operation.name))
            throw new Error(
                `Duplicate ${first.name} operation: ${operation.name}`,
            );
        names.add(operation.name);
    }
    return {
        name: first.name,
        operations,
        ...(streams.length === 0 ? {} : { streams }),
    };
}

export function mergeControlPortsByName(
    ports: readonly ControlPortDefinition[],
): ControlPortDefinition[] {
    const groups = new Map<string, ControlPortDefinition[]>();
    for (const port of ports) {
        const group = groups.get(port.name) ?? [];
        group.push(port);
        groups.set(port.name, group);
    }
    return [...groups.values()].map((group) => mergeControlPorts(...group));
}

export function routeModule(
    name: string,
    operations: Record<string, ControlPortHandler>,
    streams: Record<string, ControlPortStreamHandler> = {},
): ControlPortDefinition {
    return {
        name,
        operations: Object.entries(operations).map(([operation, handle]) => ({
            name: operation,
            handle,
        })),
        ...(Object.keys(streams).length === 0
            ? {}
            : {
                  streams: Object.entries(streams).map(
                      ([operation, handle]) => ({
                          name: operation,
                          handle,
                      }),
                  ),
              }),
    };
}

export function requirePort<T>(port: T | undefined, message: string): T {
    if (port !== undefined) return port;
    throw createRemoteError({
        code: controlErrorCodes.methodNotFound,
        message,
        retryable: false,
    });
}
