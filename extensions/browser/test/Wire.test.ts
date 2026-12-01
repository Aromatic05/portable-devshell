import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    WireDecoder,
    WireKind,
    decodeFrame,
    decodeMessage,
    encodeFrame,
    encodeMessage,
} from "../src/Wire.js";

describe("WireDecoder", () => {
    it("decodes messages and frames split across arbitrary chunks", () => {
        const msg = encodeMessage({ id: 1, result: "ok" });
        const frame = encodeFrame(640, 480, new Uint8Array([0xff, 0xd8, 1, 2, 3]));
        const combined = new Uint8Array(msg.length + frame.length);
        combined.set(msg, 0);
        combined.set(frame, msg.length);

        const decoder = new WireDecoder();
        const records = [];
        for (let i = 0; i < combined.length; i += 3) {
            records.push(...decoder.push(combined.subarray(i, i + 3)));
        }
        assert.equal(records.length, 2);
        assert.equal(records[0]!.kind, WireKind.message);
        assert.deepEqual(decodeMessage(records[0]!), { id: 1, result: "ok" });
        assert.equal(records[1]!.kind, WireKind.frame);
        const decoded = decodeFrame(records[1]!.data);
        assert.equal(decoded.width, 640);
        assert.equal(decoded.height, 480);
        assert.deepEqual([...decoded.jpeg], [0xff, 0xd8, 1, 2, 3]);
        assert.equal(decoder.bufferedBytes, 0);
        assert.equal(decoder.backingBufferBytes, 0);
    });

    it("releases large backing buffers when no bytes remain", () => {
        const decoder = new WireDecoder();
        const bigPayload = new Uint8Array(256 * 1024);
        bigPayload.fill(0xab);
        const packet = encodeFrame(1280, 720, bigPayload);

        const records = decoder.push(packet);
        assert.equal(records.length, 1);
        assert.equal(decoder.bufferedBytes, 0);
        assert.equal(decoder.backingBufferBytes, 0);
    });

    it("copies small trailing bytes into a compact buffer instead of pinning a large buffer", () => {
        const decoder = new WireDecoder();
        const bigPayload = new Uint8Array(256 * 1024);
        bigPayload.fill(0xcd);
        const first = encodeFrame(1280, 720, bigPayload);
        const second = encodeMessage({ id: 42, ok: true });
        const splitAt = 7;

        const combined = new Uint8Array(first.length + splitAt);
        combined.set(first, 0);
        combined.set(second.subarray(0, splitAt), first.length);

        const firstBatch = decoder.push(combined);
        assert.equal(firstBatch.length, 1);
        assert.equal(firstBatch[0]!.kind, WireKind.frame);
        assert.equal(decoder.bufferedBytes, splitAt);
        assert.equal(decoder.backingBufferBytes, splitAt);

        const secondBatch = decoder.push(second.subarray(splitAt));
        assert.equal(secondBatch.length, 1);
        assert.deepEqual(decodeMessage(secondBatch[0]!), { id: 42, ok: true });
        assert.equal(decoder.bufferedBytes, 0);
        assert.equal(decoder.backingBufferBytes, 0);
    });
});
