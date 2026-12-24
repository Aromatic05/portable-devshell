import {
    BinaryWireDecoder,
    decodeWireMessage,
    encodeWireMessage,
    encodeWireRecord,
    type WireRecord,
} from "@portable-devshell/shared";

/** Length-prefixed binary framing shared between Control and Worker Web helper. */
export const WireKind = { message: 0 } as const;
export type { WireRecord };

const MAX_RECORD = 16 * 1024 * 1024;
const LABEL = "Web helper";

export function encodeRecord(kind: number, data: Uint8Array): Uint8Array {
    return encodeWireRecord(kind, data, MAX_RECORD, LABEL);
}

export function encodeMessage(value: unknown): Uint8Array {
    return encodeWireMessage(value, MAX_RECORD, LABEL);
}

export function decodeMessage(record: WireRecord): unknown {
    return decodeWireMessage(record);
}

export class WireDecoder extends BinaryWireDecoder {
    constructor() {
        super(MAX_RECORD, LABEL);
    }
}
