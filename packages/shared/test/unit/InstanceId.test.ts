import assert from "node:assert/strict";
import test from "node:test";

import {
    createDefaultControlConfig,
    deriveCapabilityUuid,
    deriveLegacyInstanceUuid,
    isValidInstanceUuid,
    normalizeConfigInstanceDraft,
    parseConfigInstancePatch,
    resolveEffectiveInstanceId,
    uuidv5,
    validateConfigSemantics,
} from "../../src/index.js";

test("uuidv5 matches RFC 4122 test vector and derives deterministic legacy and capability UUIDs", () => {
    // RFC 4122 §4.3 DNS namespace + "www.widgets.com"
    assert.equal(
        uuidv5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.widgets.com"),
        "21f7f8de-8051-5b89-8680-0195ef798b6a",
    );

    const legacyA = deriveLegacyInstanceUuid("demo-local");
    const legacyA2 = deriveLegacyInstanceUuid("demo-local");
    const legacyB = deriveLegacyInstanceUuid("other-local");
    assert.equal(legacyA, legacyA2);
    assert.notEqual(legacyA, legacyB);
    assert.equal(isValidInstanceUuid(legacyA), true);
    assert.equal(legacyA[14], "5");

    const instanceUuid = "550e8400-e29b-41d4-a716-446655440000";
    const capArtifact = deriveCapabilityUuid(instanceUuid, "artifact");
    const capSkill = deriveCapabilityUuid(instanceUuid, "skill");
    assert.equal(capArtifact, deriveCapabilityUuid(instanceUuid, "artifact"));
    assert.notEqual(capArtifact, capSkill);
    assert.equal(isValidInstanceUuid(capArtifact), true);
    assert.equal(capArtifact[14], "5");
});

test("validateConfigSemantics rejects invalid UUIDs, duplicate persisted ids, and legacy fallback collisions", () => {
    const base = createDefaultControlConfig();
    const sharedId = "11111111-2222-4333-8444-555555555555";

    assert.throws(
        () =>
            validateConfigSemantics({
                ...base,
                instances: [
                    normalizeConfigInstanceDraft({
                        id: "not-a-uuid",
                        name: "bad-id",
                        provider: "local",
                    }),
                ],
            }),
        /must be a valid RFC 4122 UUID/u,
    );

    assert.throws(
        () =>
            validateConfigSemantics({
                ...base,
                instances: [
                    normalizeConfigInstanceDraft({
                        id: sharedId,
                        name: "box-one",
                        provider: "local",
                    }),
                    normalizeConfigInstanceDraft({
                        id: sharedId.toUpperCase(),
                        name: "box-two",
                        provider: "local",
                    }),
                ],
            }),
        /duplicates instance id of box-one/u,
    );

    // Persisted id colliding with another legacy unstamped instance's deterministic fallback UUID
    assert.throws(
        () =>
            validateConfigSemantics({
                ...base,
                instances: [
                    normalizeConfigInstanceDraft({
                        name: "legacy-box",
                        provider: "local",
                    }),
                    normalizeConfigInstanceDraft({
                        id: deriveLegacyInstanceUuid("legacy-box"),
                        name: "forged-box",
                        provider: "local",
                    }),
                ],
            }),
        /duplicates instance id of legacy-box/u,
    );

    // Patch rejects immutable id field
    assert.throws(
        () => parseConfigInstancePatch({ id: sharedId }),
        /is not supported/u,
    );

    const normalized = normalizeConfigInstanceDraft({
        id: sharedId.toUpperCase(),
        name: "box-one",
        provider: "local",
    });
    assert.equal(normalized.id, sharedId);
    assert.equal(resolveEffectiveInstanceId(normalized), sharedId);
});
