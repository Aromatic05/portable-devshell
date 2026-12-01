import type { JsonValue } from "@portable-devshell/shared";

import {
    defineMethod,
    defineNamespace,
    requirePort,
} from "./Builder.js";

export const CONTEXT_NAMESPACE = defineNamespace({
    available: ({ options }) => options.contexts !== undefined,
    id: "context",
    methods: [
        defineMethod({
            audiences: ["native"],
            example: "await devshell.context.list()",
            handler: async (input, _context, deps) => {
                const contexts = requirePort(
                    deps.options.contexts,
                    "Context registry",
                );
                const query = {
                    ...(typeof input.instance === "string"
                        ? { instance: input.instance }
                        : {}),
                    ...(typeof input.status === "string"
                        ? { status: input.status as never }
                        : {}),
                };
                return (await contexts.registry.list(
                    query,
                )) as unknown as JsonValue;
            },
            inputSchema: {
                additionalProperties: false,
                properties: {
                    instance: { type: "string" },
                    status: { type: "string" },
                },
                type: "object",
            },
            name: "list",
            summary: "List active and recent Agent contexts.",
        }),
    ],
    scopeLevel: "control",
    summary: "Control Context observation.",
});
