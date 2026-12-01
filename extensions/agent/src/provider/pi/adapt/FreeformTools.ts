import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    toolSupportsRemoteInstance,
    type JsonValue,
} from "@portable-devshell/shared";
import type { TSchema } from "typebox";

type PiConstrainedSampling = NonNullable<
    ToolDefinition<TSchema, JsonValue, Record<string, unknown>>["constrainedSampling"]
>;

export type PiFileEditFreeformMode = "local" | "none" | "remote";

export const PI_CODE_EVAL_DESCRIPTION =
    "Run raw JS (not JSON, no markdown code fence) in QuickJS sandbox with global `devshell` (top-level await, last expr returns). Prefer for chaining >=2 steps, filtering large outputs, concurrent Promise.all, or remote MCP (`devshell.mcp(p)`). Shapes: `devshell.file.glob`->{entries}, `devshell.file.read({files:[{path,view:'raw'}]})`->{files:[{path,content}]}, `devshell.bash.run`->{stdout,stderr,exitCode}, `devshell.mcp(p).<tool>(args)`->{content,structuredContent?}. Call `devshell.help(target?, {filter?})` in JS for `.d.ts` docs (e.g. `devshell.help('mcp')`).";

export const PI_CODE_EVAL_PARAMETERS = {
    additionalProperties: false,
    properties: {
        source: {
            description:
                "Raw JavaScript code to execute in DevShell Code Mode (no markdown code fence).",
            minLength: 1,
            type: "string",
        },
    },
    required: ["source"],
    type: "object",
} as TSchema;

export const PI_CODE_EVAL_SAMPLING: PiConstrainedSampling = {
    type: "grammar",
    variants: {
        openai_lark: "start: /.+/s",
    },
};

export const PI_FILE_EDIT_DESCRIPTION =
    "Apply one ordered multi-file change set (raw *** Begin Patch / *** End Patch text, no JSON or code fence); stops on first failure. Operations: *** Add File:, *** Rewrite File: (+ on every line), *** Delete File:, *** Update File: (optional *** Move to:, @@ or @@ <exact preceding line> hunks with space/-/+ lines strictly after the anchor, optional *** Beginning/End of File). Update matches exact context (3-way merge if read); Rewrite/Delete require prior read.";

export const PI_FILE_EDIT_REMOTE_DESCRIPTION =
    "Apply one ordered multi-file change set (raw *** Begin Patch / *** End Patch text, no JSON or code fence); stops on first failure. To target a remote instance, prepend an optional first line `instance: <name>` before *** Begin Patch (defaults to target home directory; prefer explicit paths). Operations: *** Add File:, *** Rewrite File: (+ on every line), *** Delete File:, *** Update File: (optional *** Move to:, @@ or @@ <exact preceding line> hunks with space/-/+ lines strictly after the anchor, optional *** Beginning/End of File). Update matches exact context (3-way merge if read); Rewrite/Delete require prior read.";

export const PI_FILE_EDIT_PARAMETERS = {
    additionalProperties: false,
    properties: {
        changes: {
            description:
                "Raw *** Begin Patch / *** End Patch text (optionally preceded by `instance: <name>` on the first line when targeting a remote instance).",
            minLength: 1,
            type: "string",
        },
    },
    required: ["changes"],
    type: "object",
} as TSchema;

export function buildFileEditLarkGrammar(allowRemote: boolean): string {
    return [
        allowRemote
            ? "start: instance_header? begin_patch operation+ end_patch"
            : "start: begin_patch operation+ end_patch",
        "",
        ...(allowRemote
            ? ['instance_header: "instance: " INSTANCE LF']
            : []),
        'begin_patch: "*** Begin Patch" LF',
        'end_patch: "*** End Patch" LF?',
        "",
        "operation: add_file | delete_file | rewrite_file | update_file",
        "",
        'add_file: "*** Add File: " PATH LF add_line*',
        'rewrite_file: "*** Rewrite File: " PATH LF add_line*',
        'delete_file: "*** Delete File: " PATH LF',
        'update_file: "*** Update File: " PATH LF (move_to update_hunk* | update_hunk+)',
        "",
        'move_to: "*** Move to: " PATH LF',
        "update_hunk: hunk_header hunk_line+ hunk_boundary?",
        'hunk_header: "@@" (" " /[^\\n]+/)? LF',
        "hunk_line: context_line | delete_line | add_line | blank_line",
        'hunk_boundary: ("*** Beginning of File" | "*** End of File") LF',
        "",
        'add_line: "+" /[^\\n]*/ LF',
        'delete_line: "-" /[^\\n]*/ LF',
        'context_line: " " /[^\\n]*/ LF',
        "blank_line: LF",
        "",
        ...(allowRemote
            ? ["INSTANCE: /[A-Za-z0-9][A-Za-z0-9._-]*/"]
            : []),
        "PATH: /[^\\s\\n][^\\n]*/",
        'LF: "\\n"',
    ].join("\n");
}

export const PI_FILE_EDIT_SAMPLING: PiConstrainedSampling = {
    type: "grammar",
    variants: {
        openai_lark: buildFileEditLarkGrammar(false),
    },
};

export const PI_FILE_EDIT_REMOTE_SAMPLING: PiConstrainedSampling = {
    type: "grammar",
    variants: {
        openai_lark: buildFileEditLarkGrammar(true),
    },
};

export function hasRemoteToolRouting(
    tools: readonly { readonly inputSchema: JsonValue; readonly name: string }[],
): boolean {
    return tools.some((tool) => {
        if (!toolSupportsRemoteInstance(tool.name)) return false;
        const schema = tool.inputSchema;
        if (
            typeof schema !== "object" ||
            schema === null ||
            Array.isArray(schema)
        ) {
            return false;
        }
        const properties = schema.properties;
        return (
            typeof properties === "object" &&
            properties !== null &&
            !Array.isArray(properties) &&
            Object.hasOwn(properties, "instance")
        );
    });
}

export function resolveFileEditFreeformMode(
    definition: { readonly inputSchema: JsonValue; readonly name: string },
    remoteManagement?: boolean,
): PiFileEditFreeformMode {
    if (definition.name !== "file_edit") return "none";
    if (hasOnlySingleRequiredStringProperty(definition.inputSchema, "changes")) {
        return "local";
    }
    if (
        hasRequiredStringAndOptionalStringProperty(
            definition.inputSchema,
            "changes",
            "instance",
        )
    ) {
        return remoteManagement === false ? "local" : "remote";
    }
    return "none";
}

export function extractFreeformFileEditInput(
    input: JsonValue,
    allowRemote: boolean,
): JsonValue {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return input;
    }
    const changes = input.changes;
    if (typeof changes !== "string") return input;
    const match = changes.match(/^instance:[ \t]*([^\r\n]*)(?:\r?\n|$)/u);
    if (match === null) return input;
    if (!allowRemote) {
        throw new Error(
            'Remote instance routing is disabled for file_edit; remove the leading "instance:" header.',
        );
    }
    const headerInstance = match[1]!.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(headerInstance)) {
        throw new Error(
            `Invalid instance header in file_edit patch: "${headerInstance}".`,
        );
    }
    const existingInstance =
        typeof input.instance === "string" ? input.instance.trim() : "";
    if (existingInstance.length > 0 && existingInstance !== headerInstance) {
        throw new Error(
            `Conflicting instance values in file_edit ("${existingInstance}" vs "${headerInstance}").`,
        );
    }
    return {
        ...input,
        changes: changes.slice(match[0].length),
        instance: headerInstance,
    };
}

function hasOnlySingleRequiredStringProperty(
    schema: JsonValue,
    propertyName: string,
): boolean {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return false;
    }
    if (schema.type !== "object") return false;
    const properties = schema.properties;
    if (
        typeof properties !== "object" ||
        properties === null ||
        Array.isArray(properties)
    ) {
        return false;
    }
    const propertyNames = Object.keys(properties);
    if (propertyNames.length !== 1 || propertyNames[0] !== propertyName) {
        return false;
    }
    const property = properties[propertyName];
    if (
        typeof property !== "object" ||
        property === null ||
        Array.isArray(property) ||
        property.type !== "string"
    ) {
        return false;
    }
    return (
        Array.isArray(schema.required) &&
        schema.required.length === 1 &&
        schema.required[0] === propertyName
    );
}

function hasRequiredStringAndOptionalStringProperty(
    schema: JsonValue,
    requiredName: string,
    optionalName: string,
): boolean {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return false;
    }
    if (schema.type !== "object") return false;
    const properties = schema.properties;
    if (
        typeof properties !== "object" ||
        properties === null ||
        Array.isArray(properties)
    ) {
        return false;
    }
    const propertyNames = Object.keys(properties);
    if (
        propertyNames.length !== 2 ||
        !propertyNames.includes(requiredName) ||
        !propertyNames.includes(optionalName)
    ) {
        return false;
    }
    const requiredProperty = properties[requiredName];
    const optionalProperty = properties[optionalName];
    if (
        typeof requiredProperty !== "object" ||
        requiredProperty === null ||
        Array.isArray(requiredProperty) ||
        requiredProperty.type !== "string"
    ) {
        return false;
    }
    if (
        typeof optionalProperty !== "object" ||
        optionalProperty === null ||
        Array.isArray(optionalProperty) ||
        optionalProperty.type !== "string"
    ) {
        return false;
    }
    return (
        Array.isArray(schema.required) &&
        schema.required.length === 1 &&
        schema.required[0] === requiredName
    );
}
