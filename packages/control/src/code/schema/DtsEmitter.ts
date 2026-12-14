import type { JsonValue } from "@portable-devshell/shared";
import { Check, type XSchema } from "typebox/schema";

import type {
    CodeMethodDescriptor,
    CodeObjectDescriptor,
} from "../Api.js";

const MAX_TYPE_DEPTH = 6;

export function schemaToTsType(
    schema: JsonValue | undefined,
    depth = 0,
    rootSchema: JsonValue | undefined = schema,
    seenRefs: ReadonlySet<string> = new Set(),
): string {
    if (schema === undefined || schema === null) return "unknown";
    if (typeof schema === "boolean") return schema ? "unknown" : "never";
    if (typeof schema !== "object" || Array.isArray(schema)) return "unknown";
    if (depth >= MAX_TYPE_DEPTH) return "Record<string, unknown>";

    if (typeof schema.$ref === "string") {
        const ref = schema.$ref;
        if (seenRefs.has(ref)) return refShortName(ref);
        const resolved = resolveJsonPointer(rootSchema, ref);
        if (resolved !== undefined) {
            const nextSeen = new Set(seenRefs);
            nextSeen.add(ref);
            return schemaToTsType(resolved, depth, rootSchema, nextSeen);
        }
        return refShortName(ref);
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
        if (schema.allOf.length === 1) {
            return schemaToTsType(schema.allOf[0], depth, rootSchema, seenRefs);
        }
        const merged = mergeAllOfObjectSchemas(schema.allOf, rootSchema, seenRefs);
        if (merged !== undefined) {
            return schemaToTsType(merged, depth, rootSchema, seenRefs);
        }
        return schema.allOf
            .map((branch) => schemaToTsType(branch, depth + 1, rootSchema, seenRefs))
            .join(" & ");
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
    }
    if ("const" in schema && schema.const !== undefined) {
        return JSON.stringify(schema.const);
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        return schema.anyOf
            .map((branch) => schemaToTsType(branch, depth + 1, rootSchema, seenRefs))
            .join(" | ");
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
        return schema.oneOf
            .map((branch) => schemaToTsType(branch, depth + 1, rootSchema, seenRefs))
            .join(" | ");
    }

    const type = schema.type;
    if (Array.isArray(type)) {
        return type
            .map((entry) =>
                typeof entry === "string"
                    ? schemaToTsType({ ...schema, type: entry }, depth, rootSchema, seenRefs)
                    : "unknown",
            )
            .join(" | ");
    }

    if (type === "string") return "string";
    if (type === "number" || type === "integer") return "number";
    if (type === "boolean") return "boolean";
    if (type === "null") return "null";
    if (type === "array") {
        const element = (item: JsonValue | undefined) => {
            const value = schemaToTsType(item, depth + 1, rootSchema, seenRefs);
            return value.includes(" | ") || value.includes(" & ") ? `(${value})` : value;
        };
        const prefix = Array.isArray(schema.items) ? schema.items : schema.prefixItems;
        const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
        if (!Array.isArray(prefix)) return `${element(rest)}[]`;
        const min = typeof schema.minItems === "number" ? schema.minItems : 0;
        const max = typeof schema.maxItems === "number" ? schema.maxItems : Infinity;
        const slots = prefix.slice(0, max).map((item, index) => `${element(item)}${index < min ? "" : "?"}`);
        if (rest !== false && max > prefix.length) slots.push(`...${element(rest)}[]`);
        return `[${slots.join(", ")}]`;
    }
    if (type === "object" || isRecord(schema.properties)) {
        const properties = isRecord(schema.properties) ? schema.properties : {};
        const required = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter((entry): entry is string => typeof entry === "string")
                : [],
        );
        const entries = Object.entries(properties);
        if (entries.length === 0) {
            if (isRecord(schema.additionalProperties)) {
                return `Record<string, ${schemaToTsType(schema.additionalProperties, depth + 1, rootSchema, seenRefs)}>`;
            }
            return "Record<string, unknown>";
        }
        const fields = entries.map(([key, propSchema]) => {
            const opt = required.has(key) ? "" : "?";
            const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
                ? key
                : JSON.stringify(key);
            return `${safeKey}${opt}: ${schemaToTsType(propSchema, depth + 1, rootSchema, seenRefs)}`;
        });
        return `{ ${fields.join("; ")} }`;
    }

    return "unknown";
}

export function formatMethodSignature(
    method: CodeMethodDescriptor,
    prefix?: string,
): string {
    const input = formatInputParam(method.inputSchema);
    const output =
        method.outputSchema === undefined
            ? "unknown"
            : schemaToTsType(method.outputSchema);
    const name = prefix === undefined ? method.name : `${prefix}.${method.name}`;
    return `${name}(${input}): Promise<${output}>`;
}

// A property can be named `delete`, but a function declaration cannot.
const reservedNames = new Set((
    "await break case catch class const continue debugger default delete do else enum export extends " +
    "false finally for function if implements import in instanceof interface let new null package private " +
    "protected public return static super switch this throw true try typeof var void while with yield"
).split(" "));

function namespaceMethod(method: CodeMethodDescriptor, descriptor: CodeObjectDescriptor): string {
    if (!reservedNames.has(method.name)) return `export function ${formatMethodSignature(method)};`;
    let name = `_${method.name}`;
    while (descriptor.methods.some((other) => other.name === name)) name = `_${name}`;
    return `function ${formatMethodSignature({ ...method, name })};\n  export { ${name} as ${method.name} };`;
}

export function emitMethodDts(
    descriptor: CodeObjectDescriptor,
    method: CodeMethodDescriptor,
): string {
    const onHandle = descriptor.handleMethods?.includes(method) === true;
    const lines = [onHandle
        ? `interface ${handleInterfaceName(descriptor.id)} {`
        : `declare namespace devshell.${descriptor.id} {`];
    const doc = method.description ?? method.summary;
    if (doc.length > 0) {
        for (const commentLine of formatJsDocLines(doc)) {
            lines.push(`  ${commentLine}`);
        }
    }
    lines.push(`  ${onHandle ? `${formatMethodSignature(method)};` : namespaceMethod(method, descriptor)}`, "}");
    if (method.example !== undefined && method.example.length > 0) {
        lines.push(`// Example: ${method.example}`);
    }
    const fieldDocs = collectPropertyDescriptions(method.inputSchema);
    if (fieldDocs.length > 0) {
        lines.push("// Input fields:");
        for (const entry of fieldDocs) {
            lines.push(`//   ${entry}`);
        }
    }
    return lines.join("\n");
}

function handleInterfaceName(id: string): string {
    return `${id.charAt(0).toUpperCase()}${id.slice(1)}Handle`;
}

function resolveCallableInterface(
    descriptor: CodeObjectDescriptor,
): string | undefined {
    if (
        descriptor.callableInterface !== undefined &&
        descriptor.callableInterface.length > 0
    ) {
        return descriptor.callableInterface;
    }
    if (
        descriptor.callable === true &&
        descriptor.handleMethods !== undefined &&
        descriptor.handleMethods.length > 0
    ) {
        const lines = [`interface ${handleInterfaceName(descriptor.id)} {`];
        for (const method of descriptor.handleMethods) {
            if (method.summary.length > 0) {
                lines.push(`  /** ${sanitizeSingleLineComment(method.summary)} */`);
            }
            lines.push(`  ${formatMethodSignature(method)};`);
        }
        lines.push("}");
        return lines.join("\n");
    }
    return undefined;
}

function resolveCallableSignature(descriptor: CodeObjectDescriptor): string {
    if (
        descriptor.callableSignature !== undefined &&
        descriptor.callableSignature.length > 0
    ) {
        return descriptor.callableSignature;
    }
    if (
        descriptor.handleMethods !== undefined &&
        descriptor.handleMethods.length > 0
    ) {
        return `(target?: unknown): ${handleInterfaceName(descriptor.id)}`;
    }
    return "(target: unknown): unknown";
}

export function emitObjectDts(
    descriptor: CodeObjectDescriptor,
    filter?: string,
): string {
    const query = filter?.trim().toLowerCase();
    const methods =
        query === undefined || query.length === 0
            ? descriptor.methods
            : descriptor.methods.filter(
                  (method) =>
                      method.name.toLowerCase().includes(query) ||
                      method.summary.toLowerCase().includes(query) ||
                      (method.description?.toLowerCase().includes(query) ?? false),
              );
    const lines: string[] = [];
    const callableInterface = resolveCallableInterface(descriptor);
    if (callableInterface !== undefined) {
        lines.push(callableInterface, "");
    }
    lines.push(`/** ${descriptor.summary} (${descriptor.scopeLevel}-scoped) */`);
    if (descriptor.callable === true) {
        const sig = resolveCallableSignature(descriptor);
        lines.push(`// Callable: devshell.${descriptor.id}${sig}`);
        if (descriptor.callableExample !== undefined && descriptor.callableExample.length > 0) {
            lines.push(`// Example: ${descriptor.callableExample}`);
        }
    }
    lines.push(`declare namespace devshell.${descriptor.id} {`);
    if (methods.length === 0) {
        lines.push("  // No matching methods.");
    } else {
        for (const method of methods) {
            if (method.summary.length > 0)
                lines.push(`  /** ${sanitizeSingleLineComment(method.summary)} */`);
            lines.push(`  ${namespaceMethod(method, descriptor)}`);
            if (method.example !== undefined && method.example.length > 0)
                lines.push(`  // Example: ${method.example}`);
        }
    }
    lines.push("}");
    lines.push(
        `// Tip: use devshell.help("${descriptor.id}.<method>") for full untruncated docs and field descriptions.`,
    );
    return lines.join("\n");
}

export function emitOverviewDts(
    objects: readonly CodeObjectDescriptor[],
    filter?: string,
): string {
    const query = filter?.trim().toLowerCase();
    const matched =
        query === undefined || query.length === 0
            ? objects
            : objects.filter(
                  (obj) =>
                      obj.id.toLowerCase().includes(query) ||
                      obj.summary.toLowerCase().includes(query) ||
                      obj.methods.some(
                          (method) =>
                              method.name.toLowerCase().includes(query) ||
                              method.summary.toLowerCase().includes(query),
                      ) ||
                      (obj.handleMethods?.some(
                          (method) =>
                              method.name.toLowerCase().includes(query) ||
                              method.summary.toLowerCase().includes(query),
                      ) ??
                          false),
              );

    const instanceObjects = matched.filter((obj) => obj.scopeLevel === "instance");
    const controlObjects = matched.filter((obj) => obj.scopeLevel === "control");

    const lines: string[] = [
        "// DevShell Code Mode API (QuickJS-NG)",
        "// Top-level `await` supported. Last expression returns automatically.",
        '// Use `devshell.help("<namespace>")` or `devshell.help("<namespace>.<method>")` for full signatures.',
        "",
    ];

    const emittedInterfaces = new Set<string>();
    for (const obj of [...instanceObjects, ...controlObjects]) {
        const callableInterface = resolveCallableInterface(obj);
        if (
            callableInterface !== undefined &&
            !emittedInterfaces.has(callableInterface)
        ) {
            emittedInterfaces.add(callableInterface);
            lines.push(callableInterface, "");
        }
    }

    lines.push(
        "interface InstanceHandle {",
        "  readonly name: string;",
        "  readonly workspace: string;",
        "  withWorkspace(workspace: string): InstanceHandle;",
        "  ready(): Promise<{ instance: string; workspace: string; state: string }>;",
    );
    for (const obj of instanceObjects) {
        const names = obj.methods.map((method) => method.name).join(", ");
        const callableNote =
            obj.callable === true
                ? `${resolveCallableSignature(obj)}; `
                : "";
        lines.push(`  /** ${sanitizeSingleLineComment(obj.summary)} */`);
        lines.push(`  readonly ${obj.id}: { ${callableNote}/* ${names} */ };`);
    }
    lines.push("}", "", "interface DevShellRoot extends InstanceHandle {");
    for (const obj of controlObjects) {
        const names = obj.methods.map((method) => method.name).join(", ");
        const callableNote =
            obj.callable === true
                ? `${resolveCallableSignature(obj)}; `
                : "";
        lines.push(`  /** ${sanitizeSingleLineComment(obj.summary)} */`);
        lines.push(`  readonly ${obj.id}: { ${callableNote}/* ${names} */ };`);
    }
    lines.push(
        "  help(target?: string, options?: { filter?: string }): string;",
        "}",
        "declare const devshell: DevShellRoot;",
    );
    return lines.join("\n");
}

function formatInputParam(schema: JsonValue): string {
    // Omitting the argument dispatches an empty object, even for non-object schemas.
    const optional = Check(schema as XSchema, {}) ? "?" : "";
    return `input${optional}: ${schemaToTsType(schema)}`;
}

export function resolveJsonPointer(
    root: JsonValue | undefined,
    pointer: string,
): JsonValue | undefined {
    if (root === undefined || root === null || !pointer.startsWith("#/")) {
        return undefined;
    }
    const segments = pointer
        .slice(2)
        .split("/")
        .map((segment) => segment.replace(/~1/gu, "/").replace(/~0/gu, "~"));
    let current: JsonValue | undefined = root;
    for (const segment of segments) {
        if (!isRecord(current)) return undefined;
        current = current[segment];
        if (current === undefined) return undefined;
    }
    return current;
}

function mergeAllOfObjectSchemas(
    branches: readonly JsonValue[],
    rootSchema: JsonValue | undefined,
    seenRefs: ReadonlySet<string>,
): Record<string, JsonValue> | undefined {
    const mergedProps: Record<string, JsonValue> = {};
    const mergedRequired = new Set<string>();
    let foundObject = false;

    for (const rawBranch of branches) {
        let branch = rawBranch;
        if (isRecord(branch) && typeof branch.$ref === "string" && !seenRefs.has(branch.$ref)) {
            const resolved = resolveJsonPointer(rootSchema, branch.$ref);
            if (resolved !== undefined) branch = resolved;
        }
        if (!isRecord(branch)) return undefined;
        if (branch.type !== undefined && branch.type !== "object" && !isRecord(branch.properties)) {
            return undefined;
        }
        if (isRecord(branch.properties)) {
            foundObject = true;
            for (const [key, value] of Object.entries(branch.properties)) {
                mergedProps[key] = value;
            }
        }
        if (Array.isArray(branch.required)) {
            for (const req of branch.required) {
                if (typeof req === "string") mergedRequired.add(req);
            }
        }
    }
    if (!foundObject) return undefined;
    return {
        properties: mergedProps,
        required: [...mergedRequired],
        type: "object",
    };
}

function collectPropertyDescriptions(
    schema: JsonValue | undefined,
    rootSchema: JsonValue | undefined = schema,
    prefix = "",
    depth = 0,
    seenRefs: ReadonlySet<string> = new Set(),
): string[] {
    if (depth >= 3 || !isRecord(schema)) return [];
    if (typeof schema.$ref === "string") {
        if (seenRefs.has(schema.$ref)) return [];
        const resolved = resolveJsonPointer(rootSchema, schema.$ref);
        if (resolved === undefined) return [];
        const nextSeen = new Set(seenRefs);
        nextSeen.add(schema.$ref);
        return collectPropertyDescriptions(resolved, rootSchema, prefix, depth, nextSeen);
    }
    const results: string[] = [];
    if (isRecord(schema.properties)) {
        for (const [key, rawProp] of Object.entries(schema.properties)) {
            const fieldPath = prefix.length === 0 ? key : `${prefix}.${key}`;
            let prop = rawProp;
            let propDesc = isRecord(prop) && typeof prop.description === "string"
                ? prop.description.trim()
                : undefined;
            if (isRecord(prop) && typeof prop.$ref === "string" && !seenRefs.has(prop.$ref)) {
                const resolved = resolveJsonPointer(rootSchema, prop.$ref);
                if (resolved !== undefined) {
                    prop = resolved;
                    if (propDesc === undefined && isRecord(resolved) && typeof resolved.description === "string") {
                        propDesc = resolved.description.trim();
                    }
                }
            }
            if (propDesc !== undefined && propDesc.length > 0) {
                results.push(`${fieldPath}: ${propDesc.replace(/\r?\n+/gu, " ")}`);
            }
            if (isRecord(prop)) {
                if (prop.type === "array" && prop.items !== undefined) {
                    results.push(
                        ...collectPropertyDescriptions(
                            prop.items,
                            rootSchema,
                            `${fieldPath}[]`,
                            depth + 1,
                            seenRefs,
                        ),
                    );
                } else if (isRecord(prop.properties) || typeof prop.$ref === "string") {
                    results.push(
                        ...collectPropertyDescriptions(
                            prop,
                            rootSchema,
                            fieldPath,
                            depth + 1,
                            seenRefs,
                        ),
                    );
                }
            }
        }
    }
    return results.slice(0, 16);
}

function refShortName(ref: string): string {
    const slash = ref.lastIndexOf("/");
    const name = slash === -1 ? ref : ref.slice(slash + 1);
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) ? name : "unknown";
}

function sanitizeSingleLineComment(text: string): string {
    return text.replace(/\r?\n+/gu, " ").replace(/\*\//gu, "*\\/");
}

function formatJsDocLines(text: string): string[] {
    const cleaned = text.trim().replace(/\*\//gu, "*\\/");
    const parts = cleaned.split(/\r?\n/u);
    if (parts.length === 1) return [`/** ${parts[0]} */`];
    return ["/**", ...parts.map((line) => (line.length === 0 ? " *" : ` * ${line}`)), " */"];
}

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
