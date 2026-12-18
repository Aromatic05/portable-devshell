import type { SecretRewriteValue } from "@portable-devshell/extension/secret";

export type SecretExpandMap = Readonly<
    Record<string, string | SecretRewriteValue>
>;

const SECRET_PREFIX = `$` + `{SECRET:`;
const SECRET_B64_PREFIX = `$` + `{SECRET_B64:`;
const SECRET_TOKEN = new RegExp(`(\\\\*)\\` + `$\\{(SECRET|SECRET_B64):([^{}]+)\\}`, "gu");

export function hasEscapedSecretReference(text: string): boolean {
    for (const match of text.matchAll(SECRET_TOKEN)) {
        if (match[1]!.length % 2 === 1) return true;
    }
    return false;
}

export function secretReferenceNames(text: string): readonly string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const match of text.matchAll(SECRET_TOKEN)) {
        if (match[1]!.length % 2 === 1) continue;
        const name = match[3]!;
        if (seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    return names;
}

export function expandSecretReferences(
    text: string,
    environment: SecretExpandMap,
    instance: string,
): string {
    return text.replace(
        SECRET_TOKEN,
        (_match, slashes: string, kind: string, name: string) => {
            const prefix = "\\".repeat(Math.floor(slashes.length / 2));
            if (slashes.length % 2 === 1) {
                return `${prefix}${kind === "SECRET_B64" ? SECRET_B64_PREFIX : SECRET_PREFIX}${name}}`;
            }
            const entry = Object.hasOwn(environment, name) ? environment[name] : undefined;
            if (entry === undefined) {
                throw new Error(`Secret ${name} is not configured in instance ${instance} env or current context.`);
            }
            if (typeof entry === "string") {
                return `${prefix}${kind === "SECRET_B64" ? Buffer.from(entry, "utf8").toString("base64") : entry}`;
            }
            if (kind === "SECRET_B64") return `${prefix}${entry.base64}`;
            if (entry.utf8 === undefined) {
                throw new Error(
                    `secret.binaryRequiresBase64OrFile: Secret ${name} contains binary or NUL bytes; use ${SECRET_B64_PREFIX}${name}} or devshell secret put.`,
                );
            }
            return `${prefix}${entry.utf8}`;
        },
    );
}
