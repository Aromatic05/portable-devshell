import type { ExtensionJsonValue } from "@portable-devshell/extension";
import { readSecretValues } from "@portable-devshell/extension/secret";
import type {
    ToolCallRewriteBinding,
    ToolCallRewriteContext,
    ToolCallRewriteInvocation,
    ToolCallValue,
} from "@portable-devshell/extension/toolcall";

import {
    expandSecretReferences,
    hasEscapedSecretReference,
    secretReferenceNames,
} from "./SecretExpand.js";
import { createSecretMasker } from "./SecretMask.js";

export {
    expandSecretReferences,
    hasEscapedSecretReference,
    secretReferenceNames,
} from "./SecretExpand.js";
export { createSecretMasker, maskSecretValues } from "./SecretMask.js";

export function createSecretRewrite(): ToolCallRewriteBinding {
    return async (
        input: ToolCallRewriteInvocation,
        context: ToolCallRewriteContext,
    ): Promise<ToolCallValue> => {
        if (input.direction === "inbound") {
            const names = secretNames(input.value.payload);
            const escaped = payloadHasEscapedReference(input.value.payload);
            if (names.length === 0 && !escaped) return input.value;
            const values = names.length === 0 ? {} : await readSecretValues(context, names);
            return {
                ...input.value,
                payload: mapStrings(input.value.payload, (text) =>
                    expandSecretReferences(text, values, input.value.context.instance),
                ),
            };
        }
        const values = await readSecretValues(context);
        if (Object.keys(values).length === 0) return input.value;
        const mask = createSecretMasker(values);
        return {
            ...input.value,
            payload: mapStrings(input.value.payload, mask, true),
        };
    };
}

function secretNames(value: ExtensionJsonValue): readonly string[] {
    const names = new Set<string>();
    visitStrings(value, (text) => {
        for (const name of secretReferenceNames(text)) names.add(name);
    });
    return [...names];
}

function payloadHasEscapedReference(value: ExtensionJsonValue): boolean {
    let found = false;
    visitStrings(value, (text) => {
        if (!found && hasEscapedSecretReference(text)) found = true;
    });
    return found;
}

function mapStrings(
    value: ExtensionJsonValue,
    transform: (text: string) => string,
    transformKeys = false,
): ExtensionJsonValue {
    if (typeof value === "string") return transform(value);
    if (Array.isArray(value))
        return value.map((entry) => mapStrings(entry, transform, transformKeys));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
            transformKeys ? transform(key) : key,
            mapStrings(entry, transform, transformKeys),
        ]),
    );
}

function visitStrings(value: ExtensionJsonValue, visit: (text: string) => void): void {
    const stack: ExtensionJsonValue[] = [value];
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (typeof current === "string") {
            visit(current);
            continue;
        }
        if (typeof current !== "object" || current === null) continue;
        if (Array.isArray(current)) stack.push(...current);
        else stack.push(...Object.values(current));
    }
}
