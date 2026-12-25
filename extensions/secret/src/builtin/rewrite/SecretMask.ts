import type { SecretRewriteValue } from "@portable-devshell/extension/secret";

export type SecretMaskMap = Readonly<Record<string, string | SecretRewriteValue>>;

const SECRET_PREFIX = `$` + `{SECRET:`;
const SECRET_B64_PREFIX = `$` + `{SECRET_B64:`;
const SECRET_REFERENCE_SEGMENT = new RegExp(`(\\` + `$\\{(?:SECRET|SECRET_B64):[^{}]+\\})`, "gu");
const MIN_TRIMMED_MASK_LENGTH = 4;

export function createSecretMasker(environment: SecretMaskMap): (text: string) => string {
    const candidates: Array<{
        placeholder: string;
        value: string;
        name: string;
    }> = [];
    const knownReferences = new Set<string>();
    const addUtf8Candidates = (name: string, raw: string) => {
        if (raw.length === 0) return;
        const placeholder = `${SECRET_PREFIX}${name}}`;
        candidates.push({ name, placeholder, value: raw });
        const trimmed = raw.replace(/[\r\n]+$/u, "");
        if (trimmed !== raw && trimmed.length >= MIN_TRIMMED_MASK_LENGTH) {
            candidates.push({ name, placeholder, value: trimmed });
        }
    };

    for (const [name, entry] of Object.entries(environment)) {
        knownReferences.add(`${SECRET_PREFIX}${name}}`);
        knownReferences.add(`${SECRET_B64_PREFIX}${name}}`);
        if (typeof entry === "string") {
            addUtf8Candidates(name, entry);
            continue;
        }
        if (entry.utf8 !== undefined) {
            addUtf8Candidates(name, entry.utf8);
        }
        if (entry.base64.length > 0) {
            candidates.push({
                name,
                placeholder: `${SECRET_B64_PREFIX}${name}}`,
                value: entry.base64,
            });
        }
    }

    candidates.sort(
        (left, right) =>
            right.value.length - left.value.length ||
            compareNames(left.name, right.name) ||
            compareNames(left.placeholder, right.placeholder),
    );

    const byValue = new Map<string, string>();
    for (const candidate of candidates) {
        if (!byValue.has(candidate.value)) {
            byValue.set(candidate.value, candidate.placeholder);
        }
    }
    if (byValue.size === 0) return (text) => text;

    const values = [...byValue.keys()].sort((left, right) => right.length - left.length);
    const pattern = new RegExp(values.map(escapeRegExp).join("|"), "gu");
    return (text: string) =>
        text
            .split(SECRET_REFERENCE_SEGMENT)
            .map((segment) =>
                knownReferences.has(segment)
                    ? segment
                    : segment.replace(pattern, (value) => byValue.get(value)!),
            )
            .join("");
}

export function maskSecretValues(text: string, environment: SecretMaskMap): string {
    return createSecretMasker(environment)(text);
}

function compareNames(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
