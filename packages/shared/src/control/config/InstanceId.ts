/**
 * Pure-TS RFC 4122 UUIDv4 / UUIDv5 helpers for stable Instance and Capability identities
 * (zero Node built-in dependencies for Control, CLI, Core, and browser bundles).
 */

export const INSTANCE_UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Fixed RFC 4122 namespace UUID for legacy DevShell instances without a persisted `id`. */
export const DEVSHELL_LEGACY_INSTANCE_NAMESPACE = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

export function isValidInstanceUuid(value: string): boolean {
    return INSTANCE_UUID_PATTERN.test(value);
}

/** Compute an RFC 4122 §4.3 UUIDv5 (SHA-1) from a namespace UUID and UTF-8 name. */
export function uuidv5(namespace: string, name: string): string {
    const ns = parseUuidBytes(namespace);
    const encoded = new TextEncoder().encode(name);
    const input = new Uint8Array(ns.length + encoded.length);
    input.set(ns, 0);
    input.set(encoded, ns.length);
    const bytes = sha1(input).subarray(0, 16);
    bytes[6] = (bytes[6]! & 0x0f) | 0x50;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Deterministic in-memory fallback UUID for pre-1.4 legacy instance configs without a persisted `id`. */
export function deriveLegacyInstanceUuid(name: string): string {
    return uuidv5(DEVSHELL_LEGACY_INSTANCE_NAMESPACE, `legacy:${name}`);
}

/** Deterministic capability object UUID scoped to an instance's stable UUID. */
export function deriveCapabilityUuid(instanceUuid: string, capabilityId: string): string {
    return uuidv5(instanceUuid, capabilityId);
}

/** Resolve effective stable UUID: persisted `id` (lowercased) or deterministic legacy fallback. */
export function resolveEffectiveInstanceId(instance: {
    readonly id?: string;
    readonly name: string;
}): string {
    return instance.id !== undefined && instance.id.length > 0
        ? instance.id.toLowerCase()
        : deriveLegacyInstanceUuid(instance.name);
}

function parseUuidBytes(uuid: string): Uint8Array {
    if (!isValidInstanceUuid(uuid)) {
        throw new Error(`Invalid namespace UUID: ${uuid}`);
    }
    const hex = uuid.replace(/-/gu, "");
    return Uint8Array.from({ length: 16 }, (_, i) =>
        Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16),
    );
}

const rotl = (value: number, bits: number): number =>
    ((value << bits) | (value >>> (32 - bits))) >>> 0;
const SHA1_K = [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6] as const;

function sha1(data: Uint8Array): Uint8Array {
    const bitLength = data.length * 8;
    const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(data, 0);
    padded[data.length] = 0x80;

    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
    view.setUint32(paddedLength - 4, bitLength >>> 0, false);

    const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    const words = new Uint32Array(80);
    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 80; i += 1) {
            words[i] = rotl(words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!, 1);
        }
        let [a, b, c, d, e] = h as [number, number, number, number, number];
        for (let i = 0; i < 80; i += 1) {
            const round = Math.floor(i / 20);
            const f =
                round === 0
                    ? (b & c) | (~b & d)
                    : round === 2
                      ? (b & c) | (b & d) | (c & d)
                      : b ^ c ^ d;
            const temp = (rotl(a, 5) + f + e + SHA1_K[round]! + words[i]!) >>> 0;
            e = d;
            d = c;
            c = rotl(b, 30);
            b = a;
            a = temp;
        }
        h[0] = (h[0]! + a) >>> 0;
        h[1] = (h[1]! + b) >>> 0;
        h[2] = (h[2]! + c) >>> 0;
        h[3] = (h[3]! + d) >>> 0;
        h[4] = (h[4]! + e) >>> 0;
    }

    const digest = new Uint8Array(20);
    const out = new DataView(digest.buffer);
    h.forEach((word, i) => out.setUint32(i * 4, word, false));
    return digest;
}
