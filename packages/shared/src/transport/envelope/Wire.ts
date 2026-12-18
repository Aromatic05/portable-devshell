import { Input } from "../../util/Input.js";
import protobuf from "protobufjs/minimal.js";

import type { Address } from "../endpoint/Address.js";
import type { Packet } from "../packet/Packet.js";

export interface Envelope {
    readonly source: Address;
    readonly dest: Address;
    readonly packet: Packet;
}

export const ENVELOPE_MAX_SIZE = 16 * 1024 * 1024;

export class EnvelopeSizeError extends Error {
    readonly sizeBytes: number;

    constructor(sizeBytes: number) {
        super(`Envelope exceeds ${ENVELOPE_MAX_SIZE} bytes.`);
        this.name = "EnvelopeSizeError";
        this.sizeBytes = sizeBytes;
    }
}

export type SecurePacket =
    | {
          readonly protocol: "secure";
          readonly kind: "init";
          readonly sessionId: Uint8Array;
          readonly senderKey: Uint8Array;
          readonly encapsulatedKey: Uint8Array;
          readonly ciphertext: Uint8Array;
          readonly hops: number;
      }
    | {
          readonly protocol: "secure";
          readonly kind: "record";
          readonly sessionId: Uint8Array;
          readonly sequence: number;
          readonly ciphertext: Uint8Array;
          readonly hops: number;
      };

export function isSecurePacket(packet: Packet): packet is SecurePacket {
    return (
        typeof packet === "object" &&
        packet !== null &&
        (packet as { protocol?: unknown }).protocol === "secure"
    );
}

export function encodeSecureInitPayload(credential: string, envelope: Envelope): Uint8Array {
    return protobuf.Writer.create()
        .uint32(10)
        .string(credential)
        .uint32(18)
        .bytes(encodeWireEnvelope(envelope))
        .finish();
}

export function decodeSecureInitPayload(bytes: Uint8Array): {
    credential: string;
    envelope: Envelope;
} {
    const reader = protobuf.Reader.create(bytes);
    let credential: unknown, envelopeBytes: Uint8Array | undefined;
    while (reader.pos < reader.len) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                credential = reader.string();
                break;
            case 2:
                envelopeBytes = reader.bytes();
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    const decoded = envelopeBytes && decodeWireEnvelope(envelopeBytes);
    if (!decoded || decoded.bytesRead !== envelopeBytes!.length)
        throw new Error("Invalid secure init payload envelope.");
    return { credential: requiredString(credential, "Credential"), envelope: decoded.envelope };
}

export function encodeSecureRecordPayload(envelope?: Envelope, credential?: string): Uint8Array {
    const writer = protobuf.Writer.create();
    if (envelope !== undefined) writer.uint32(10).bytes(encodeWireEnvelope(envelope));
    if (credential !== undefined && credential.length > 0) writer.uint32(18).string(credential);
    return writer.finish();
}

export function decodeSecureRecordPayload(bytes: Uint8Array): {
    envelope?: Envelope;
    credential?: string;
} {
    const reader = protobuf.Reader.create(bytes);
    let envelopeBytes: Uint8Array | undefined, credential: string | undefined;
    while (reader.pos < reader.len) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                envelopeBytes = reader.bytes();
                break;
            case 2:
                credential = reader.string();
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    let envelope: Envelope | undefined;
    if (envelopeBytes !== undefined && envelopeBytes.length > 0) {
        const decoded = decodeWireEnvelope(envelopeBytes);
        if (!decoded || decoded.bytesRead !== envelopeBytes.length)
            throw new Error("Invalid secure record payload envelope.");
        envelope = decoded.envelope;
    }
    return {
        ...(envelope === undefined ? {} : { envelope }),
        ...(credential !== undefined && credential.length > 0 ? { credential } : {}),
    };
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeWireEnvelope(envelope: Envelope): Uint8Array {
    const writer = encodeEnvelope(protobuf.Writer.create().fork(), envelope);
    if (writer.len > ENVELOPE_MAX_SIZE) throw new EnvelopeSizeError(writer.len);
    return writer.ldelim().finish();
}

export function decodeWireEnvelope(
    data: Uint8Array,
): { readonly bytesRead: number; readonly envelope: Envelope } | undefined {
    const reader = protobuf.Reader.create(data);
    let length: number;
    try {
        length = reader.uint32();
    } catch (error) {
        if (error instanceof RangeError) return undefined;
        throw error;
    }
    if (length > ENVELOPE_MAX_SIZE) throw new EnvelopeSizeError(length);
    if (reader.len - reader.pos < length) return undefined;
    const end = reader.pos + length;
    const value = decodeEnvelope(reader, end);
    return {
        bytesRead: reader.pos,
        envelope: {
            source: decodeAddress(value.source, "source"),
            dest: decodeAddress(value.dest, "dest"),
            packet: decodePacket(value.packet),
        },
    };
}

function encodeEnvelope(writer: protobuf.Writer, value: Envelope): protobuf.Writer {
    encodeAddress(writer.uint32(10).fork(), value.source).ldelim();
    encodeAddress(writer.uint32(18).fork(), value.dest).ldelim();
    encodePacket(writer.uint32(26).fork(), value.packet).ldelim();
    return writer;
}

function encodeAddress(writer: protobuf.Writer, value: Address): protobuf.Writer {
    writer.uint32(10).string(requiredString(value.host, "Envelope address.host"));
    writer.uint32(18).string(requiredString(value.port, "Envelope address.port"));
    return writer;
}

function encodePacket(writer: protobuf.Writer, value: Packet): protobuf.Writer {
    if (isSecurePacket(value)) {
        const secure = writer.uint32(26).fork();
        secure.uint32(8).uint32(requiredInteger(value.hops, "Hop count"));
        if (value.kind === "init") {
            const init = secure.uint32(18).fork();
            init.uint32(10).bytes(requiredBytes(value.sessionId, "Session id"));
            init.uint32(18).bytes(requiredBytes(value.senderKey, "Sender key"));
            init.uint32(26).bytes(requiredBytes(value.encapsulatedKey, "Encapsulated key"));
            init.uint32(34).bytes(requiredBytes(value.ciphertext, "Ciphertext"));
            init.ldelim();
        } else if (value.kind === "record") {
            const record = secure.uint32(26).fork();
            record.uint32(10).bytes(requiredBytes(value.sessionId, "Session id"));
            record.uint32(16).uint64(requiredInteger(value.sequence, "Sequence"));
            record.uint32(26).bytes(requiredBytes(value.ciphertext, "Ciphertext"));
            record.ldelim();
        } else {
            throw new Error("Unsupported secure packet kind.");
        }
        secure.ldelim();
        return writer;
    }
    const packet = Input.record(value, "Packet");
    if (packet.protocol === "stream" && packet.type === "data" && packet.bytes !== undefined) {
        if (packet.message !== undefined)
            throw new Error("Stream DATA cannot contain both bytes and message.");
        const stream = writer.uint32(18).fork();
        stream.uint32(10).string(requiredString(packet.id, "Stream id"));
        stream.uint32(16).uint64(requiredInteger(packet.seq, "Stream seq"));
        stream.uint32(26).bytes(requiredBytes(packet.bytes, "Stream bytes"));
        stream.ldelim();
        return writer;
    }
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error("Packet is not JSON serializable.");
    // Strings and bytes have the same protobuf length-delimited representation.
    // Write UTF-8 directly into the final output instead of an intermediate array.
    writer.uint32(10).string(json);
    return writer;
}

function decodeEnvelope(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = {};
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.source = decodeWireAddress(reader, readEnd(reader));
                break;
            case 2:
                value.dest = decodeWireAddress(reader, readEnd(reader));
                break;
            case 3:
                value.packet = decodePacketMessage(reader, readEnd(reader));
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodeWireAddress(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = {};
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.host = reader.string();
                break;
            case 2:
                value.port = reader.string();
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodePacketMessage(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = {};
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.json = reader.bytes();
                value.value = "json";
                break;
            case 2:
                value.streamData = decodeStreamData(reader, readEnd(reader));
                value.value = "streamData";
                break;
            case 3:
                value.secure = decodeSecurePacket(reader, readEnd(reader));
                value.value = "secure";
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodeSecurePacket(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = { hops: 0 };
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.hops = reader.uint32();
                break;
            case 2:
                value.init = decodeSecureInit(reader, readEnd(reader));
                value.body = "init";
                break;
            case 3:
                value.record = decodeSecureRecord(reader, readEnd(reader));
                value.body = "record";
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodeSecureInit(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = {};
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.sessionId = reader.bytes();
                break;
            case 2:
                value.senderKey = reader.bytes();
                break;
            case 3:
                value.encapsulatedKey = reader.bytes();
                break;
            case 4:
                value.ciphertext = reader.bytes();
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodeSecureRecord(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = { sequence: 0 };
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.sessionId = reader.bytes();
                break;
            case 2:
                value.sequence = uint64Number(reader.uint64());
                break;
            case 3:
                value.ciphertext = reader.bytes();
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodeStreamData(reader: protobuf.Reader, end: number): Record<string, unknown> {
    const value: Record<string, unknown> = {};
    while (reader.pos < end) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1:
                value.id = reader.string();
                break;
            case 2:
                value.seq = uint64Number(reader.uint64());
                break;
            case 3:
                value.data = reader.bytes();
                break;
            default:
                reader.skipType(tag & 7);
        }
    }
    return value;
}

function readEnd(reader: protobuf.Reader): number {
    const length = reader.uint32();
    const end = reader.pos + length;
    if (end > reader.len) throw new RangeError("index out of range");
    return end;
}

function uint64Number(value: number | { toString(): string }): number {
    return typeof value === "number" ? value : Number(value.toString());
}

function decodePacket(value: unknown): Packet {
    const packet = Input.record(value, "Packet");
    if (packet.value === "secure") {
        const secure = Input.record(packet.secure, "Secure packet");
        const hops = requiredInteger(secure.hops, "Hop count");
        if (secure.body === "init") {
            const init = Input.record(secure.init, "Secure init");
            return {
                protocol: "secure",
                kind: "init",
                sessionId: requiredBytes(init.sessionId, "Session id").slice(),
                senderKey: requiredBytes(init.senderKey, "Sender key").slice(),
                encapsulatedKey: requiredBytes(init.encapsulatedKey, "Encapsulated key").slice(),
                ciphertext: requiredBytes(init.ciphertext, "Ciphertext").slice(),
                hops,
            } satisfies SecurePacket;
        }
        if (secure.body === "record") {
            const record = Input.record(secure.record, "Secure record");
            return {
                protocol: "secure",
                kind: "record",
                sessionId: requiredBytes(record.sessionId, "Session id").slice(),
                sequence: requiredInteger(record.sequence, "Sequence"),
                ciphertext: requiredBytes(record.ciphertext, "Ciphertext").slice(),
                hops,
            } satisfies SecurePacket;
        }
        throw new Error("Secure packet body is missing.");
    }
    if (packet.value === "streamData") {
        const data = Input.record(packet.streamData, "Stream DATA");
        return {
            protocol: "stream",
            type: "data",
            id: requiredString(data.id, "Stream id"),
            seq: requiredInteger(data.seq, "Stream seq"),
            bytes: Uint8Array.from(requiredBytes(data.data, "Stream bytes")),
        };
    }
    if (packet.value === "json") {
        const data = requiredBytes(packet.json, "Packet JSON");
        const decoded = JSON.parse(decoder.decode(data)) as Packet;
        if (isSecurePacket(decoded)) throw new Error("Secure packet requires binary encoding.");
        return decoded;
    }
    throw new Error("Packet value is missing.");
}

function decodeAddress(value: unknown, name: string): Address {
    const address = Input.record(value, `Envelope ${name}`);
    return {
        host: requiredString(address.host, `Envelope ${name}.host`),
        port: requiredString(address.port, `Envelope ${name}.port`),
    };
}

function requiredString(value: unknown, name: string): string {
    if (typeof value !== "string" || value.length === 0)
        throw new Error(`${name} must be a non-empty string.`);
    return value;
}

function requiredInteger(value: unknown, name: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw new Error(`${name} must be a non-negative safe integer.`);
    return value;
}

function requiredBytes(value: unknown, name: string): Uint8Array {
    if (!(value instanceof Uint8Array)) throw new Error(`${name} must be bytes.`);
    return value;
}
