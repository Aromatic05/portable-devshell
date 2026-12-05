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

export interface SecurePacket {
    readonly protocol: "secure";
    readonly senderKey: Uint8Array;
    readonly encapsulatedKey: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly hops: number;
}

export function isSecurePacket(packet: Packet): packet is SecurePacket {
    return typeof packet === "object" && packet !== null &&
        (packet as { protocol?: unknown }).protocol === "secure";
}

export function encodeSecurePayload(credential: string, sequence: number, envelope: Envelope): Uint8Array {
    return protobuf.Writer.create().uint32(10).string(credential)
        .uint32(16).uint64(sequence).uint32(26).bytes(encodeWireEnvelope(envelope)).finish();
}

export function decodeSecurePayload(bytes: Uint8Array): { credential: string; sequence: number; envelope: Envelope } {
    const reader = protobuf.Reader.create(bytes);
    let credential: unknown, sequence: unknown, envelopeBytes: Uint8Array | undefined;
    while (reader.pos < reader.len) {
        const tag = reader.uint32();
        switch (tag >>> 3) {
            case 1: credential = reader.string(); break;
            case 2: sequence = uint64Number(reader.uint64()); break;
            case 3: envelopeBytes = reader.bytes(); break;
            default: reader.skipType(tag & 7);
        }
    }
    const decoded = envelopeBytes && decodeWireEnvelope(envelopeBytes);
    if (!decoded || decoded.bytesRead !== envelopeBytes!.length)
        throw new Error("Invalid secure payload envelope.");
    return { credential: requiredString(credential, "Credential"),
        sequence: requiredInteger(sequence, "Sequence"), envelope: decoded.envelope };
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export function encodeWireEnvelope(envelope: Envelope): Uint8Array {
    const writer = encodeEnvelope(protobuf.Writer.create().fork(), envelope);
    if (writer.len > ENVELOPE_MAX_SIZE)
        throw new EnvelopeSizeError(writer.len);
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
    if (length > ENVELOPE_MAX_SIZE)
        throw new EnvelopeSizeError(length);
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

function encodeEnvelope(
    writer: protobuf.Writer,
    value: Envelope,
): protobuf.Writer {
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
        secure.uint32(10).bytes(requiredBytes(value.senderKey, "Sender key"));
        secure.uint32(18).bytes(requiredBytes(value.encapsulatedKey, "Encapsulated key"));
        secure.uint32(26).bytes(requiredBytes(value.ciphertext, "Ciphertext"));
        secure.uint32(32).uint32(requiredInteger(value.hops, "Hop count"));
        secure.ldelim();
        return writer;
    }
    const packet = asRecord(value, "Packet");
    if (
        packet.protocol === "stream" &&
        packet.type === "data" &&
        packet.bytes !== undefined
    ) {
        if (packet.message !== undefined)
            throw new Error(
                "Stream DATA cannot contain both bytes and message.",
            );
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

function decodeEnvelope(
    reader: protobuf.Reader,
    end: number,
): Record<string, unknown> {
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

function decodeWireAddress(
    reader: protobuf.Reader,
    end: number,
): Record<string, unknown> {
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

function decodePacketMessage(
    reader: protobuf.Reader,
    end: number,
): Record<string, unknown> {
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
            case 1: value.senderKey = reader.bytes(); break;
            case 2: value.encapsulatedKey = reader.bytes(); break;
            case 3: value.ciphertext = reader.bytes(); break;
            case 4: value.hops = reader.uint32(); break;
            default: reader.skipType(tag & 7);
        }
    }
    return value;
}

function decodeStreamData(
    reader: protobuf.Reader,
    end: number,
): Record<string, unknown> {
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
    const packet = asRecord(value, "Packet");
    if (packet.value === "secure") {
        const secure = asRecord(packet.secure, "Secure packet");
        return {
            protocol: "secure",
            senderKey: Uint8Array.from(requiredBytes(secure.senderKey, "Sender key")),
            encapsulatedKey: Uint8Array.from(requiredBytes(secure.encapsulatedKey, "Encapsulated key")),
            ciphertext: Uint8Array.from(requiredBytes(secure.ciphertext, "Ciphertext")),
            hops: requiredInteger(secure.hops, "Hop count"),
        } satisfies SecurePacket;
    }
    if (packet.value === "streamData") {
        const data = asRecord(packet.streamData, "Stream DATA");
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
    const address = asRecord(value, `Envelope ${name}`);
    return {
        host: requiredString(address.host, `Envelope ${name}.host`),
        port: requiredString(address.port, `Envelope ${name}.port`),
    };
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new Error(`${name} must be an object.`);
    return value as Record<string, unknown>;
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
    if (!(value instanceof Uint8Array))
        throw new Error(`${name} must be bytes.`);
    return value;
}
