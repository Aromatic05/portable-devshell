import type { JsonValue } from "@portable-devshell/shared";

import {
    defineMethod,
    defineNamespace,
    requirePort,
    requireString,
} from "./Builder.js";

const ID_REQUIRED_SCHEMA: JsonValue = {
    additionalProperties: false,
    properties: { id: { type: "string" } },
    required: ["id"],
    type: "object",
};

export const EXTENSION_NAMESPACE = defineNamespace({
    available: ({ options }) => options.extensionControl !== undefined,
    id: "extension",
    methods: [
        defineMethod({
            audiences: ["native"],
            example: "await devshell.extension.list()",
            handler: async (_input, _context, deps) => {
                const control = requirePort(
                    deps.options.extensionControl,
                    "Extension control",
                );
                return (await control.list()) as unknown as JsonValue;
            },
            inputSchema: {
                additionalProperties: false,
                properties: {},
                type: "object",
            },
            name: "list",
            summary: "List installed Control extensions and their runtime state.",
        }),
        defineMethod({
            audiences: ["native"],
            example: 'await devshell.extension.inspect({ id: "artifact" })',
            handler: async (input, _context, deps) => {
                const control = requirePort(
                    deps.options.extensionControl,
                    "Extension control",
                );
                const id = requireString(input, "id");
                const listed = await control.list();
                const found = listed.find((entry) => entry.id === id);
                if (found === undefined) {
                    throw new Error(`Extension ${id} is not installed.`);
                }
                return found as unknown as JsonValue;
            },
            inputSchema: ID_REQUIRED_SCHEMA,
            name: "inspect",
            summary: "Inspect one installed extension by id.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const control = requirePort(
                    deps.options.extensionControl,
                    "Extension control",
                );
                const id = requireString(input, "id");
                await control.enable(id);
                return { enabled: true, id };
            },
            inputSchema: ID_REQUIRED_SCHEMA,
            name: "enable",
            requireLocalOwner: true,
            summary: "Enable an installed extension.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const control = requirePort(
                    deps.options.extensionControl,
                    "Extension control",
                );
                const id = requireString(input, "id");
                const cascade =
                    typeof input === "object" &&
                    input !== null &&
                    !Array.isArray(input) &&
                    (input as { cascade?: unknown }).cascade === true;
                await control.disable(id, cascade ? { cascade: true } : undefined);
                return { enabled: false, id };
            },
            inputSchema: {
                additionalProperties: false,
                properties: {
                    cascade: { type: "boolean" },
                    id: { type: "string" },
                },
                required: ["id"],
                type: "object",
            },
            name: "disable",
            requireLocalOwner: true,
            summary: "Disable an installed extension.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const control = requirePort(
                    deps.options.extensionControl,
                    "Extension control",
                );
                const id = requireString(input, "id");
                await control.reload(id);
                return { id, reloaded: true };
            },
            inputSchema: ID_REQUIRED_SCHEMA,
            name: "reload",
            requireLocalOwner: true,
            summary: "Reload an active extension generation.",
        }),
    ],
    scopeLevel: "control",
    summary: "Control extension lifecycle management.",
});
