/**
 * RFC 4122 UUIDv4 / UUIDv5 helpers for stable Instance and Capability identities.
 * Pure TypeScript (zero Node built-in dependencies) so it works identically in
 * Control, CLI, Core, and browser bundles.
 */

export const INSTANCE_UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Fixed RFC 4122 namespace UUID for legacy DevShell instances without a persisted `id`. */
export const DEVSHELL_LEGACY_INSTANCE_NAMESPACE =
    "7c9e6679-7425-40de-944b-e07fc1f90ae7";

export function isValidInstanceUuid(value: string): boolean {
    return INSTANCE_UUID_PATTERN.test(value);
}

/**
 * Compute an RFC 4122 §4.3 UUIDv5 (SHA-1) from a namespace UUID and UTF-8 name.
 */
export function uuidv5(namespace: string, name: string): string {
    const namespaceBytes = parseUuidBytes(namespace);
    const nameBytes = new TextEncoder().encode(name);
    const input = new Uint8Array(namespaceBytes.length + nameBytes.length);
    input.set(namespaceBytes, 0);
    input.set(nameBytes, namespaceBytes.length);

    const hash = sha1(input);
    const bytes = hash.subarray(0, 16);
    bytes[6] = (bytes[6]! & 0x0f) | 0x50; // version 5
    bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
    return formatUuidBytes(bytes);
}

/**
 * Deterministic in-memory fallback UUID for pre-1.4 legacy instance TOML files
 * that do not carry a persisted `id`. Never written for newly created instances.
 */
export function deriveLegacyInstanceUuid(name: string): string {
    return uuidv5(DEVSHELL_LEGACY_INSTANCE_NAMESPACE, `legacy:${name}`);
}

/**
 * Deterministic capability object UUID scoped to an instance's stable UUID.
 */
export function deriveCapabilityUuid(
    instanceUuid: string,
    capabilityId: string,
): string {
    return uuidv5(instanceUuid, capabilityId);
}

/**
 * Resolve the effective stable UUID of an instance config: returns its
 * persisted `id` (lowercased) when present, or falls back to the deterministic
 * legacy UUIDv5 derivation for unstamped legacy configs.
 */
export function resolveEffectiveInstanceId(instance: {
    readonly id?: string;
    readonly name: string;
}): string {
    if (instance.id !== undefined && instance.id.length > 0) {
        return instance.id.toLowerCase();
    }
    return deriveLegacyInstanceUuid(instance.name);
}

function parseUuidBytes(uuid: string): Uint8Array {
    if (!isValidInstanceUuid(uuid)) {
        throw new Error(`Invalid namespace UUID: ${uuid}`);
    }
    const hex = uuid.replace(/-/gu, "");
    const bytes = new Uint8Array(16);
    for (let index = 0; index < 16; index += 1) {
        bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
}

function formatUuidBytes(bytes: Uint8Array): string {
    let hex = "";
    for (let index = 0; index < 16; index += 1) {
        hex += bytes[index]!.toString(16).padStart(2, "0");
    }
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function sha1(data: Uint8Array): Uint8Array {
    const bitLength = data.length * 8;
    const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(data, 0);
    padded[data.length] = 0x80;

    const view = new DataView(padded.buffer);
    const highBits = Math.floor(bitLength / 0x100000000);
    const lowBits = bitLength >>> 0;
    view.setUint32(paddedLength - 8, highBits, false);
    view.setUint32(paddedLength - 4, lowBits, false);

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    let h4 = 0xc3d2e1f0;

    const words = new Uint32Array(80);
    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let i = 0; i < 16; i += 1) {
            words[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 80; i += 1) {
            const x =
                words[i - 3]! ^
                words[i - 8]! ^
                words[i - 14]! ^
                words[i - 16]!;
            words[i] = ((x << 1) | (x >>> 31)) >>> 0;
        }

        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;

        for (let i = 0; i < 80; i += 1) {
            let f: number;
            let k: number;
            if (i < 20) {
                f = (b & c) | (~b & d);
                k = 0x5a827999;
            } else if (i < 40) {
                f = b ^ c ^ d;
                k = 0x6ed9eba1;
            } else if (i < 60) {
                f = (b & c) | (b & d) | (c & d);
                k = 0x8f1bbcdc;
            } else {
                f = b ^ c ^ d;
                k = 0xca62c1d6;
            }
            const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + words[i]!) >>> 0;
            e = d;
            d = c;
            c = ((b << 30) | (b >>> 2)) >>> 0;
            b = a;
            a = temp;
        }

        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
    }

    const digest = new Uint8Array(20);
    const out = new DataView(digest.buffer);
    out.setUint32(0, h0, false);
    out.setUint32(4, h1, false);
    out.setUint32(8, h2, false);
    out.setUint32(12, h3, false);
    out.setUint32(16, h4, false);
    return digest;
}
