import { Input, type JsonValue } from "@portable-devshell/shared";
import { Check, type XSchema } from "typebox/schema";
import type { CodeMethodDescriptor, CodeObjectDescriptor } from "../Api.js";

const MAX_TYPE_DEPTH = 8;

const resolveRef = (
    schema: Record<string, JsonValue>,
    root: JsonValue | undefined,
    seen: ReadonlySet<string>,
): { readonly nextSeen: Set<string>; readonly resolved: JsonValue } | undefined => {
    if (typeof schema.$ref !== "string" || seen.has(schema.$ref)) return undefined;
    const resolved = resolveJsonPointer(root, schema.$ref);
    if (resolved === undefined) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(schema.$ref);
    return { nextSeen, resolved };
};

function schemaToTsType(
    schema: JsonValue | undefined,
    depth = 0,
    rootSchema: JsonValue | undefined = schema,
    seenRefs: ReadonlySet<string> = new Set(),
): string {
    if (schema === undefined || schema === null) return "unknown";
    if (typeof schema === "boolean") return schema ? "unknown" : "never";
    if (!Input.isRecord(schema)) return "unknown";

    const deref = resolveRef(schema, rootSchema, seenRefs);
    if (deref) return schemaToTsType(deref.resolved, depth, rootSchema, deref.nextSeen);
    if (typeof schema.$ref === "string") return "unknown";

    if ("const" in schema) return JSON.stringify(schema.const);
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    }
    if (schema.type === "string") return "string";
    if (schema.type === "number" || schema.type === "integer") return "number";
    if (schema.type === "boolean") return "boolean";
    if (schema.type === "null") return "null";
    if (depth >= MAX_TYPE_DEPTH) return "unknown";

    const { allOf, anyOf, oneOf, ...base } = schema;
    if (Array.isArray(allOf) || Array.isArray(anyOf) || Array.isArray(oneOf)) {
        const variants = Array.isArray(oneOf) ? oneOf : Array.isArray(anyOf) ? anyOf : allOf;
        const sep = Array.isArray(allOf) ? " & " : " | ";
        const rendered = (variants as JsonValue[])
            .map((item) => schemaToTsType(item, depth + 1, rootSchema, seenRefs))
            .filter((part, idx, arr) => arr.indexOf(part) === idx);
        const basePart =
            Object.keys(base).length > 0 &&
            (base.type !== undefined || base.properties !== undefined)
                ? schemaToTsType(base, depth + 1, rootSchema, seenRefs)
                : undefined;
        const parts = basePart ? [basePart, ...rendered] : rendered;
        return parts.length > 0 ? parts.join(sep) : "unknown";
    }
    if (Array.isArray(schema.type)) {
        return schema.type
            .map((t) => schemaToTsType({ ...schema, type: t }, depth + 1, rootSchema, seenRefs))
            .filter((part, idx, arr) => arr.indexOf(part) === idx)
            .join(" | ");
    }
    if (schema.type === "array") {
        const itemType =
            schema.items !== undefined
                ? schemaToTsType(schema.items, depth + 1, rootSchema, seenRefs)
                : "unknown";
        return itemType.includes(" | ") || itemType.includes(" & ")
            ? `(${itemType})[]`
            : `${itemType}[]`;
    }
    if (schema.type === "object" || Input.isRecord(schema.properties)) {
        const props = Input.isRecord(schema.properties) ? schema.properties : undefined;
        const req = new Set(
            Array.isArray(schema.required)
                ? schema.required.filter((e): e is string => typeof e === "string")
                : [],
        );
        if (!props || Object.keys(props).length === 0) {
            if (Input.isRecord(schema.additionalProperties)) {
                return `Record<string, ${schemaToTsType(schema.additionalProperties, depth + 1, rootSchema, seenRefs)}>`;
            }
            return schema.additionalProperties === false ? "{}" : "Record<string, unknown>";
        }
        const entries = Object.entries(props).map(([key, prop]) => {
            const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key);
            return `${safeKey}${req.has(key) ? "" : "?"}: ${schemaToTsType(prop, depth + 1, rootSchema, seenRefs)}`;
        });
        if (Input.isRecord(schema.additionalProperties)) {
            entries.push(
                `[key: string]: ${schemaToTsType(schema.additionalProperties, depth + 1, rootSchema, seenRefs)}`,
            );
        }
        return `{ ${entries.join("; ")} }`;
    }
    return "unknown";
}

function acceptsEmptyObject(schema: JsonValue | undefined): boolean {
    if (schema === undefined || schema === null) return true;
    if (typeof schema === "boolean") return schema;
    if (!Input.isRecord(schema)) return false;
    try {
        return Check(schema as XSchema, {});
    } catch {
        return !Array.isArray(schema.required) || schema.required.length === 0;
    }
}

export function formatMethodSignature(
    method: CodeMethodDescriptor,
    namespacePath?: string,
): string {
    const inputType = schemaToTsType(method.inputSchema);
    const param =
        inputType === "{}"
            ? ""
            : `input${acceptsEmptyObject(method.inputSchema) ? "?" : ""}: ${inputType}`;
    const returnType =
        method.outputSchema !== undefined ? schemaToTsType(method.outputSchema) : "unknown";
    const prefix = namespacePath ? `${namespacePath}.` : "";
    return `${prefix}${method.name}(${param}): Promise<${returnType}>`;
}

const cleanLine = (text: string): string => text.replace(/\r?\n+/gu, " ").replace(/\*\//gu, "*\\/");
const handleInterfaceName = (id: string): string =>
    `${id.charAt(0).toUpperCase()}${id.slice(1)}Handle`;
const nsMethodLine = (method: CodeMethodDescriptor, descriptor: CodeObjectDescriptor): string =>
    `function ${formatMethodSignature(method)};${
        descriptor.scopeLevel === "instance" &&
        (method.requiresWorkspace ?? descriptor.requiresWorkspace) === false
            ? " // no workspace required"
            : ""
    }`;

function resolveCallableInterface(descriptor: CodeObjectDescriptor): string | undefined {
    if (descriptor.callableInterface) return descriptor.callableInterface;
    if (descriptor.callable !== true || !descriptor.handleMethods?.length) return undefined;
    const lines = [`interface ${handleInterfaceName(descriptor.id)} {`];
    for (const m of descriptor.handleMethods) {
        if (m.summary) lines.push(`  /** ${cleanLine(m.summary)} */`);
        lines.push(`  ${formatMethodSignature(m)};`);
    }
    lines.push("}");
    return lines.join("\n");
}

function resolveCallableSignature(descriptor: CodeObjectDescriptor): string {
    if (descriptor.callableSignature) return descriptor.callableSignature;
    return descriptor.handleMethods?.length
        ? `(target?: unknown): ${handleInterfaceName(descriptor.id)}`
        : "(target: unknown): unknown";
}

export function emitMethodDts(
    descriptor: CodeObjectDescriptor,
    method: CodeMethodDescriptor,
    onHandle = false,
): string {
    const lines = [
        onHandle
            ? `interface ${handleInterfaceName(descriptor.id)} {`
            : `declare namespace devshell.${descriptor.id} {`,
    ];
    const doc = method.description ?? method.summary;
    if (doc.trim()) {
        const parts = doc.trim().replace(/\*\//gu, "*\\/").split(/\r?\n/u);
        const comment =
            parts.length === 1
                ? [`/** ${parts[0]} */`]
                : ["/**", ...parts.map((l) => (l ? ` * ${l}` : " *")), " */"];
        lines.push(...comment.map((l) => `  ${l}`));
    }
    lines.push(
        `  ${onHandle ? `${formatMethodSignature(method)};` : nsMethodLine(method, descriptor)}`,
        "}",
    );
    if (method.example) lines.push(`// Example: ${method.example}`);
    const fieldDocs = collectPropertyDescriptions(method.inputSchema);
    if (fieldDocs.length > 0) {
        lines.push("// Input fields:", ...fieldDocs.map((e) => `//   ${e}`));
    }
    return lines.join("\n");
}

export function emitObjectDts(descriptor: CodeObjectDescriptor, filter?: string): string {
    const q = filter?.trim().toLowerCase();
    const methods = !q
        ? descriptor.methods
        : descriptor.methods.filter(
              (m) =>
                  m.name.toLowerCase().includes(q) ||
                  m.summary.toLowerCase().includes(q) ||
                  (m.description?.toLowerCase().includes(q) ?? false),
          );
    const lines: string[] = [];
    const iface = resolveCallableInterface(descriptor);
    if (iface) lines.push(iface, "");
    lines.push(`/** ${descriptor.summary} (${descriptor.scopeLevel}-scoped) */`);
    if (descriptor.callable === true) {
        lines.push(`// Callable: devshell.${descriptor.id}${resolveCallableSignature(descriptor)}`);
        if (descriptor.callableExample) lines.push(`// Example: ${descriptor.callableExample}`);
    }
    lines.push(`declare namespace devshell.${descriptor.id} {`);
    if (methods.length === 0) {
        lines.push("  // No matching methods.");
    } else {
        for (const m of methods) {
            if (m.summary) lines.push(`  /** ${cleanLine(m.summary)} */`);
            lines.push(`  ${nsMethodLine(m, descriptor)}`);
            if (m.example) lines.push(`  // Example: ${m.example}`);
        }
    }
    lines.push(
        "}",
        `// Tip: use devshell.help("${descriptor.id}.<method>") for full untruncated docs and field descriptions.`,
    );
    return lines.join("\n");
}

export function emitOverviewDts(objects: readonly CodeObjectDescriptor[], filter?: string): string {
    const q = filter?.trim().toLowerCase();
    const hasMatch = (m: CodeMethodDescriptor) =>
        m.name.toLowerCase().includes(q!) || m.summary.toLowerCase().includes(q!);
    const matched = !q
        ? objects
        : objects.filter(
              (o) =>
                  o.id.toLowerCase().includes(q) ||
                  o.summary.toLowerCase().includes(q) ||
                  o.methods.some(hasMatch) ||
                  (o.handleMethods?.some(hasMatch) ?? false),
          );
    const instanceObjects = matched.filter((o) => o.scopeLevel === "instance");
    const controlObjects = matched.filter((o) => o.scopeLevel === "control");
    const lines: string[] = [
        "// DevShell Code Mode API (QuickJS-NG)",
        "// Top-level `await` supported. Last expression returns automatically.",
        '// Use `devshell.help("<namespace>")` or `devshell.help("<namespace>.<method>")` for full signatures.',
        "",
    ];
    const emitted = new Set<string>();
    for (const obj of [...instanceObjects, ...controlObjects]) {
        const iface = resolveCallableInterface(obj);
        if (iface && !emitted.has(iface)) {
            emitted.add(iface);
            lines.push(iface, "");
        }
    }
    const emitMembers = (list: readonly CodeObjectDescriptor[]) => {
        for (const obj of list) {
            const names = obj.methods.map((m) => m.name).join(", ");
            const callNote = obj.callable === true ? `${resolveCallableSignature(obj)}; ` : "";
            lines.push(
                `  /** ${cleanLine(obj.summary)} */`,
                `  readonly ${obj.id}: { ${callNote}/* ${names} */ };`,
            );
        }
    };
    lines.push(
        "interface InstanceHandle {",
        "  readonly name: string;",
        "  readonly workspace: string;",
        "  withWorkspace(workspace: string): InstanceHandle;",
        "  ready(): Promise<{ instance: string; workspace: string; state: string }>;",
    );
    emitMembers(instanceObjects);
    lines.push("}", "", "interface DevShellRoot extends InstanceHandle {");
    emitMembers(controlObjects);
    lines.push(
        "  help(target?: string, options?: { filter?: string }): string;",
        "}",
        "declare const devshell: DevShellRoot;",
    );
    return lines.join("\n");
}

function resolveJsonPointer(root: JsonValue | undefined, pointer: string): JsonValue | undefined {
    if (root === undefined || root === null || !pointer.startsWith("#/")) return undefined;
    let cur: JsonValue | undefined = root;
    for (const seg of pointer.slice(2).split("/")) {
        if (!Input.isRecord(cur)) return undefined;
        cur = cur[seg.replace(/~1/gu, "/").replace(/~0/gu, "~")];
        if (cur === undefined) return undefined;
    }
    return cur;
}

function collectPropertyDescriptions(
    schema: JsonValue | undefined,
    rootSchema: JsonValue | undefined = schema,
    prefix = "",
    depth = 0,
    seenRefs: ReadonlySet<string> = new Set(),
): string[] {
    if (depth >= 3 || !Input.isRecord(schema)) return [];
    const deref = resolveRef(schema, rootSchema, seenRefs);
    if (deref) {
        return collectPropertyDescriptions(
            deref.resolved,
            rootSchema,
            prefix,
            depth,
            deref.nextSeen,
        );
    }
    if (!Input.isRecord(schema.properties)) return [];
    const results: string[] = [];
    for (const [key, rawProp] of Object.entries(schema.properties)) {
        const fieldPath = prefix ? `${prefix}.${key}` : key;
        let prop = rawProp;
        let desc =
            Input.isRecord(prop) && typeof prop.description === "string"
                ? prop.description.trim()
                : undefined;
        if (Input.isRecord(prop)) {
            const propDeref = resolveRef(prop, rootSchema, seenRefs);
            if (propDeref) {
                prop = propDeref.resolved;
                if (!desc && Input.isRecord(prop) && typeof prop.description === "string") {
                    desc = prop.description.trim();
                }
            }
        }
        if (desc) results.push(`${fieldPath}: ${desc.replace(/\r?\n+/gu, " ")}`);
        if (Input.isRecord(prop)) {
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
            } else if (Input.isRecord(prop.properties) || typeof prop.$ref === "string") {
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
    return results.slice(0, 16);
}

const OTHER_IDENT_REGEX =
    "/(?:[A-Za-ce-z_$][A-Za-z0-9_$]*|d(?:[A-Za-df-z0-9_$][A-Za-z0-9_$]*)?|de(?:[A-Za-uw-z0-9_$][A-Za-z0-9_$]*)?|dev(?:[A-Za-rt-z0-9_$][A-Za-z0-9_$]*)?|devs(?:[A-Za-gi-z0-9_$][A-Za-z0-9_$]*)?|devsh(?:[A-Za-df-z0-9_$][A-Za-z0-9_$]*)?|devshe(?:[A-Za-km-z0-9_$][A-Za-z0-9_$]*)?|devshel(?:[A-Za-km-z0-9_$][A-Za-z0-9_$]*)?|devshell[A-Za-z0-9_$]+)/";

const quote = (literal: string): string => JSON.stringify(literal);
const uniqueSorted = (values: readonly string[]): string[] =>
    [...new Set(values)].sort((a, b) => a.localeCompare(b));

function buildMemberRule(obj: CodeObjectDescriptor): string {
    const union = uniqueSorted([...obj.methods.map((m) => m.name), "help"])
        .map(quote)
        .join(" | ");
    const access = `"." WS? (${union}) WS? "("`;
    return obj.callable === true
        ? `${quote(obj.id)} WS? ( "(" | ${access} )`
        : `${quote(obj.id)} WS? ${access}`;
}

export function emitCodeModeLarkGrammar(objects: readonly CodeObjectDescriptor[]): string {
    const sorted = [...objects].sort((a, b) => a.id.localeCompare(b.id));
    const rootSpecials = [
        `"name"`,
        `"workspace"`,
        `"withWorkspace" WS? "("`,
        `"ready" WS? "("`,
        `"help" WS? "("`,
    ];
    const memberAlternatives = [...sorted.map(buildMemberRule), ...rootSpecials];
    const handleMethods = uniqueSorted([
        ...sorted
            .filter((o) => o.callable === true)
            .flatMap((o) => o.handleMethods?.map((m) => m.name) ?? []),
        "help",
    ]);
    const handleRule = handleMethods.length
        ? `handle_call: "." WS? (${handleMethods.map(quote).join(" | ")}) WS? "("`
        : 'handle_call: "." WS? "help" WS? "("';

    return [
        "start: item*",
        "item: devshell_access",
        "    | other_token",
        "",
        'devshell_access: "devshell" WS? "." WS? devshell_member',
        '               | "devshell" WS? handle_call',
        "",
        `devshell_member: ${memberAlternatives.join("\n               | ")}`,
        "",
        handleRule,
        "",
        "other_token: STRING",
        "           | TEMPLATE",
        "           | LINE_COMMENT",
        "           | BLOCK_COMMENT",
        "           | OTHER_IDENT",
        "           | NUMBER",
        "           | PUNCT",
        "           | WS",
        "",
        `OTHER_IDENT: ${OTHER_IDENT_REGEX}`,
        "STRING: /\"(?:[^\"\\\\\\r\\n]|\\\\.)*\"|'(?:[^'\\\\\\r\\n]|\\\\.)*'/",
        "TEMPLATE: /`(?:[^`\\\\]|\\\\.)*`/",
        "LINE_COMMENT: /\\/\\/[^\\r\\n]*/",
        "BLOCK_COMMENT: /\\/\\*(?:[^*]|\\*+[^*\\/])*\\*+\\//",
        "NUMBER: /[0-9]+(?:\\.[0-9]+)?/",
        "PUNCT: /[{}()\\[\\].,;:?!~+\\-*\\/%&|^=<>]+/",
        "WS: /[ \\t\\r\\n]+/",
        "",
    ].join("\n");
}
