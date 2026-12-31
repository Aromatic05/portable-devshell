import type { JsonObject, JsonValue } from "./Primitives.js";

export const UI_RENDER_INPUT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: {
        title: { type: "string", description: "Optional card header title" },
        subtitle: { type: "string", description: "Optional subtitle" },
        data: { type: "object", description: "Optional data context for expressions" },
        root: { type: "object", description: "Root declarative UiNode" },
        nodes: {
            type: "array",
            items: { type: "object" },
            description: "List of top-level UiNode blocks",
        },
        html: { type: "string", description: "Optional self-contained HTML snippet" },
        svg: { type: "string", description: "Optional standalone SVG markup" },
    },
} as const;

export function isUiSpecLike(value: JsonValue | undefined): value is JsonObject {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return (
        "root" in value || "nodes" in value || "html" in value || "svg" in value || "kind" in value
    );
}
