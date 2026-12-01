import { toConfigView, type JsonValue } from "@portable-devshell/shared";

import {
    defineMethod,
    defineNamespace,
    requirePort,
} from "./Builder.js";

export const CONFIG_NAMESPACE = defineNamespace({
    available: ({ options }) => options.config !== undefined,
    id: "config",
    methods: [
        defineMethod({
            audiences: ["native"],
            example: "await devshell.config.get()",
            handler: (_input, _context, deps) => {
                const read = requirePort(deps.options.config, "Control config");
                return toConfigView(read()) as unknown as JsonValue;
            },
            inputSchema: {
                additionalProperties: false,
                properties: {},
                type: "object",
            },
            name: "get",
            summary: "Read the redacted Control configuration view.",
        }),
    ],
    scopeLevel: "control",
    summary: "Control configuration inspection.",
});
