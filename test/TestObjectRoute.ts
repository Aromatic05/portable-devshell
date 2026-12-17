import {
    routeModule,
    type ControlPortContext,
    type ControlPortDefinition,
    type ControlPortStreamHandler,
    type JsonValue,
} from "@portable-devshell/shared";

export type MockObjectHandler = (
    input: JsonValue | undefined,
    context: ControlPortContext,
) => Promise<unknown> | unknown;

export interface MockControlObjectLike {
    readonly definition: { readonly id: string };
    readonly handler: (
        handle: { readonly definitionId: string; readonly objectId: string; readonly path: string },
        method: string,
        input: JsonValue,
        context: { readonly portContext?: ControlPortContext; readonly signal: AbortSignal },
    ) => Promise<JsonValue | undefined> | JsonValue | undefined;
    readonly objectId: string;
}

export function createMockObjectPort(
    handlers: Readonly<Record<string, MockObjectHandler>>,
    options?: {
        readonly objects?: Readonly<Record<string, MockControlObjectLike>>;
        readonly ports?: Readonly<Record<string, ControlPortDefinition>>;
        readonly subscribe?: ControlPortStreamHandler;
    },
): ControlPortDefinition {
    return routeModule(
        "object",
        {
            invoke: async (incoming, context) => {
                const { input, method, path } = (incoming.payload ?? {}) as {
                    input?: JsonValue;
                    method: string;
                    path: string;
                };
                const objectSpec = options?.objects?.[path];
                if (objectSpec) {
                    return (await objectSpec.handler(
                        { definitionId: objectSpec.definition.id, objectId: objectSpec.objectId, path },
                        method,
                        input ?? null,
                        { portContext: context, signal: context.signal },
                    )) ?? null;
                }
                const delegate = options?.ports?.[path];
                if (delegate) {
                    const op = delegate.operations.find((entry) => entry.name === method);
                    if (!op) throw new Error(`Unexpected object invoke: ${path}:${method}`);
                    return (await op.handle({ id: incoming.id, name: method, payload: input ?? null }, context)) ?? null;
                }
                const handler = handlers[`${path}:${method}`];
                if (!handler) throw new Error(`Unexpected object invoke: ${path}:${method}`);
                return ((await handler(input, context)) ?? null) as JsonValue;
            },
        },
        options?.subscribe ? { subscribe: options.subscribe } : undefined,
    );
}
