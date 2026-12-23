import type { TreeNodeKind } from "../client/Object.js";
import type { ControlPortContext, ControlPortStreamHandler } from "../control/server/Route.js";
import type { MessageStream } from "../transport/packet/Stream.js";
import type { JsonValue } from "../types/Json.js";
import { Errors } from "./Errors.js";

export type ControlObjectVisibility = "caller" | "context" | "owner" | "public";

export interface ControlObjectMethodDescriptor {
    readonly maintenanceWhenDisabled?: boolean;
    readonly mutating?: boolean;
    readonly name: string;
    readonly visibility: ControlObjectVisibility;
}

export interface ControlObjectHandleView {
    readonly ctxId?: string;
    readonly definitionId: string;
    readonly objectId: string;
    readonly path: string;
}

export interface ControlObjectInvocationContext {
    readonly portContext?: ControlPortContext;
    readonly signal: AbortSignal;
}

export type ControlObjectMethodHandler = (
    input: JsonValue | undefined,
    context: ControlObjectInvocationContext,
    handle: ControlObjectHandleView,
) => Promise<JsonValue | undefined> | JsonValue | undefined;

export interface ControlObjectMethodSpec {
    readonly handle: ControlObjectMethodHandler;
    readonly mutating?: boolean;
    readonly visibility?: ControlObjectVisibility;
}

export interface ControlObjectDefinitionSpec {
    readonly id: string;
    readonly kind: "context" | "control" | "instance-bundle";
    readonly methods: readonly ControlObjectMethodDescriptor[];
    readonly scope: "context" | "control" | "instance";
}

export type ControlObjectDispatchHandler = (
    handle: ControlObjectHandleView,
    method: string,
    input: JsonValue,
    context: ControlObjectInvocationContext,
) => Promise<JsonValue | undefined> | JsonValue | undefined;

export type ControlObjectStreamDispatchHandler = (
    handle: ControlObjectHandleView,
    stream: MessageStream,
    input: JsonValue,
    context: ControlObjectInvocationContext,
) => Promise<void> | void;

export interface ControlObjectExtraDefinition {
    readonly definition: ControlObjectDefinitionSpec;
    readonly handler: ControlObjectDispatchHandler;
    readonly streamHandler?: ControlObjectStreamDispatchHandler;
}

export interface ControlObjectSpec {
    readonly definition: ControlObjectDefinitionSpec;
    readonly extraDefinitions?: readonly ControlObjectExtraDefinition[];
    readonly handler: ControlObjectDispatchHandler;
    readonly nodeKind?: TreeNodeKind;
    readonly objectId: string;
    readonly subscribe?: ControlPortStreamHandler;
    readonly subscribePath?: string;
}

export const ControlObject = Object.freeze({
    ownerRead: (handle: ControlObjectMethodHandler): ControlObjectMethodSpec => ({
        handle,
        mutating: false,
        visibility: "owner",
    }),
    ownerWrite: (handle: ControlObjectMethodHandler): ControlObjectMethodSpec => ({
        handle,
        mutating: true,
        visibility: "owner",
    }),
    define(spec: {
        readonly definitionId?: string;
        readonly extraDefinitions?: readonly ControlObjectExtraDefinition[];
        readonly methods: Readonly<Record<string, ControlObjectMethodSpec>>;
        readonly nodeKind?: TreeNodeKind;
        readonly objectId: string;
        readonly subscribe?: ControlPortStreamHandler;
        readonly subscribePath?: string;
    }): ControlObjectSpec {
        const definitionId =
            spec.definitionId ??
            `control.${spec.objectId.replace(/^\/(?:control\/)?/u, "").replaceAll("/", ".")}`;
        const entries = Object.entries(spec.methods);
        const descriptors = entries.map(([name, m]) =>
            Object.freeze({
                ...(m.mutating === true ? { mutating: true } : {}),
                name,
                visibility: m.visibility ?? "owner",
            }),
        );
        const methodMap = new Map<string, ControlObjectMethodHandler>(
            entries.map(([name, m]) => [name, m.handle]),
        );
        return {
            definition: Object.freeze({
                id: definitionId,
                kind: "control",
                methods: Object.freeze(descriptors),
                scope: "control",
            }),
            ...(spec.extraDefinitions === undefined
                ? {}
                : { extraDefinitions: spec.extraDefinitions }),
            handler: (handle, method, input, context) => {
                const fn = methodMap.get(method);
                if (!fn)
                    throw Errors.invalidTarget(
                        `Method "${method}" is not available on "${handle.path}".`,
                    );
                return fn(input, context, handle);
            },
            ...(spec.nodeKind === undefined ? {} : { nodeKind: spec.nodeKind }),
            objectId: spec.objectId,
            ...(spec.subscribe === undefined ? {} : { subscribe: spec.subscribe }),
            ...(spec.subscribePath === undefined ? {} : { subscribePath: spec.subscribePath }),
        };
    },
});
