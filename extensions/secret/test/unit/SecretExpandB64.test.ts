import assert from "node:assert/strict";
import test from "node:test";
import {
    createSecretRewrite,
    expandSecretReferences,
    maskSecretValues,
    secretReferenceNames,
} from "../../src/builtin/rewrite/SecretRewrite.ts";

const SEC = `$` + `{SECRET:`;
const SECB64 = `$` + `{SECRET_B64:`;

test("SecretExpand supports UTF-8, Base64, binary guard, and escaped literals", () => {
    const escapedText = `doc example \\${SEC}KEY} and \\${SECB64}BIN} plus ${SEC}REAL} and \\\\${SEC}REAL} and \\\\\\${SEC}KEY}`;
    assert.deepEqual(secretReferenceNames(escapedText), ["REAL"]);

    const expanded = expandSecretReferences(
        escapedText,
        {
            REAL: { base64: Buffer.from("live-val").toString("base64"), utf8: "live-val" },
        },
        "inst-a",
    );
    assert.equal(expanded, `doc example ${SEC}KEY} and ${SECB64}BIN} plus live-val and \\live-val and \\${SEC}KEY}`);

    const binBytes = Buffer.from([0x00, 0xff, 0x01, 0x02]);
    const binB64 = binBytes.toString("base64");
    assert.equal(
        expandSecretReferences(`${SECB64}BIN}`, { BIN: { base64: binB64 } }, "inst-a"),
        binB64,
    );
    assert.throws(
        () => expandSecretReferences(`${SEC}BIN}`, { BIN: { base64: binB64 } }, "inst-a"),
        /secret\.binaryRequiresBase64OrFile/,
    );
});

test("SecretMask masks both plaintext and base64 representations without touching placeholders", () => {
    const raw = "line1\n'quote' $var";
    const b64 = Buffer.from(raw, "utf8").toString("base64");
    const masked = maskSecretValues(
        `raw=${raw} b64=${b64} ref=${SEC}KEY} ref64=${SECB64}KEY}`,
        { KEY: { base64: b64, utf8: raw } },
    );
    assert.equal(
        masked,
        `raw=${SEC}KEY} b64=${SECB64}KEY} ref=${SEC}KEY} ref64=${SECB64}KEY}`,
    );
});

test("createSecretRewrite unescapes literals without calling requestInterface when no unescaped refs exist", async () => {
    const binding = createSecretRewrite();
    let called = false;
    const result = await binding(
        {
            callId: "c1",
            direction: "inbound",
            value: {
                context: { instance: "inst-a", source: "cli" },
                kind: "call",
                payload: { content: `keep \\${SEC}KEY} literal` },
                toolName: "file_edit",
            },
        },
        {
            requestInterface: async () => {
                called = true;
                return {};
            },
            signal: new AbortController().signal,
        },
    );
    assert.equal(called, false);
    assert.deepEqual(result.payload, { content: `keep ${SEC}KEY} literal` });
});
