import {
    createHash,
    createPublicKey,
    generateKeyPairSync,
    randomBytes,
    sign,
    X509Certificate,
} from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ControlPathHome } from "@portable-devshell/shared";

export interface ReverseDirectCertificate {
    readonly certPem: string;
    readonly keyPem: string;
    readonly spkiSha256: string;
}

const ECDSA_WITH_SHA256_OID = [1, 2, 840, 10045, 4, 3, 2];
const COMMON_NAME_OID = [2, 5, 4, 3];
const BASIC_CONSTRAINTS_OID = [2, 5, 29, 19];
const KEY_USAGE_OID = [2, 5, 29, 15];
const EXT_KEY_USAGE_OID = [2, 5, 29, 37];
const SERVER_AUTH_OID = [1, 3, 6, 1, 5, 5, 7, 3, 1];
const SUBJECT_ALT_NAME_OID = [2, 5, 29, 17];

export function computeSpkiSha256FromPem(certPem: string): string {
    const spkiDer = createPublicKey(certPem).export({
        format: "der",
        type: "spki",
    });
    return createHash("sha256").update(spkiDer).digest("base64url");
}

export function generateReverseDirectCertificate(
    commonName = "devshell-reverse-direct",
    validityDays = 3650,
): ReverseDirectCertificate {
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
        namedCurve: "P-256",
    });
    const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const spkiDer = publicKey.export({ format: "der", type: "spki" });

    const now = new Date();
    const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
    const notAfter = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);

    const serialBytes = randomBytes(16);
    serialBytes[0] = (serialBytes[0] ?? 1) & 0x7f;
    if (serialBytes[0] === 0) serialBytes[0] = 1;

    const algId = derSequence([derOid(ECDSA_WITH_SHA256_OID)]);
    const name = derSequence([
        derTag(
            0x31,
            derSequence([derOid(COMMON_NAME_OID), derTag(0x0c, Buffer.from(commonName, "utf8"))]),
        ),
    ]);
    const validity = derSequence([derTime(notBefore), derTime(notAfter)]);

    const extensions = derTag(
        0xa3,
        derSequence([
            derExtension(BASIC_CONSTRAINTS_OID, true, derSequence([])),
            // KeyUsage: digitalSignature (bit 0 -> 0x80, 7 unused bits)
            derExtension(KEY_USAGE_OID, true, derBitString(Buffer.from([0x80]), 7)),
            derExtension(EXT_KEY_USAGE_OID, false, derSequence([derOid(SERVER_AUTH_OID)])),
            derExtension(
                SUBJECT_ALT_NAME_OID,
                false,
                derSequence([derTag(0x82, Buffer.from(`${commonName}.local`, "ascii"))]),
            ),
        ]),
    );

    const tbsCertificate = derSequence([
        derTag(0xa0, derInteger(Buffer.from([0x02]))), // v3
        derInteger(serialBytes),
        algId,
        name,
        validity,
        name,
        spkiDer,
        extensions,
    ]);

    const signature = sign("sha256", tbsCertificate, privateKey);
    const certDer = derSequence([tbsCertificate, algId, derBitString(signature, 0)]);
    const pemLines = certDer.toString("base64").match(/.{1,64}/gu) ?? [];
    const certPem = `-----BEGIN CERTIFICATE-----\n${pemLines.join("\n")}\n-----END CERTIFICATE-----\n`;

    // Sanity check with Node's X509 parser.
    const parsed = new X509Certificate(certPem);
    if (!parsed.subject.includes(commonName)) {
        throw new Error("Generated reverse direct certificate failed self-check.");
    }

    return {
        certPem,
        keyPem,
        spkiSha256: computeSpkiSha256FromPem(certPem),
    };
}

export async function loadOrCreateReverseDirectCertificate(
    homeDirectory?: string,
): Promise<ReverseDirectCertificate> {
    const paths = new ControlPathHome(homeDirectory);
    const certPath = join(paths.controlHomeDir, "reverse-direct-cert.pem");
    const keyPath = join(paths.controlHomeDir, "reverse-direct-key.pem");

    try {
        const [certPem, keyPem] = await Promise.all([
            readFile(certPath, "utf8"),
            readFile(keyPath, "utf8"),
        ]);
        const parsed = new X509Certificate(certPem);
        const expiresAt = Date.parse(parsed.validTo);
        // Renew if expired or expiring within 30 days.
        if (Number.isFinite(expiresAt) && expiresAt - Date.now() > 30 * 24 * 60 * 60 * 1000) {
            return {
                certPem,
                keyPem,
                spkiSha256: computeSpkiSha256FromPem(certPem),
            };
        }
    } catch {
        // Generate fresh certificate if missing or unreadable.
    }

    const generated = generateReverseDirectCertificate();
    await mkdir(dirname(certPath), { recursive: true, mode: 0o700 });
    await writeFile(keyPath, generated.keyPem, { mode: 0o600 });
    await writeFile(certPath, generated.certPem, { mode: 0o644 });
    await chmod(keyPath, 0o600).catch(() => undefined);
    return generated;
}

function derTag(tag: number, content: Buffer): Buffer {
    const length = content.length;
    if (length < 0x80) return Buffer.concat([Buffer.from([tag, length]), content]);
    const bytes: number[] = [];
    let remaining = length;
    while (remaining > 0) {
        bytes.unshift(remaining & 0xff);
        remaining >>= 8;
    }
    return Buffer.concat([Buffer.from([tag, 0x80 | bytes.length, ...bytes]), content]);
}

function derSequence(items: readonly Buffer[]): Buffer {
    return derTag(0x30, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) {
        start += 1;
    }
    const slice = bytes.subarray(start);
    const content = (slice[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), slice]) : slice;
    return derTag(0x02, content);
}

function derBitString(bytes: Buffer, unusedBits: number): Buffer {
    return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOid(arcs: readonly number[]): Buffer {
    if (arcs.length < 2) throw new Error("OID must have at least two arcs.");
    const bytes: number[] = [arcs[0]! * 40 + arcs[1]!];
    for (let i = 2; i < arcs.length; i += 1) {
        let arc = arcs[i]!;
        const encoded: number[] = [arc & 0x7f];
        arc >>= 7;
        while (arc > 0) {
            encoded.unshift(0x80 | (arc & 0x7f));
            arc >>= 7;
        }
        bytes.push(...encoded);
    }
    return derTag(0x06, Buffer.from(bytes));
}

function derTime(date: Date): Buffer {
    const year = date.getUTCFullYear();
    const pad = (n: number, len = 2) => String(n).padStart(len, "0");
    const body = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    if (year >= 1950 && year <= 2049) {
        return derTag(0x17, Buffer.from(`${pad(year % 100)}${body}`, "ascii"));
    }
    return derTag(0x18, Buffer.from(`${pad(year, 4)}${body}`, "ascii"));
}

function derExtension(oid: readonly number[], critical: boolean, value: Buffer): Buffer {
    const octet = derTag(0x04, value);
    return derSequence(
        critical ? [derOid(oid), derTag(0x01, Buffer.from([0xff])), octet] : [derOid(oid), octet],
    );
}
