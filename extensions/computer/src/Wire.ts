import {
    BinaryWireDecoder,
    WireKind,
    decodeWireMessage,
    encodeWireMessage,
    encodeWireRecord,
    type WireRecord,
} from "@portable-devshell/shared";

/**
 * Length-prefixed binary wire records shared between Control, Worker Helper, and WebUI.
 * Frame bytes never enter JSON serialization.
 */
export { WireKind, type WireRecord };
export const FrameEncoding = { jpeg: 0, webp: 1, h264: 2 } as const;

const FRAME_HEADER = 13; // width(u32) + height(u32) + scaleMilli(u32) + encoding(u8)
const MAX_RECORD = 16 * 1024 * 1024;
const LABEL = "Computer";

export interface DecodedFrame {
    width: number;
    height: number;
    scale: number;
    encoding: number;
    payload: Uint8Array;
}

export function encodeRecord(kind: number, data: Uint8Array): Uint8Array {
    return encodeWireRecord(kind, data, MAX_RECORD, LABEL);
}

export function encodeMessage(value: unknown): Uint8Array {
    return encodeWireMessage(value, MAX_RECORD, LABEL);
}

export function decodeMessage(record: WireRecord): unknown {
    return decodeWireMessage(record);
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

export class WireDecoder extends BinaryWireDecoder {
    constructor() {
        super(MAX_RECORD, LABEL);
    }
}
