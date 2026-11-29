import type { JsonValue } from "../../types/Json.js";

export interface CompactModelInputSchemaOptions {
    /** Strip `additionalProperties: false`, `minLength: 1`, and `minItems: 1`. */
    readonly dropRedundantConstraints?: boolean;
    /**
     * Flatten optional `["T", "null"]` unions (and optional nullable `anyOf`) to
     * `"T"`. Map value schemas under `additionalProperties` (such as `env`) are
     * never flattened because `null` carries explicit unset semantics there.
     */
    readonly flattenOptionalNullables?: boolean;
    /** Property names to remove from root `properties` and `required`. */
    readonly hiddenInputProperties?: readonly string[];
    /** Inline local `#/$defs/<Name>` object schemas referenced exactly once. */
    readonly inlineSingleUseObjectDefs?: boolean;
    /**
     * Property-level description overrides keyed by property name.
     * An empty string (`""`) explicitly omits the description on that property.
     */
    readonly inputHints?: Readonly<Record<string, string>>;
    /** Keep existing descriptions on properties without an explicit hint. */
    readonly preserveInputDescriptions?: boolean;
    /** Remove `default` annotations from schema nodes. */
    readonly stripDefaults?: boolean;
    /** Drop descriptions not listed in `inputHints` (unless `preserveInputDescriptions` is true). */
    readonly stripUnlistedDescriptions?: boolean;
}

export function compactModelInputSchema(
    value: JsonValue,
    options: CompactModelInputSchemaOptions = {},
): JsonValue {
    const normalized = hideModelInputProperties(
        normalizeModelInputSchema(value),
        options.hiddenInputProperties ?? [],
    );
    const singleUseObjectDefs =
        options.inlineSingleUseObjectDefs === true
            ? findSingleUseObjectDefs(normalized)
            : EMPTY_STRING_SET;
    const inlined = inlineLocalReferences(
        normalized,
        normalized,
        false,
        singleUseObjectDefs,
        new Set<string>(),
    );
    const compacted = compactSchemaNodes(inlined, options, {
        inAdditionalPropertiesValue: false,
        optional: false,
    });
    return pruneUnusedLocalDefinitions(compacted);
}

export function normalizeModelInputSchema(value: JsonValue): JsonValue {
    const normalized = normalizeModelSchema(value);
    return flattenRootObjectUnion(normalized);
}

export function normalizeModelSchema(value: JsonValue): JsonValue {
    if (Array.isArray(value)) {
        return value.map(normalizeModelSchema);
    }
    if (!isRecord(value)) {
        return value;
    }

    const numeric = isNumericType(value.type);
    const objectWithProperties = isRecord(value.properties);
    const normalized: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (numeric && key === "format") continue;
        if (objectWithProperties && key === "oneOf") continue;
        if (unsupportedModelSchemaKey(key)) continue;
        normalized[key] = normalizeModelSchema(entry);
    }
    return normalized;
}

export function pruneUnusedLocalDefinitions(value: JsonValue): JsonValue {
    if (!isRecord(value) || !isRecord(value.$defs)) return value;

    const definitions = value.$defs;
    const root = { ...value };
    delete root.$defs;
    const reachable = new Set<string>();
    collectLocalDefinitionReferences(root, reachable);

    const pending = [...reachable];
    for (let index = 0; index < pending.length; index += 1) {
        const name = pending[index];
        if (name === undefined) continue;
        const definition = definitions[name];
        if (definition === undefined) continue;
        const nested = new Set<string>();
        collectLocalDefinitionReferences(definition, nested);
        for (const reference of nested) {
            if (reachable.has(reference)) continue;
            reachable.add(reference);
            pending.push(reference);
        }
    }

    if (reachable.size === 0) return root;
    const kept = Object.fromEntries(
        Object.entries(definitions).filter(([name]) => reachable.has(name)),
    );
    return Object.keys(kept).length === 0 ? root : { ...root, $defs: kept };
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function hideModelInputProperties(
    value: JsonValue,
    hiddenProperties: readonly string[],
): JsonValue {
    if (!isRecord(value) || !isRecord(value.properties)) return value;
    const hidden = new Set(hiddenProperties);
    if (hidden.size === 0) return value;

    const properties = { ...value.properties };
    for (const property of hidden) delete properties[property];
    const required = Array.isArray(value.required)
        ? value.required.filter(
              (entry) => typeof entry !== "string" || !hidden.has(entry),
          )
        : undefined;
    return {
        ...value,
        properties,
        ...(required === undefined ? {} : { required }),
    };
}

function findSingleUseObjectDefs(root: JsonValue): ReadonlySet<string> {
    if (!isRecord(root) || !isRecord(root.$defs)) return EMPTY_STRING_SET;
    const counts = new Map<string, number>();
    countLocalDefinitionReferences(root, counts, true);
    const eligible = new Set<string>();
    for (const [name, definition] of Object.entries(root.$defs)) {
        if (counts.get(name) !== 1) continue;
        if (!isRecord(definition)) continue;
        if (definition.type !== "object" && !isRecord(definition.properties)) {
            continue;
        }
        if (definitionReferencesSelf(name, root.$defs)) continue;
        eligible.add(name);
    }
    return eligible;
}

function countLocalDefinitionReferences(
    value: JsonValue,
    counts: Map<string, number>,
    isRoot: boolean,
): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            countLocalDefinitionReferences(entry, counts, false);
        }
        return;
    }
    if (!isRecord(value)) return;
    if (typeof value.$ref === "string" && value.$ref.startsWith("#/$defs/")) {
        const name = value.$ref.slice("#/$defs/".length);
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const [key, entry] of Object.entries(value)) {
        if (isRoot && key === "$defs") continue;
        countLocalDefinitionReferences(entry, counts, false);
    }
}

function definitionReferencesSelf(
    target: string,
    definitions: Record<string, JsonValue>,
): boolean {
    const visited = new Set<string>();
    const stack: string[] = [];
    const initial = new Set<string>();
    const rootDef = definitions[target];
    if (rootDef !== undefined) {
        collectLocalDefinitionReferences(rootDef, initial);
    }
    for (const ref of initial) stack.push(ref);
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current === target) return true;
        if (visited.has(current)) continue;
        visited.add(current);
        const def = definitions[current];
        if (def === undefined) continue;
        const next = new Set<string>();
        collectLocalDefinitionReferences(def, next);
        for (const ref of next) stack.push(ref);
    }
    return false;
}

// Inline finite scalar enums (and optionally single-use object definitions).
// An optional nullable enum needs neither a reference nor a null alternative
// in the model-facing schema: omission already means no value.
function inlineLocalReferences(
    value: JsonValue,
    root: JsonValue,
    optional: boolean,
    singleUseObjectDefs: ReadonlySet<string>,
    activeRefs: Set<string>,
): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) =>
            inlineLocalReferences(
                entry,
                root,
                false,
                singleUseObjectDefs,
                activeRefs,
            ),
        );
    }
    if (!isRecord(value)) return value;
    if (typeof value.$ref === "string" && isRecord(root)) {
        const refName = value.$ref.startsWith("#/$defs/")
            ? value.$ref.slice("#/$defs/".length)
            : undefined;
        const definition = resolveLocalDefinition(root, value.$ref);
        const scalar =
            definition === undefined ? undefined : scalarEnumSchema(definition);
        if (scalar !== undefined) {
            const { $ref: _reference, ...rest } = value;
            return inlineLocalReferences(
                { ...scalar, ...rest },
                root,
                optional,
                singleUseObjectDefs,
                activeRefs,
            );
        }
        if (
            refName !== undefined &&
            definition !== undefined &&
            singleUseObjectDefs.has(refName) &&
            !activeRefs.has(refName)
        ) {
            const { $ref: _reference, ...rest } = value;
            const nextActive = new Set(activeRefs);
            nextActive.add(refName);
            return inlineLocalReferences(
                { ...definition, ...rest },
                root,
                optional,
                singleUseObjectDefs,
                nextActive,
            );
        }
    }

    const schema = scalarEnumSchema(value) ?? value;
    const required = Array.isArray(schema.required) ? schema.required : [];
    const normalized = Object.fromEntries(
        Object.entries(schema).map(([key, entry]) => [
            key,
            key === "properties" && isRecord(entry)
                ? Object.fromEntries(
                      Object.entries(entry).map(([name, property]) => [
                          name,
                          inlineLocalReferences(
                              property,
                              root,
                              !required.includes(name),
                              singleUseObjectDefs,
                              activeRefs,
                          ),
                      ]),
                  )
                : inlineLocalReferences(
                      entry,
                      root,
                      false,
                      singleUseObjectDefs,
                      activeRefs,
                  ),
        ]),
    );
    if (
        optional &&
        Array.isArray(normalized.anyOf) &&
        normalized.anyOf.length === 2 &&
        normalized.default !== null
    ) {
        const alternatives = normalized.anyOf;
        const scalar = alternatives.find(
            (branch: JsonValue) =>
                isRecord(branch) && scalarEnumSchema(branch) !== undefined,
        );
        if (
            scalar !== undefined &&
            alternatives.some(
                (branch: JsonValue) =>
                    isRecord(branch) &&
                    Object.keys(branch).length === 1 &&
                    branch.type === "null",
            ) &&
            Object.keys(normalized).every((key) =>
                ["anyOf", "description", "default", "title"].includes(key),
            )
        ) {
            const { anyOf: _alternatives, ...rest } = normalized;
            return { ...(scalar as Record<string, JsonValue>), ...rest };
        }
    }
    return normalized;
}

function scalarEnumSchema(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> | undefined {
    const scalar = ["string", "integer", "number", "boolean"].includes(
        String(value.type),
    );
    if (scalar && (Array.isArray(value.enum) || value.const !== undefined)) {
        return value;
    }
    if (!Array.isArray(value.oneOf) || value.oneOf.length === 0) {
        return undefined;
    }
    const first = value.oneOf[0];
    if (
        !isRecord(first) ||
        !["string", "integer", "number", "boolean"].includes(String(first.type))
    ) {
        return undefined;
    }
    const choices: JsonValue[] = [];
    for (const branch of value.oneOf) {
        if (
            !isRecord(branch) ||
            branch.type !== first.type ||
            Object.keys(branch).some(
                (key) =>
                    !["type", "enum", "const", "title", "description"].includes(
                        key,
                    ),
            )
        ) {
            return undefined;
        }
        const values = Array.isArray(branch.enum)
            ? branch.enum
            : branch.const !== undefined
              ? [branch.const]
              : [];
        if (
            values.length === 0 ||
            values.some(
                (item) =>
                    (first.type === "integer"
                        ? !Number.isInteger(item)
                        : typeof item !==
                          (first.type === "number" ? "number" : first.type)) ||
                    choices.includes(item),
            )
        ) {
            return undefined;
        }
        choices.push(...values);
    }
    const { oneOf: _variants, ...rest } = value;
    return { ...rest, enum: choices, type: first.type };
}

interface NodeCompactionContext {
    readonly hint?: string;
    readonly inAdditionalPropertiesValue: boolean;
    readonly optional: boolean;
}

function compactSchemaNodes(
    value: JsonValue,
    options: CompactModelInputSchemaOptions,
    context: NodeCompactionContext,
): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) =>
            compactSchemaNodes(entry, options, {
                inAdditionalPropertiesValue: context.inAdditionalPropertiesValue,
                optional: false,
            }),
        );
    }
    if (!isRecord(value)) return value;

    const inputHints = options.inputHints ?? {};
    const preserveDescriptions = options.preserveInputDescriptions === true;
    const stripUnlistedDescriptions =
        options.stripUnlistedDescriptions === true && !preserveDescriptions;
    const stripDefaults = options.stripDefaults === true;
    const dropRedundant = options.dropRedundantConstraints === true;
    const flattenNullables =
        options.flattenOptionalNullables === true &&
        context.optional &&
        !context.inAdditionalPropertiesValue;

    const requiredSet = new Set(
        Array.isArray(value.required)
            ? value.required.filter(
                  (entry): entry is string => typeof entry === "string",
              )
            : [],
    );

    const compacted: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (key === "$schema" || key === "title") continue;
        if (stripDefaults && key === "default") continue;
        if (dropRedundant) {
            if (key === "additionalProperties" && entry === false) continue;
            if (key === "minLength" && entry === 1) continue;
            if (key === "minItems" && entry === 1) continue;
        }
        if (key === "description") {
            if (context.hint !== undefined) continue;
            if (
                !stripUnlistedDescriptions &&
                typeof entry === "string" &&
                entry.length > 0
            ) {
                compacted.description = entry;
            }
            continue;
        }
        if (key === "type" && flattenNullables && Array.isArray(entry)) {
            const nonNull = entry.filter((item) => item !== "null");
            if (entry.length === 2 && nonNull.length === 1) {
                compacted.type = nonNull[0]!;
                continue;
            }
        }
        if (key === "properties" && isRecord(entry)) {
            compacted.properties = Object.fromEntries(
                Object.entries(entry).map(([propertyName, propertySchema]) => [
                    propertyName,
                    compactSchemaNodes(propertySchema, options, {
                        ...(Object.prototype.hasOwnProperty.call(
                            inputHints,
                            propertyName,
                        )
                            ? { hint: inputHints[propertyName] }
                            : {}),
                        inAdditionalPropertiesValue: false,
                        optional: !requiredSet.has(propertyName),
                    }),
                ]),
            );
            continue;
        }
        if (key === "additionalProperties" && isRecord(entry)) {
            compacted.additionalProperties = compactSchemaNodes(entry, options, {
                inAdditionalPropertiesValue: true,
                optional: false,
            });
            continue;
        }
        compacted[key] = compactSchemaNodes(entry, options, {
            inAdditionalPropertiesValue: context.inAdditionalPropertiesValue,
            optional: false,
        });
    }

    let result: Record<string, JsonValue> = compacted;
    if (
        flattenNullables &&
        Array.isArray(compacted.anyOf) &&
        compacted.anyOf.length === 2
    ) {
        const alternatives = compacted.anyOf;
        const nonNull = alternatives.find(
            (branch): branch is Record<string, JsonValue> =>
                isRecord(branch) &&
                !(Object.keys(branch).length === 1 && branch.type === "null"),
        );
        const hasNull = alternatives.some(
            (branch) =>
                isRecord(branch) &&
                Object.keys(branch).length === 1 &&
                branch.type === "null",
        );
        if (
            hasNull &&
            nonNull !== undefined &&
            Object.keys(compacted).every((key) =>
                ["anyOf", "description", "default"].includes(key),
            )
        ) {
            const { anyOf: _anyOf, ...rest } = compacted;
            result = { ...nonNull, ...rest };
        }
    }

    if (context.hint !== undefined) {
        if (context.hint.length > 0) {
            return { ...result, description: context.hint };
        }
        const { description: _omitted, ...withoutDescription } = result;
        return withoutDescription;
    }
    return result;
}

function collectLocalDefinitionReferences(
    value: JsonValue,
    references: Set<string>,
): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            collectLocalDefinitionReferences(entry, references);
        }
        return;
    }
    if (!isRecord(value)) return;
    if (typeof value.$ref === "string" && value.$ref.startsWith("#/$defs/")) {
        references.add(value.$ref.slice("#/$defs/".length));
    }
    for (const [key, entry] of Object.entries(value)) {
        if (key === "$defs") continue;
        collectLocalDefinitionReferences(entry, references);
    }
}

function flattenRootObjectUnion(value: JsonValue): JsonValue {
    if (!isRecord(value)) return value;
    const union = Array.isArray(value.anyOf)
        ? value.anyOf
        : Array.isArray(value.oneOf)
          ? value.oneOf
          : undefined;
    if (union === undefined) return value;

    const { anyOf: _anyOf, oneOf: _oneOf, ...base } = value;
    if (isRecord(value.properties)) {
        return base;
    }

    const variants = union.map((variant) =>
        resolveObjectVariant(value, variant),
    );
    if (variants.some((variant) => variant === undefined)) return value;

    const objects = variants as Record<string, JsonValue>[];
    const properties: Record<string, JsonValue> = {};
    for (const variant of objects) {
        const variantProperties = isRecord(variant.properties)
            ? variant.properties
            : {};
        Object.assign(properties, variantProperties);
    }

    const required = intersectRequired(objects);
    return {
        ...base,
        ...(objects.every((variant) => variant.additionalProperties === false)
            ? { additionalProperties: false }
            : {}),
        properties,
        ...(required.length === 0 ? {} : { required }),
        type: "object",
    };
}

function unsupportedModelSchemaKey(key: string): boolean {
    return (
        key === "allOf" ||
        key === "not" ||
        key === "dependentRequired" ||
        key === "dependentSchemas" ||
        key === "if" ||
        key === "then" ||
        key === "else" ||
        key === "contains" ||
        key === "minContains" ||
        key === "maxContains"
    );
}

function resolveObjectVariant(
    root: Record<string, JsonValue>,
    value: JsonValue,
): Record<string, JsonValue> | undefined {
    if (!isRecord(value)) return undefined;
    const resolved =
        typeof value.$ref === "string"
            ? resolveLocalDefinition(root, value.$ref)
            : value;
    if (
        resolved === undefined ||
        (resolved.type !== "object" && !isRecord(resolved.properties))
    ) {
        return undefined;
    }
    return resolved;
}

function resolveLocalDefinition(
    root: Record<string, JsonValue>,
    reference: string,
): Record<string, JsonValue> | undefined {
    const prefix = "#/$defs/";
    if (!reference.startsWith(prefix) || !isRecord(root.$defs)) {
        return undefined;
    }
    const definition = root.$defs[reference.slice(prefix.length)];
    return isRecord(definition) ? definition : undefined;
}

function intersectRequired(variants: Record<string, JsonValue>[]): string[] {
    if (variants.length === 0) return [];
    return readRequired(variants[0]!).filter((name) =>
        variants
            .slice(1)
            .every((variant) => readRequired(variant).includes(name)),
    );
}

function readRequired(schema: Record<string, JsonValue>): string[] {
    return Array.isArray(schema.required)
        ? schema.required.filter(
              (entry): entry is string => typeof entry === "string",
          )
        : [];
}

function isNumericType(value: JsonValue | undefined): boolean {
    if (value === "integer" || value === "number") {
        return true;
    }
    return (
        Array.isArray(value) &&
        value.some((entry) => entry === "integer" || entry === "number")
    );
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
