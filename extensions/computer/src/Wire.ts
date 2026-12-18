/**
 * Length-prefixed binary wire records shared between Control, Worker Helper, and WebUI.
 * Frame bytes never enter JSON serialization.
 */
export const WireKind = { message: 0, frame: 1 } as const;
export const FrameEncoding = { jpeg: 0, webp: 1, h264: 2 } as const;

const HEADER = 5;
const FRAME_HEADER = 13; // width(u32) + height(u32) + scaleMilli(u32) + encoding(u8)
const MAX_RECORD = 16 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface WireRecord {
    kind: number;
    data: Uint8Array;
}

export interface DecodedFrame {
    width: number;
    height: number;
    scale: number;
    encoding: number;
    payload: Uint8Array;
}

export function encodeRecord(kind: number, data: Uint8Array): Uint8Array {
    if (data.length > MAX_RECORD) throw new RangeError("Computer record is too large.");
    const packet = new Uint8Array(HEADER + data.length);
    packet[0] = kind;
    new DataView(packet.buffer).setUint32(1, data.length);
    packet.set(data, HEADER);
    return packet;
}

export function encodeMessage(value: unknown): Uint8Array {
    return encodeRecord(WireKind.message, textEncoder.encode(JSON.stringify(value)));
}

export function decodeMessage(record: WireRecord): unknown {
    return JSON.parse(textDecoder.decode(record.data));
}

export function encodeFrame(
    width: number,
    height: number,
    payload: Uint8Array,
    options: { scale?: number; encoding?: number } = {},
): Uint8Array {
    const scaleMilli = Math.max(100, Math.round((options.scale ?? 1) * 1000));
    const encoding = options.encoding ?? FrameEncoding.jpeg;
    const data = new Uint8Array(FRAME_HEADER + payload.length);
    const view = new DataView(data.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    view.setUint32(8, scaleMilli);
    data[12] = encoding;
    data.set(payload, FRAME_HEADER);
    return encodeRecord(WireKind.frame, data);
}

export function decodeFrame(data: Uint8Array): DecodedFrame {
    if (data.length < FRAME_HEADER) throw new Error("Incomplete computer frame.");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return {
        width: view.getUint32(0),
        height: view.getUint32(4),
        scale: view.getUint32(8) / 1000,
        encoding: data[12]!,
        payload: data.subarray(FRAME_HEADER),
    };
}

const EMPTY_BUFFER = new Uint8Array(0);
const COMPACT_BUFFER_MIN_BYTES = 4096;

export class WireDecoder {
    #rest: Uint8Array = EMPTY_BUFFER;

    get bufferedBytes(): number {
        return this.#rest.byteLength;
    }

    push(chunk: Uint8Array): WireRecord[] {
        const bytes = new Uint8Array(this.#rest.length + chunk.length);
        bytes.set(this.#rest);
        bytes.set(chunk, this.#rest.length);
        const records: WireRecord[] = [];
        let offset = 0;
        while (bytes.length - offset >= HEADER) {
            const length = new DataView(bytes.buffer, bytes.byteOffset + offset, HEADER).getUint32(
                1,
            );
            if (length > MAX_RECORD) throw new RangeError("Computer record is too large.");
            const end = offset + HEADER + length;
            if (end > bytes.length) break;
            records.push({ kind: bytes[offset]!, data: bytes.subarray(offset + HEADER, end) });
            offset = end;
        }
        const rest = bytes.subarray(offset);
        if (rest.byteLength === 0) {
            this.#rest = EMPTY_BUFFER;
        } else if (
            rest.buffer.byteLength > Math.max(COMPACT_BUFFER_MIN_BYTES, rest.byteLength * 4)
        ) {
            this.#rest = rest.slice();
        } else {
            this.#rest = rest;
        }
        return records;
    }
}
