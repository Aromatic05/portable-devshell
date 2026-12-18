/** Length-prefixed binary framing shared between Control and Worker Web helper. */
export const WireKind = { message: 0 } as const;
const HEADER = 5;
const MAX_RECORD = 16 * 1024 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface WireRecord {
    kind: number;
    data: Uint8Array;
}

export function encodeRecord(kind: number, data: Uint8Array): Uint8Array {
    if (data.length > MAX_RECORD) throw new RangeError("Web helper record is too large.");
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

const EMPTY_BUFFER = new Uint8Array(0);
const COMPACT_BUFFER_MIN_BYTES = 4096;

export class WireDecoder {
    #rest: Uint8Array = EMPTY_BUFFER;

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
            if (length > MAX_RECORD) throw new RangeError("Web helper record is too large.");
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
