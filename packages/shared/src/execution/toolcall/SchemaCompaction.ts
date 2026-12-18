import { Input } from "../../util/Input.js";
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
    if (!Input.isRecord(value)) {
        return value;
    }

    const numeric = isNumericType(value.type);
    const objectWithProperties = Input.isRecord(value.properties);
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
    if (!Input.isRecord(value) || !Input.isRecord(value.$defs)) return value;

    const definitions = value.$defs;
    const root = { ...value };
    delete root.$defs;
    const initial = new Set<string>();
    visitLocalDefinitionReferences(root, (name) => initial.add(name));
    const reachable = collectReachableDefinitions(definitions, initial);

    if (reachable.size === 0) return root;
    const kept = Object.fromEntries(
        Object.entries(definitions).filter(([name]) => reachable.has(name)),
    );
    return Object.keys(kept).length === 0 ? root : { ...root, $defs: kept };
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const LOCAL_DEF_PREFIX = "#/$defs/";

function hideModelInputProperties(
    value: JsonValue,
    hiddenProperties: readonly string[],
): JsonValue {
    if (!Input.isRecord(value) || !Input.isRecord(value.properties)) return value;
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
    if (!Input.isRecord(root) || !Input.isRecord(root.$defs)) return EMPTY_STRING_SET;
    const counts = new Map<string, number>();
    visitLocalDefinitionReferences(root, (name) => {
        counts.set(name, (counts.get(name) ?? 0) + 1);
    });
    const eligible = new Set<string>();
    for (const [name, definition] of Object.entries(root.$defs)) {
        if (counts.get(name) !== 1) continue;
        if (!Input.isRecord(definition)) continue;
        if (definition.type !== "object" && !Input.isRecord(definition.properties)) {
            continue;
        }
        if (definitionReferencesSelf(name, root.$defs)) continue;
        eligible.add(name);
    }
    return eligible;
}

function readLocalDefinitionName(
    reference: JsonValue | undefined,
): string | undefined {
    return typeof reference === "string" &&
        reference.startsWith(LOCAL_DEF_PREFIX)
        ? reference.slice(LOCAL_DEF_PREFIX.length)
        : undefined;
}

function visitLocalDefinitionReferences(
    value: JsonValue,
    onReference: (name: string) => void,
): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            visitLocalDefinitionReferences(entry, onReference);
        }
        return;
    }
    if (!Input.isRecord(value)) return;
    const name = readLocalDefinitionName(value.$ref);
    if (name !== undefined) {
        onReference(name);
    }
    for (const [key, entry] of Object.entries(value)) {
        if (key === "$defs") continue;
        visitLocalDefinitionReferences(entry, onReference);
    }
}

function collectReachableDefinitions(
    definitions: Record<string, JsonValue>,
    seeds: Iterable<string>,
): Set<string> {
    const reachable = new Set<string>(seeds);
    const pending = [...reachable];
    for (let index = 0; index < pending.length; index += 1) {
        const name = pending[index];
        if (name === undefined) continue;
        const definition = definitions[name];
        if (definition === undefined) continue;
        visitLocalDefinitionReferences(definition, (reference) => {
            if (reachable.has(reference)) return;
            reachable.add(reference);
            pending.push(reference);
        });
    }
    return reachable;
}

function definitionReferencesSelf(
    target: string,
    definitions: Record<string, JsonValue>,
): boolean {
    const rootDef = definitions[target];
    if (rootDef === undefined) return false;
    const initial = new Set<string>();
    visitLocalDefinitionReferences(rootDef, (name) => initial.add(name));
    return collectReachableDefinitions(definitions, initial).has(target);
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
    if (!Input.isRecord(value)) return value;
    if (typeof value.$ref === "string" && Input.isRecord(root)) {
        const refName = readLocalDefinitionName(value.$ref);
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
            key === "properties" && Input.isRecord(entry)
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
    if (optional && normalized.default !== null) {
        return flattenNullableAnyOf(normalized, {
            allowedKeys: ["anyOf", "description", "default", "title"],
            matchNonNull: (branch) => scalarEnumSchema(branch) !== undefined,
        });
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
        !Input.isRecord(first) ||
        !["string", "integer", "number", "boolean"].includes(String(first.type))
    ) {
        return undefined;
    }
    const choices: JsonValue[] = [];
    for (const branch of value.oneOf) {
        if (
            !Input.isRecord(branch) ||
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
    if (!Input.isRecord(value)) return value;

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
        if (key === "properties" && Input.isRecord(entry)) {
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
        if (key === "additionalProperties" && Input.isRecord(entry)) {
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

    const result = flattenNullables
        ? flattenNullableAnyOf(compacted, {
              allowedKeys: ["anyOf", "description", "default"],
          })
        : compacted;

    if (context.hint !== undefined) {
        if (context.hint.length > 0) {
            return { ...result, description: context.hint };
        }
        const { description: _omitted, ...withoutDescription } = result;
        return withoutDescription;
    }
    return result;
}

function isNullOnlySchema(value: JsonValue): boolean {
    return (
        Input.isRecord(value) &&
        Object.keys(value).length === 1 &&
        value.type === "null"
    );
}

function flattenNullableAnyOf(
    schema: Record<string, JsonValue>,
    options: {
        readonly allowedKeys: readonly string[];
        readonly matchNonNull?: (branch: Record<string, JsonValue>) => boolean;
    },
): Record<string, JsonValue> {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length !== 2) {
        return schema;
    }
    const alternatives = schema.anyOf;
    if (!alternatives.some(isNullOnlySchema)) {
        return schema;
    }
    const nonNull = alternatives.find(
        (branch): branch is Record<string, JsonValue> =>
            Input.isRecord(branch) &&
            !isNullOnlySchema(branch) &&
            (options.matchNonNull === undefined ||
                options.matchNonNull(branch)),
    );
    if (
        nonNull === undefined ||
        !Object.keys(schema).every((key) => options.allowedKeys.includes(key))
    ) {
        return schema;
    }
    const { anyOf: _anyOf, ...rest } = schema;
    return { ...nonNull, ...rest };
}

function flattenRootObjectUnion(value: JsonValue): JsonValue {
    if (!Input.isRecord(value)) return value;
    const union = Array.isArray(value.anyOf)
        ? value.anyOf
        : Array.isArray(value.oneOf)
          ? value.oneOf
          : undefined;
    if (union === undefined) return value;

    const { anyOf: _anyOf, oneOf: _oneOf, ...base } = value;
    if (Input.isRecord(value.properties)) {
        return base;
    }

    const variants = union.map((variant) =>
        resolveObjectVariant(value, variant),
    );
    if (variants.some((variant) => variant === undefined)) return value;

    const objects = variants as Record<string, JsonValue>[];
    const properties: Record<string, JsonValue> = {};
    for (const variant of objects) {
        const variantProperties = Input.isRecord(variant.properties)
            ? variant.properties
            : {};
        for (const [name, field] of Object.entries(variantProperties)) {
            const existing = properties[name];
            if (
                existing !== undefined &&
                isEnumOrConstSchema(existing) &&
                isEnumOrConstSchema(field)
            ) {
                properties[name] = mergeDiscriminatorValues(existing, field);
            } else {
                properties[name] = field;
            }
        }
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

function isEnumOrConstSchema(
    value: JsonValue,
): value is Record<string, JsonValue> {
    return (
        Input.isRecord(value) &&
        (value.const !== undefined || Array.isArray(value.enum))
    );
}

function pushUniqueJsonValue(values: JsonValue[], candidate: JsonValue): void {
    if (!values.some((existing) => jsonValueEquals(existing, candidate))) {
        values.push(candidate);
    }
}

function mergeDiscriminatorValues(
    existing: Record<string, JsonValue>,
    incoming: Record<string, JsonValue>,
): Record<string, JsonValue> {
    const values: JsonValue[] = [];
    if (existing.const !== undefined) {
        pushUniqueJsonValue(values, existing.const);
    }
    if (Array.isArray(existing.enum)) {
        for (const entry of existing.enum) {
            pushUniqueJsonValue(values, entry);
        }
    }
    if (incoming.const !== undefined) {
        pushUniqueJsonValue(values, incoming.const);
    }
    if (Array.isArray(incoming.enum)) {
        for (const entry of incoming.enum) {
            pushUniqueJsonValue(values, entry);
        }
    }
    if (values.length < 2) {
        return existing;
    }
    const { const: _const, ...rest } = existing;
    return { ...rest, enum: values };
}

function jsonValueEquals(left: JsonValue, right: JsonValue): boolean {
    if (left === right) return true;
    if (
        typeof left !== typeof right ||
        left === null ||
        right === null ||
        typeof left !== "object" ||
        typeof right !== "object"
    ) {
        return false;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        return (
            Array.isArray(left) &&
            Array.isArray(right) &&
            left.length === right.length &&
            left.every((item, index) => jsonValueEquals(item, right[index]!))
        );
    }
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
        leftKeys.length === rightKeys.length &&
        leftKeys.every(
            (key) =>
                Object.prototype.hasOwnProperty.call(right, key) &&
                jsonValueEquals(left[key]!, right[key]!),
        )
    );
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
    if (!Input.isRecord(value)) return undefined;
    const resolved =
        typeof value.$ref === "string"
            ? resolveLocalDefinition(root, value.$ref)
            : value;
    if (
        resolved === undefined ||
        (resolved.type !== "object" && !Input.isRecord(resolved.properties))
    ) {
        return undefined;
    }
    return resolved;
}

function resolveLocalDefinition(
    root: Record<string, JsonValue>,
    reference: string,
): Record<string, JsonValue> | undefined {
    const name = readLocalDefinitionName(reference);
    if (name === undefined || !Input.isRecord(root.$defs)) {
        return undefined;
    }
    const definition = root.$defs[name];
    return Input.isRecord(definition) ? definition : undefined;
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

