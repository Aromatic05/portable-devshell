import {
    BinaryWireDecoder,
    WireKind,
    decodeWireMessage,
    encodeWireMessage,
    encodeWireRecord,
    type WireRecord,
} from "@portable-devshell/shared";

/** Length-prefixed records; frame bytes never enter the JSON payload. */
export { WireKind, type WireRecord };

const MAX_RECORD = 8 * 1024 * 1024;
const LABEL = "Browser";

export function encodeRecord(kind: number, data: Uint8Array): Uint8Array {
    return encodeWireRecord(kind, data, MAX_RECORD, LABEL);
}

export function encodeMessage(value: unknown): Uint8Array {
    return encodeWireMessage(value, MAX_RECORD, LABEL);
}

export function decodeMessage(record: WireRecord): unknown {
    return decodeWireMessage(record);
}

export function encodeFrame(width: number, height: number, jpeg: Uint8Array): Uint8Array {
    const data = new Uint8Array(8 + jpeg.length);
    const view = new DataView(data.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    data.set(jpeg, 8);
    return encodeRecord(WireKind.frame, data);
}

export function decodeFrame(data: Uint8Array) {
    if (data.length < 8) throw new Error("Incomplete browser frame.");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { width: view.getUint32(0), height: view.getUint32(4), jpeg: data.subarray(8) };
}

export class WireDecoder extends BinaryWireDecoder {
    constructor() {
        super(MAX_RECORD, LABEL);
    }
}
