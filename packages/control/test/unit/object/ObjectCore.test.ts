import assert from "node:assert/strict";
import test from "node:test";

import { deriveCapabilityUuid } from "@portable-devshell/shared";

import {
    ObjectError,
    createObjectCore,
    intersectBundlePermissions,
    intersectDelegationCeilings,
    isOwnerPrincipal,
    spaceKeyOf,
} from "../../../src/object/Public.js";
import type {
    ObjectDefinition,
    Principal,
} from "../../../src/object/Api.js";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const UUID_B_NEW = "44444444-4444-4444-8444-444444444444";

const FILE_DEF: ObjectDefinition = {
    id: "file",
    kind: "capability",
    methods: [
        { name: "read", requiresWorkspace: true, visibility: "caller" },
        { mutating: true, name: "write", requiresWorkspace: true, visibility: "caller" },
    ],
    scope: "instance",
};

const SECRET_DEF: ObjectDefinition = {
    id: "secret",
    kind: "capability",
    methods: [
        { name: "get", visibility: "caller" },
        { mutating: true, name: "set", visibility: "owner" },
    ],
    scope: "instance",
};

const ARTIFACT_DEF: ObjectDefinition = {
    id: "artifact",
    kind: "capability",
    methods: [
        { mutating: true, name: "share", visibility: "caller" },
        { maintenanceWhenDisabled: true, name: "shares", visibility: "caller" },
        { maintenanceWhenDisabled: true, mutating: true, name: "revoke", visibility: "caller" },
    ],
    scope: "instance",
};

const CONTROL_INSTANCES_DEF: ObjectDefinition = {
    id: "control.instances",
    kind: "control",
    methods: [
        { mutating: true, name: "create", visibility: "owner" },
        { name: "list", visibility: "owner" },
    ],
    scope: "control",
};

const CONTEXT_DEF: ObjectDefinition = {
    id: "context",
    kind: "context",
    methods: [
        { name: "info", visibility: "caller" },
        { mutating: true, name: "mask", visibility: "context" },
    ],
    scope: "context",
};

function ownerRoot(
    channel: "local-socket" | "oauth2" | "bearer-token" | "pair-code" | "web-session" = "local-socket",
): Principal {
    return {
        actor: { channel, kind: "owner", subjectId: `owner:${channel}` },
        audience: "human",
        effectiveSpace: { kind: "root" },
    };
}

function modelInContext(
    ctxId: string,
    entryInstanceId: string,
    entryInstanceName: string,
    stateless = false,
): Principal {
    return {
        actor: {
            entryInstanceId,
            entryInstanceName,
            kind: "mcp-client",
            subjectId: "client-1",
        },
        audience: "model",
        effectiveSpace: {
            ctxId,
            entryInstanceId,
            entryInstanceName,
            kind: "context",
            ...(stateless ? { stateless: true } : {}),
        },
    };
}

function setupFixture() {
    const core = createObjectCore();
    core.registry.registerDefinition(FILE_DEF);
    core.registry.registerDefinition(SECRET_DEF);
    core.registry.registerDefinition(ARTIFACT_DEF);
    core.registry.registerDefinition(CONTROL_INSTANCES_DEF);
    core.registry.registerDefinition(CONTEXT_DEF);

    core.registry.upsertControlObject("instances", "control.instances");
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B,
        name: "box-b",
        provider: "ssh",
        remoteAcl: ["box-c"], // Must NOT transitively grant box-c to box-a!
    });
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_C,
        name: "box-c",
        provider: "ssh",
        remoteAcl: [],
    });

    for (const id of [UUID_A, UUID_B, UUID_C]) {
        core.registry.upsertCapability({ capabilityId: "file", definitionId: "file", instanceId: id });
        core.registry.upsertCapability({ capabilityId: "secret", definitionId: "secret", instanceId: id });
        core.registry.upsertCapability({ capabilityId: "artifact", definitionId: "artifact", instanceId: id });
    }

    core.registry.upsertContext({ ctxId: "ctx-1", entryInstanceId: UUID_A });
    core.registry.upsertContext({ ctxId: "ctx-2", entryInstanceId: UUID_A });
    core.registry.upsertContext({
        ctxId: "stateless-a",
        entryInstanceId: UUID_A,
        stateless: true,
    });

    core.dispatcher.registerHandler("file", (handle, method, input) => ({
        input,
        instanceId: handle.instanceId ?? null,
        instanceName: handle.instanceName ?? null,
        method,
        uuid: handle.uuid,
    }));
    core.dispatcher.registerHandler("secret", (handle, method) => ({
        instanceId: handle.instanceId ?? null,
        method,
    }));
    core.dispatcher.registerHandler("artifact", (handle, method) => ({
        disabledMaintenanceFacet: handle.disabledMaintenanceFacet === true,
        instanceId: handle.instanceId ?? null,
        method,
    }));
    core.dispatcher.registerHandler("control.instances", (_handle, method) => ({
        controlMethod: method,
    }));
    core.dispatcher.registerHandler("context", (handle, method) => ({
        ctxId: handle.ctxId ?? null,
        method,
        path: handle.path,
    }));

    return core;
}

test("ObjectRegistry derives deterministic capability UUIDs and isolates definitionRevision from policyEpoch", () => {
    const core = setupFixture();
    const initialDefRev = core.registry.definitionRevision;
    const capB = core.registry.getCapability(UUID_B, "artifact")!;
    assert.equal(capB.uuid, deriveCapabilityUuid(UUID_B, "artifact"));

    // Changing capability status or instance policy bumps policyEpoch, NOT definitionRevision.
    const epochBefore = core.registry.policyEpoch;
    core.registry.setCapabilityStatus(UUID_B, "artifact", "disabled");
    assert.equal(core.registry.definitionRevision, initialDefRev);
    assert.ok(core.registry.policyEpoch > epochBefore);
    core.dispose();
});

test("entry security.remote is non-transitive and tightening ACL immediately invalidates bindings and handles", async () => {
    const core = setupFixture();
    const model = modelInContext("ctx-1", UUID_A, "box-a");

    // Non-transitivity: A allows B, B allows C, but A cannot resolve or invoke C.
    assert.equal(
        core.dispatcher.explain(model, "/instances/box-c/file", "read").layer,
        "remote-acl",
    );
    assert.throws(
        () => core.dispatcher.resolve(model, "/instances/box-c/file"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path" &&
            error.details?.targetUuid === undefined &&
            error.message === 'Resource "/instances/box-c/file" was not found.',
    );

    // Explicit bind-bundle on B works within A's ACL.
    core.projection.setRef("ctx-1", {
        alias: "ih-b",
        kind: "bind-bundle",
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });
    const handleB = core.dispatcher.resolve(model, "/instances/ih-b/file");
    assert.equal(handleB.instanceId, UUID_B);
    assert.equal(handleB.workspace, "/srv/b");

    const okResult = await core.dispatcher.invoke(model, handleB, "read", { path: "README.md" });
    assert.deepEqual(okResult, {
        input: { path: "README.md" },
        instanceId: UUID_B,
        instanceName: "box-b",
        method: "read",
        uuid: deriveCapabilityUuid(UUID_B, "file"),
    });

    // Tighten A's security.remote to [] -> B disappears immediately and old handle fails.
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: [],
    });

    assert.equal(
        core.dispatcher.visibleObjects(model).some((entry) => entry.handle.instanceId === UUID_B),
        false,
    );
    assert.equal(core.dispatcher.explain(model, handleB, "read").layer, "remote-acl");
    await assert.rejects(
        core.dispatcher.invoke(model, handleB, "read", { path: "README.md" }),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path" &&
            error.details?.targetUuid === undefined,
    );
    assert.equal(
        core.dispatcher.explain(model, "/instances/ih-b/file", "read").layer,
        "remote-acl",
    );
    assert.throws(
        () => core.dispatcher.resolve(model, "/instances/ih-b/file"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );
    core.dispose();
});

test("monotonic mask overrides aliases, explicit bindings, and handles by target UUID", async () => {
    const core = setupFixture();
    const model = modelInContext("ctx-2", UUID_A, "box-a");
    core.projection.setRef("ctx-2", {
        alias: "ih-b",
        kind: "bind-bundle",
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });
    const handleB = core.dispatcher.resolve(model, "/instances/ih-b/file");

    core.projection.maskInstance("ctx-2", UUID_B);
    assert.equal(core.projection.isMasked("ctx-2", UUID_B), true);
    assert.deepEqual(core.projection.referencingContexts(UUID_B), ["ctx-2"]);

    // Masked target cannot be rebound, resolved by name/alias, or invoked via old handle.
    assert.throws(
        () =>
            core.projection.setRef("ctx-2", {
                kind: "bind-bundle",
                targetInstanceId: UUID_B,
            }),
        (error: unknown) => error instanceof ObjectError && error.layer === "mask",
    );
    assert.equal(
        core.dispatcher.explain(model, "/instances/box-b/file", "read").layer,
        "mask",
    );
    assert.throws(
        () => core.dispatcher.resolve(model, "/instances/box-b/file"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );
    assert.throws(
        () => core.dispatcher.resolve(model, "/instances/ih-b/file"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );
    assert.equal(core.dispatcher.explain(model, handleB, "read").layer, "mask");
    await assert.rejects(
        core.dispatcher.invoke(model, handleB, "read", {}),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );

    // Even after renaming box-b -> box-b-2 (same UUID), mask still blocks it!
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["*"],
    });
    core.registry.renameInstance(UUID_B, "box-b-2");
    assert.equal(
        core.dispatcher.explain(model, "/instances/box-b-2/file", "read").layer,
        "mask",
    );
    assert.throws(
        () => core.dispatcher.resolve(model, "/instances/box-b-2/file"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );
    core.dispose();
});

test("Owner parity across channels, /control and /contexts isolation, and plugin delegation intersection", async () => {
    const core = setupFixture();
    const localOwner = ownerRoot("local-socket");
    const remoteOAuthOwner = ownerRoot("oauth2");
    const remoteTokenOwner = ownerRoot("bearer-token");
    assert.equal(isOwnerPrincipal(localOwner), true);
    assert.equal(isOwnerPrincipal(remoteOAuthOwner), true);

    // Local and remote Owners execute identical /control and /contexts operations.
    for (const owner of [localOwner, remoteOAuthOwner, remoteTokenOwner]) {
        assert.deepEqual(
            await core.dispatcher.invoke(owner, "/control/instances", "create", {}),
            { controlMethod: "create" },
        );
        assert.deepEqual(
            await core.dispatcher.invoke(owner, "/contexts/ctx-1", "info", {}),
            { ctxId: "ctx-1", method: "info", path: "/contexts/ctx-1" },
        );
    }

    // Context space cannot access /control/* or /contexts/*, only /context.
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    assert.throws(
        () => core.dispatcher.resolve(model, "/control/instances"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );
    assert.throws(
        () => core.dispatcher.resolve(model, "/contexts/ctx-1"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );
    assert.deepEqual(
        await core.dispatcher.invoke(model, "/context", "info", {}),
        { ctxId: "ctx-1", method: "info", path: "/context" },
    );

    // Non-owner actor attempting to spoof root space is rejected.
    const spoofedRoot: Principal = {
        actor: model.actor,
        audience: "model",
        effectiveSpace: { kind: "root" },
    };
    assert.equal(
        core.dispatcher.explain(spoofedRoot, "/control/instances", "list").layer,
        "space",
    );
    assert.throws(
        () => core.dispatcher.resolve(spoofedRoot, "/control/instances"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );

    // Plugin granted only file.read invoked by either local or remote Owner
    // cannot escalate to secret.get, file.write, or /control/instances.create.
    const pluginCeiling = { allowedCapabilities: { file: ["read"] } };
    for (const parentOwner of [localOwner, remoteOAuthOwner]) {
        const delegatedPrincipal: Principal = {
            actor: {
                extensionId: "readonly-helper",
                kind: "extension",
                parentActor: parentOwner.actor,
            },
            audience: "human",
            delegationCeiling: pluginCeiling,
            effectiveSpace: parentOwner.effectiveSpace,
        };
        assert.deepEqual(
            await core.dispatcher.invoke(delegatedPrincipal, "/instances/box-a/file", "read", {}),
            {
                input: {},
                instanceId: UUID_A,
                instanceName: "box-a",
                method: "read",
                uuid: deriveCapabilityUuid(UUID_A, "file"),
            },
        );
        await assert.rejects(
            core.dispatcher.invoke(delegatedPrincipal, "/instances/box-a/file", "write", {}),
            (error: unknown) =>
                error instanceof ObjectError &&
                error.code === "object.permissionDenied" &&
                error.layer === "delegation",
        );
        await assert.rejects(
            core.dispatcher.invoke(delegatedPrincipal, "/instances/box-a/secret", "get", {}),
            (error: unknown) =>
                error instanceof ObjectError &&
                error.code === "object.permissionDenied" &&
                error.layer === "delegation",
        );
        await assert.rejects(
            core.dispatcher.invoke(delegatedPrincipal, "/control/instances", "create", {}),
            (error: unknown) =>
                error instanceof ObjectError &&
                error.code === "object.permissionDenied" &&
                error.layer === "delegation",
        );
    }

    // Chained plugin delegation intersects monotonically and never widens upstream ceilings.
    const chained = intersectDelegationCeilings(
        { allowedCapabilities: { file: ["read"] } },
        { allowControl: true, allowedCapabilities: { file: "*", secret: "*" } },
    );
    assert.equal(chained.allowControl, false);
    assert.equal(chained.allowContexts, false);
    assert.equal(Object.getPrototypeOf(chained.allowedCapabilities), null);
    assert.deepEqual(Object.entries(chained.allowedCapabilities), [["file", ["read"]]]);
    core.dispose();
});

test("disabled capability unmounts in Context space but preserves Owner maintenance Facet in root space", async () => {
    const core = setupFixture();
    const owner = ownerRoot();
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    const modelArtifactHandle = core.dispatcher.resolve(model, "/instances/box-a/artifact");

    core.registry.setCapabilityStatus(UUID_A, "artifact", "disabled");

    // Model context space completely unmounts disabled capability; old handle fails with NotFound.
    assert.throws(
        () => core.dispatcher.resolve(model, "/instances/box-a/artifact"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );
    await assert.rejects(
        core.dispatcher.invoke(model, modelArtifactHandle, "shares", {}),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );

    // Owner root space keeps disabled maintenance Facet: shares/revoke work, share is denied.
    const ownerHandle = core.dispatcher.resolve(owner, "/instances/box-a/artifact");
    assert.equal(ownerHandle.disabledMaintenanceFacet, true);
    assert.deepEqual(
        await core.dispatcher.invoke(owner, ownerHandle, "revoke", {}),
        { disabledMaintenanceFacet: true, instanceId: UUID_A, method: "revoke" },
    );
    await assert.rejects(
        core.dispatcher.invoke(owner, ownerHandle, "share", {}),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.permissionDenied" &&
            error.layer === "status",
    );

    // Discovery view differentiates audiences: human sees restricted share with reason, model sees nothing.
    const humanArtifact = core.dispatcher
        .visibleObjects(owner)
        .find((entry) => entry.handle.path === "/instances/box-a/artifact");
    assert.ok(humanArtifact !== undefined);
    assert.equal(humanArtifact.disabledMaintenanceFacet, true);
    const shareMethod = humanArtifact.methods.find((m) => m.descriptor.name === "share")!;
    assert.equal(shareMethod.allowed, false);
    assert.match(shareMethod.deniedReason!, /only maintenance methods/u);
    assert.equal(
        core.dispatcher
            .visibleObjects(model)
            .some((entry) => entry.handle.path === "/instances/box-a/artifact"),
        false,
    );
    core.dispose();
});

test("rename preserves UUID handle identity while delete+recreate with same name invalidates old handles", async () => {
    const core = setupFixture();
    const owner = ownerRoot();
    const handleB = core.dispatcher.resolve(owner, "/instances/box-b/file");

    // Rename preserves UUID -> handle remains valid.
    core.registry.renameInstance(UUID_B, "box-b-renamed");
    assert.deepEqual(
        await core.dispatcher.invoke(owner, handleB, "read", {}),
        {
            input: {},
            instanceId: UUID_B,
            instanceName: "box-b-renamed",
            method: "read",
            uuid: deriveCapabilityUuid(UUID_B, "file"),
        },
    );

    // Delete and recreate under the same name with a new UUID -> old handle MUST NOT bind to new instance!
    core.registry.removeInstance(UUID_B);
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B_NEW,
        name: "box-b-renamed",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_B_NEW,
    });

    await assert.rejects(
        core.dispatcher.invoke(owner, handleB, "read", {}),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "handle",
    );
    // Resolving fresh path binds to the new UUID.
    const freshHandle = core.dispatcher.resolve(owner, "/instances/box-b-renamed/file");
    assert.equal(freshHandle.instanceId, UUID_B_NEW);
    core.dispose();
});

test("stateless context is frozen against refs/masks/workspace and does not mount mutable /context", () => {
    const core = setupFixture();
    const stateless = modelInContext("stateless-a", UUID_A, "box-a", true);

    assert.throws(
        () => core.projection.maskInstance("stateless-a", UUID_B),
        (error: unknown) => error instanceof ObjectError && error.code === "object.permissionDenied",
    );
    assert.throws(
        () =>
            core.projection.setRef("stateless-a", {
                kind: "bind-bundle",
                targetInstanceId: UUID_B,
                workspace: "/srv/b",
            }),
        (error: unknown) => error instanceof ObjectError && error.code === "object.permissionDenied",
    );
    assert.equal(core.dispatcher.explain(stateless, "/context", "info").layer, "space");
    assert.throws(
        () => core.dispatcher.resolve(stateless, "/context"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );
    const bundle = core.dispatcher.resolve(stateless, "/instances/box-a");
    assert.equal(bundle.workspace, undefined);
    core.dispose();
});

test("single-path bundle and capability permissions compose by intersection and reject cross-space handles", async () => {
    const core = setupFixture();
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    const owner = ownerRoot();

    core.projection.setRef("ctx-1", {
        kind: "bind-bundle",
        permission: { readOnly: true },
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });
    core.projection.setRef("ctx-1", {
        capabilityId: "file",
        kind: "bind-capability",
        permission: { allowedMethods: ["read", "write"] },
        targetInstanceId: UUID_B,
    });

    // Capability allowlist cannot override bundle readOnly!
    assert.equal(
        core.dispatcher.explain(model, "/instances/box-b/file", "read").allowed,
        true,
    );
    const writeDecision = core.dispatcher.explain(model, "/instances/box-b/file", "write");
    assert.equal(writeDecision.allowed, false);
    assert.equal(writeDecision.layer, "bundle-permission");

    // Cross-space handle smuggling fails cleanly.
    const rootHandle = core.dispatcher.resolve(owner, "/instances/box-a/file");
    assert.equal(core.dispatcher.explain(model, rootHandle, "read").layer, "handle");
    await assert.rejects(
        core.dispatcher.invoke(model, rootHandle, "read", {}),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path",
    );

    // Path traversal is rejected.
    assert.throws(
        () => core.dispatcher.resolve(owner, "/instances/../control/instances"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.invalidPath",
    );
    core.dispose();
});

test("removed or unregistered Context fails closed, cleans reverse index, and prevents entry/stateless cache cross-talk", () => {
    const core = setupFixture();
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    core.projection.maskInstance("ctx-1", UUID_B);
    assert.deepEqual(core.projection.referencingContexts(UUID_B), ["ctx-1"]);

    // Removing the context clears refs + reverse index AND blocks subsequent projection/explain.
    core.registry.removeContext("ctx-1");
    assert.deepEqual(core.projection.referencingContexts(UUID_B), []);
    assert.equal(
        core.dispatcher.explain(model, "/instances/box-b/file", "read").allowed,
        false,
    );
    assert.equal(
        core.dispatcher.explain(model, "/instances/box-a/file", "read").allowed,
        false,
    );

    // Unregistered forged ctxId fails closed and rejects setRef.
    const forged = modelInContext("ctx-unregistered", UUID_A, "box-a");
    assert.equal(
        core.dispatcher.explain(forged, "/instances/box-a/file", "read").allowed,
        false,
    );
    assert.throws(
        () => core.projection.maskInstance("ctx-unregistered", UUID_B),
        (error: unknown) => error instanceof ObjectError && error.code === "object.permissionDenied",
    );

    // Mismatched entryInstanceId fails closed and does not share cache with valid projection.
    const validView = core.projection.project({
        ctxId: "ctx-2",
        entryInstanceId: UUID_A,
        entryInstanceName: "box-a",
        kind: "context",
    });
    assert.equal(validView.contextActive, true);
    const mismatchedView = core.projection.project({
        ctxId: "ctx-2",
        entryInstanceId: UUID_B,
        entryInstanceName: "box-b",
        kind: "context",
        stateless: true,
    });
    assert.equal(mismatchedView.contextActive, false);
    assert.equal(mismatchedView.instancesById.size, 0);
    assert.equal(mismatchedView.selfContext, undefined);
    core.dispose();
});

test("extension actor without delegationCeiling fails closed, and ceiling blocks resolve & prototype keys safely", async () => {
    const core = setupFixture();
    const owner = ownerRoot();

    // Extension actor missing delegationCeiling MUST fail closed even with Owner parentActor.
    const missingCeiling: Principal = {
        actor: {
            extensionId: "untrusted-ext",
            kind: "extension",
            parentActor: owner.actor,
        },
        audience: "human",
        effectiveSpace: { kind: "root" },
    };
    assert.equal(
        core.dispatcher.explain(missingCeiling, "/control/instances", "create").allowed,
        false,
    );
    assert.throws(
        () => core.dispatcher.resolve(missingCeiling, "/instances/box-a/file"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.permissionDenied" &&
            error.layer === "delegation",
    );
    assert.deepEqual(core.dispatcher.visibleObjects(missingCeiling), []);

    // With ceiling granting only file.read, resolve() rejects /control/* and /instances/box-a/secret upfront.
    const narrowExt: Principal = {
        actor: {
            extensionId: "narrow-ext",
            kind: "extension",
            parentActor: owner.actor,
        },
        audience: "human",
        delegationCeiling: { allowedCapabilities: { file: ["read"] } },
        effectiveSpace: { kind: "root" },
    };
    assert.throws(
        () => core.dispatcher.resolve(narrowExt, "/control/instances"),
        (error: unknown) => error instanceof ObjectError && error.layer === "delegation",
    );
    assert.throws(
        () => core.dispatcher.resolve(narrowExt, "/instances/box-a/secret"),
        (error: unknown) => error instanceof ObjectError && error.layer === "delegation",
    );

    // Prototype property names like "toString" never trigger uncaught TypeError.
    core.registry.registerDefinition({
        id: "toString",
        kind: "capability",
        methods: [{ name: "read", visibility: "caller" }],
        scope: "instance",
    });
    core.registry.upsertCapability({
        capabilityId: "toString",
        definitionId: "toString",
        instanceId: UUID_A,
    });
    assert.throws(
        () => core.dispatcher.resolve(narrowExt, "/instances/box-a/toString"),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.permissionDenied" &&
            error.layer === "delegation",
    );
    const protoIntersect = intersectDelegationCeilings(
        { allowedCapabilities: { file: ["read"] } },
        { allowedCapabilities: { toString: ["read"] } },
    );
    assert.equal(Object.hasOwn(protoIntersect.allowedCapabilities, "toString"), false);
    core.dispose();
});

test("removing or replacing an explicit binding invalidates old handles instead of widening permissions", async () => {
    const core = setupFixture();
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    const perm = { allowCapabilities: ["file"], readOnly: true };
    core.projection.setRef("ctx-1", {
        alias: "ih-b",
        kind: "bind-bundle",
        permission: perm,
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });
    // Mutating caller's input object after setRef must not tamper with frozen projection state.
    perm.readOnly = false;
    perm.allowCapabilities.push("secret");

    const roHandle = core.dispatcher.resolve(model, "/instances/ih-b/file");
    assert.equal(roHandle.resolvedPath, "/instances/ih-b/file");
    assert.equal(core.dispatcher.explain(model, roHandle, "write").allowed, false);
    assert.equal(core.dispatcher.explain(model, roHandle, "read").allowed, true);

    // Removing the explicit binding invalidates roHandle — never silently falls back to writable rule projection.
    core.projection.removeBinding("ctx-1", UUID_B);
    assert.equal(core.dispatcher.explain(model, roHandle, "write").allowed, false);
    assert.equal(core.dispatcher.explain(model, roHandle, "read").allowed, false);
    assert.equal(core.dispatcher.explain(model, roHandle, "read").layer, "handle");
    await assert.rejects(
        core.dispatcher.invoke(model, roHandle, "read", {}),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path" &&
            error.details?.targetUuid === undefined &&
            error.message === 'Resource "/instances/ih-b/file" was not found.',
    );
    core.dispose();
});

test("alias validation blocks reserved current and real instance names; UUID validation rejects names; removed instances free aliases", () => {
    const core = setupFixture();

    assert.throws(
        () => core.projection.maskInstance("ctx-1", "box-b"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.invalidTarget",
    );
    assert.throws(
        () =>
            core.projection.setRef("ctx-1", {
                alias: "current",
                kind: "bind-bundle",
                targetInstanceId: UUID_B,
            }),
        (error: unknown) => error instanceof ObjectError && error.code === "object.invalidTarget",
    );
    assert.throws(
        () =>
            core.projection.setRef("ctx-1", {
                alias: "box-c",
                kind: "bind-bundle",
                targetInstanceId: UUID_B,
            }),
        (error: unknown) => error instanceof ObjectError && error.code === "object.invalidTarget",
    );

    // Removing an instance purges its stale bindings and frees its alias for a replacement instance.
    core.projection.setRef("ctx-1", {
        alias: "worker-slot",
        kind: "bind-bundle",
        targetInstanceId: UUID_B,
    });
    core.registry.removeInstance(UUID_B);
    assert.deepEqual(core.projection.referencingContexts(UUID_B), []);
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B_NEW,
        name: "box-b",
        provider: "ssh",
        remoteAcl: [],
    });
    core.projection.setRef("ctx-1", {
        alias: "worker-slot",
        kind: "bind-bundle",
        targetInstanceId: UUID_B_NEW,
    });
    assert.deepEqual(core.projection.referencingContexts(UUID_B_NEW), ["ctx-1"]);
    core.dispose();
});

test("definition changes invalidate root maintenance Facet cache; stopped/inactive objects deny ordinary methods; model discovery trims definitions; authoritative stateless blocks context visibility", () => {
    const core = setupFixture();
    const owner = ownerRoot();

    // Register a disabled capability BEFORE its definition declares maintenanceWhenDisabled.
    core.registry.registerDefinition({
        id: "custom-cap",
        kind: "capability",
        methods: [{ mutating: true, name: "create", visibility: "caller" }],
        scope: "instance",
    });
    core.registry.upsertCapability({
        capabilityId: "custom-cap",
        definitionId: "custom-cap",
        instanceId: UUID_A,
        status: "disabled",
    });
    // Warm root cache while no maintenance method exists.
    assert.throws(
        () => core.dispatcher.resolve(owner, "/instances/box-a/custom-cap"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );
    // Update definition to add a maintenance method -> root cache must invalidate immediately.
    core.registry.registerDefinition({
        id: "custom-cap",
        kind: "capability",
        methods: [
            { mutating: true, name: "create", visibility: "caller" },
            { maintenanceWhenDisabled: true, name: "cleanup", visibility: "caller" },
        ],
        scope: "instance",
    });
    assert.equal(
        core.dispatcher.explain(owner, "/instances/box-a/custom-cap", "cleanup").allowed,
        true,
    );
    assert.equal(
        core.dispatcher.explain(owner, "/instances/box-a/custom-cap", "create").allowed,
        false,
    );

    // Stopped capability cannot run ordinary business methods even in root space.
    core.registry.setCapabilityStatus(UUID_A, "file", "stopped");
    assert.equal(
        core.dispatcher.explain(owner, "/instances/box-a/file", "read").allowed,
        false,
    );
    core.registry.setCapabilityStatus(UUID_A, "file", "active");

    // Disabled control object is omitted from visibleObjects and rejected by resolve.
    core.registry.upsertControlObject("instances", "control.instances", "disabled");
    assert.equal(
        core.dispatcher
            .visibleObjects(owner)
            .some((entry) => entry.handle.path === "/control/instances"),
        false,
    );
    assert.throws(
        () => core.dispatcher.resolve(owner, "/control/instances"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );

    // Model visibleObjects returns a trimmed definition.methods containing only allowed methods.
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    core.projection.setRef("ctx-1", {
        kind: "bind-bundle",
        permission: { readOnly: true },
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });
    const modelFileB = core.dispatcher
        .visibleObjects(model)
        .find((entry) => entry.handle.path === "/instances/box-b/file");
    assert.ok(modelFileB !== undefined);
    assert.deepEqual(
        modelFileB.definition.methods.map((m) => m.name),
        ["read"],
    );

    // Authoritative ContextObjectRecord.stateless blocks visibility:"context" even when caller omits stateless flag.
    core.registry.registerDefinition({
        id: "ctx-secret",
        kind: "capability",
        methods: [{ mutating: true, name: "put", visibility: "context" }],
        scope: "instance",
    });
    core.registry.upsertCapability({
        capabilityId: "ctx-secret",
        definitionId: "ctx-secret",
        instanceId: UUID_A,
    });
    const statelessCallerOmittedFlag = modelInContext("stateless-a", UUID_A, "box-a", false);
    assert.equal(
        core.dispatcher.explain(statelessCallerOmittedFlag, "/instances/box-a/ctx-secret", "put")
            .allowed,
        false,
    );
    core.dispose();
});

test("context entry immutability, entry deactivation, and mcp-client actor entry parity", async () => {
    const core = setupFixture();

    // Context entryInstanceId and stateless flag are immutable once registered.
    assert.throws(
        () => core.registry.upsertContext({ ctxId: "ctx-1", entryInstanceId: UUID_C }),
        /Cannot change immutable entryInstanceId/u,
    );
    assert.throws(
        () =>
            core.registry.upsertContext({
                ctxId: "ctx-1",
                entryInstanceId: UUID_A,
                stateless: true,
            }),
        /Cannot change immutable stateless mode/u,
    );

    // spaceKeyOf distinguishes entryInstanceId.
    assert.notEqual(
        spaceKeyOf({
            ctxId: "ctx-1",
            entryInstanceId: UUID_A,
            entryInstanceName: "box-a",
            kind: "context",
        }),
        spaceKeyOf({
            ctxId: "ctx-1",
            entryInstanceId: UUID_C,
            entryInstanceName: "box-c",
            kind: "context",
        }),
    );

    // mcp-client actor entryInstanceId mismatch is rejected even when space uses the true entry.
    const mismatchedActor: Principal = {
        actor: {
            entryInstanceId: UUID_C,
            entryInstanceName: "box-c",
            kind: "mcp-client",
            subjectId: "client-1",
        },
        audience: "model",
        effectiveSpace: {
            ctxId: "ctx-1",
            entryInstanceId: UUID_A,
            entryInstanceName: "box-a",
            kind: "context",
        },
    };
    assert.equal(core.dispatcher.explain(mismatchedActor, "/context", "info").allowed, false);
    assert.equal(core.dispatcher.explain(mismatchedActor, "/context", "info").layer, "space");

    // Expected entry mismatch on setRef is rejected.
    assert.throws(
        () =>
            core.projection.setRef(
                "ctx-1",
                { kind: "bind-bundle", targetInstanceId: UUID_B },
                { expectedEntryInstanceId: UUID_C },
            ),
        (error: unknown) => error instanceof ObjectError && error.code === "object.permissionDenied",
    );

    // Stopping entry instance immediately deactivates /context, invalidates old handle, and blocks setRef.
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    const ctxHandle = core.dispatcher.resolve(model, "/context");
    assert.equal(core.dispatcher.explain(model, ctxHandle, "mask").allowed, true);
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
        status: "stopped",
    });
    assert.equal(core.dispatcher.explain(model, "/context", "mask").allowed, false);
    assert.equal(core.dispatcher.explain(model, ctxHandle, "mask").allowed, false);
    assert.throws(
        () =>
            core.projection.setRef("ctx-1", {
                kind: "bind-bundle",
                targetInstanceId: UUID_B,
            }),
        (error: unknown) => error instanceof ObjectError && error.code === "object.permissionDenied",
    );
    core.dispose();
});

test("shadowing an alias invalidates alias-resolved handles while canonical handles survive rename, and own-name alias is rejected", async () => {
    const core = setupFixture();
    const model = modelInContext("ctx-1", UUID_A, "box-a");
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["*"],
    });

    // Alias matching target instance's own canonical name is rejected.
    assert.throws(
        () =>
            core.projection.setRef("ctx-1", {
                alias: "box-b",
                kind: "bind-bundle",
                targetInstanceId: UUID_B,
            }),
        (error: unknown) => error instanceof ObjectError && error.code === "object.invalidTarget",
    );

    // Bind B under alias "worker-one" and resolve both alias handle and canonical handle.
    core.projection.setRef("ctx-1", {
        alias: "worker-one",
        kind: "bind-bundle",
        targetInstanceId: UUID_B,
    });
    const aliasHandle = core.dispatcher.resolve(model, "/instances/worker-one/file");
    const canonicalHandle = core.dispatcher.resolve(model, "/instances/box-b/file");
    assert.equal(aliasHandle.resolvedAlias, "worker-one");
    assert.equal(canonicalHandle.resolvedAlias, undefined);

    // Register a real instance named "worker-one" -> shadows the alias.
    const UUID_SHADOW = "55555555-5555-4555-8555-555555555555";
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_SHADOW,
        name: "worker-one",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_SHADOW,
    });

    // Fresh resolution of /instances/worker-one/file points to the new real instance,
    // while the old alias handle fails with object.notFound!
    const freshShadowHandle = core.dispatcher.resolve(model, "/instances/worker-one/file");
    assert.equal(freshShadowHandle.instanceId, UUID_SHADOW);
    assert.equal(core.dispatcher.explain(model, aliasHandle, "read").layer, "handle");
    await assert.rejects(
        core.dispatcher.invoke(model, aliasHandle, "read", {}),
        (error: unknown) =>
            error instanceof ObjectError &&
            error.code === "object.notFound" &&
            error.layer === "path" &&
            error.message === 'Resource "/instances/worker-one/file" was not found.',
    );

    // Meanwhile, renaming box-b -> box-b-renamed keeps the canonical-name UUID handle valid.
    core.registry.renameInstance(UUID_B, "box-b-renamed");
    assert.deepEqual(await core.dispatcher.invoke(model, canonicalHandle, "read", {}), {
        input: {},
        instanceId: UUID_B,
        instanceName: "box-b-renamed",
        method: "read",
        uuid: deriveCapabilityUuid(UUID_B, "file"),
    });
    core.dispose();
});

test("instance-bundle status matrix, maintenance Facet, and visibleObjects stay consistent", async () => {
    const core = setupFixture();
    const owner = ownerRoot();

    // Register an ordinary-only instance-bundle definition.
    core.registry.registerDefinition({
        id: "instance-bundle",
        kind: "instance-bundle",
        methods: [{ mutating: true, name: "exec", visibility: "caller" }],
        scope: "instance",
    });
    core.dispatcher.registerHandler("instance-bundle", (handle, method) => ({
        instanceId: handle.instanceId ?? null,
        method,
    }));

    const activeHandle = core.dispatcher.resolve(owner, "/instances/box-b");
    assert.equal(
        core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances/box-b"),
        true,
    );
    assert.equal(core.dispatcher.explain(owner, activeHandle, "exec").allowed, true);

    // Disabled and stopped reject both path resolve and old handle, and disappear from visibleObjects.
    for (const status of ["disabled", "stopped"] as const) {
        core.registry.upsertInstance({
            enabled: status !== "disabled",
            id: UUID_B,
            name: "box-b",
            provider: "ssh",
            remoteAcl: [],
            status,
        });
        assert.throws(
            () => core.dispatcher.resolve(owner, "/instances/box-b"),
            (error: unknown) =>
                error instanceof ObjectError &&
                error.code === "object.notFound" &&
                error.layer === "status",
        );
        assert.equal(core.dispatcher.explain(owner, activeHandle, "exec").allowed, false);
        assert.equal(core.dispatcher.explain(owner, activeHandle, "exec").layer, "status");
        assert.equal(
            core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances/box-b"),
            false,
        );
    }

    // Adding a maintenanceWhenDisabled method mounts the maintenance Facet in Owner root space.
    core.registry.registerDefinition({
        id: "instance-bundle",
        kind: "instance-bundle",
        methods: [
            { mutating: true, name: "exec", visibility: "caller" },
            { maintenanceWhenDisabled: true, name: "inspect", visibility: "owner" },
        ],
        scope: "instance",
    });
    assert.equal(core.dispatcher.explain(owner, "/instances/box-b", "inspect").allowed, true);
    assert.equal(core.dispatcher.explain(owner, "/instances/box-b", "exec").allowed, false);
    assert.equal(
        core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances/box-b"),
        true,
    );

    // Removed completely unmounts even with maintenance methods.
    core.registry.removeInstance(UUID_B);
    assert.equal(core.dispatcher.explain(owner, "/instances/box-b", "inspect").allowed, false);
    assert.equal(core.dispatcher.explain(owner, activeHandle, "inspect").allowed, false);
    assert.equal(
        core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances/box-b"),
        false,
    );
    core.dispose();
});

test("/contexts delegation uses allowContexts, empty method allowlists fail resolve, and __proto__ permission keys remain intact", () => {
    const core = setupFixture();
    const owner = ownerRoot();
    core.registry.registerDefinition({
        id: "control.contexts",
        kind: "control",
        methods: [{ name: "list", visibility: "owner" }],
        scope: "control",
    });
    core.registry.upsertControlObject("contexts", "control.contexts");

    // allowControl: true without allowContexts: true MUST NOT grant /contexts!
    const controlOnlyExt: Principal = {
        actor: {
            extensionId: "control-only-ext",
            kind: "extension",
            parentActor: owner.actor,
        },
        audience: "human",
        delegationCeiling: { allowControl: true, allowedCapabilities: { file: [] } },
        effectiveSpace: { kind: "root" },
    };
    assert.throws(
        () => core.dispatcher.resolve(controlOnlyExt, "/contexts"),
        (error: unknown) => error instanceof ObjectError && error.layer === "delegation",
    );
    // Empty method allowlist [] MUST fail resolve upfront!
    assert.throws(
        () => core.dispatcher.resolve(controlOnlyExt, "/instances/box-a/file"),
        (error: unknown) => error instanceof ObjectError && error.layer === "delegation",
    );

    const contextsExt: Principal = {
        actor: {
            extensionId: "contexts-ext",
            kind: "extension",
            parentActor: owner.actor,
        },
        audience: "human",
        delegationCeiling: { allowContexts: true, allowedCapabilities: {} },
        effectiveSpace: { kind: "root" },
    };
    assert.equal(core.dispatcher.explain(contextsExt, "/contexts", "list").allowed, true);

    // "__proto__" dictionary keys are preserved safely as null-prototype own properties.
    const protoMap = Object.create(null) as Record<string, readonly string[]>;
    Object.defineProperty(protoMap, "__proto__", {
        enumerable: true,
        value: ["read"],
    });
    const intersectedBundle = intersectBundlePermissions(
        { allowMethods: protoMap },
        { allowMethods: protoMap },
    );
    assert.ok(intersectedBundle?.allowMethods !== undefined);
    assert.equal(Object.getPrototypeOf(intersectedBundle.allowMethods), null);
    assert.equal(Object.hasOwn(intersectedBundle.allowMethods, "__proto__"), true);
    assert.deepEqual(intersectedBundle.allowMethods["__proto__"], ["read"]);

    const intersectedCeiling = intersectDelegationCeilings(
        { allowedCapabilities: protoMap },
        { allowedCapabilities: protoMap },
    );
    assert.equal(Object.getPrototypeOf(intersectedCeiling.allowedCapabilities), null);
    assert.equal(Object.hasOwn(intersectedCeiling.allowedCapabilities, "__proto__"), true);
    assert.deepEqual(intersectedCeiling.allowedCapabilities["__proto__"], ["read"]);
    core.dispose();
});

test("model alias errors preserve resolvedPath across method denials and missing handlers, bundle allowCapabilities spares bundle methods, and registry reserves current", async () => {
    const core = setupFixture();
    const model = modelInContext("ctx-1", UUID_A, "box-a");

    // Registry reserves built-in alias name "current" on both upsert and rename.
    assert.throws(
        () =>
            core.registry.upsertInstance({
                enabled: true,
                id: "66666666-6666-4666-8666-666666666666",
                name: "current",
                provider: "ssh",
                remoteAcl: [],
            }),
        /reserved/u,
    );
    assert.throws(() => core.registry.renameInstance(UUID_B, "current"), /reserved/u);

    // Register instance-bundle definition and an unhandled capability definition.
    core.registry.registerDefinition({
        id: "instance-bundle",
        kind: "instance-bundle",
        methods: [{ name: "status", visibility: "caller" }],
        scope: "instance",
    });
    core.dispatcher.registerHandler("instance-bundle", (handle, method) => ({
        instanceId: handle.instanceId ?? null,
        method,
    }));
    core.registry.registerDefinition({
        id: "unhandled",
        kind: "capability",
        methods: [{ name: "ping", visibility: "caller" }],
        scope: "instance",
    });
    core.registry.upsertCapability({
        capabilityId: "unhandled",
        definitionId: "unhandled",
        instanceId: UUID_B,
    });

    core.projection.setRef("ctx-1", {
        alias: "worker-one",
        kind: "bind-bundle",
        permission: { allowCapabilities: ["file", "unhandled"], readOnly: true },
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });

    // bundlePermission.allowCapabilities does NOT block instance-bundle's own methods.
    assert.deepEqual(
        await core.dispatcher.invoke(model, "/instances/worker-one", "status", {}),
        { instanceId: UUID_B, method: "status" },
    );

    // Denied method via alias string path and alias handle MUST preserve "/instances/worker-one/file".
    const aliasFileHandle = core.dispatcher.resolve(model, "/instances/worker-one/file");
    for (const target of ["/instances/worker-one/file", aliasFileHandle] as const) {
        await assert.rejects(
            core.dispatcher.invoke(model, target, "write", {}),
            (error: unknown) => {
                assert.ok(error instanceof ObjectError);
                assert.equal(error.code, "object.notFound");
                assert.equal(error.layer, "path");
                assert.equal(
                    error.message,
                    'Resource "/instances/worker-one/file" was not found.',
                );
                assert.deepEqual(error.details, { path: "/instances/worker-one/file" });
                return true;
            },
        );
    }

    // Missing handler via alias string path and alias handle MUST also scrub details to { path }.
    const aliasUnhandledHandle = core.dispatcher.resolve(
        model,
        "/instances/worker-one/unhandled",
    );
    for (const target of [
        "/instances/worker-one/unhandled",
        aliasUnhandledHandle,
    ] as const) {
        await assert.rejects(
            core.dispatcher.invoke(model, target, "ping", {}),
            (error: unknown) => {
                assert.ok(error instanceof ObjectError);
                assert.equal(error.code, "object.notFound");
                assert.equal(error.layer, "path");
                assert.equal(
                    error.message,
                    'Resource "/instances/worker-one/unhandled" was not found.',
                );
                assert.deepEqual(error.details, {
                    path: "/instances/worker-one/unhandled",
                });
                return true;
            },
        );
    }

    // Handle omitting optional resolvedPath still preserves its original handle.path across rename.
    const rawHandle = core.dispatcher.resolve(model, "/instances/box-a/file");
    const legacyShapeHandle = {
        ...rawHandle,
        resolvedPath: undefined,
    };
    core.registry.renameInstance(UUID_A, "renamed-entry-a");
    await assert.rejects(
        core.dispatcher.invoke(model, legacyShapeHandle, "nonexistent", {}),
        (error: unknown) => {
            assert.ok(error instanceof ObjectError);
            assert.equal(error.code, "object.notFound");
            assert.equal(error.layer, "path");
            assert.equal(
                error.message,
                'Resource "/instances/box-a/file" was not found.',
            );
            assert.deepEqual(error.details, { path: "/instances/box-a/file" });
            return true;
        },
    );

    core.dispose();
});

test("controlMounts rule projection and bind-control refs delegate /control/instances methods monotonically and invalidate old handles on revoke", async () => {
    const core = setupFixture();
    // Register a delegatable control.instances definition with both caller-delegatable and owner-only methods.
    core.registry.registerDefinition({
        id: "control.instances",
        kind: "control",
        methods: [
            { mutating: true, name: "create", visibility: "caller" },
            { mutating: true, name: "enable", visibility: "caller" },
            { mutating: true, name: "disable", visibility: "caller" },
            { mutating: true, name: "update", visibility: "caller" },
            { mutating: true, name: "rename", visibility: "caller" },
            { mutating: true, name: "delete", visibility: "caller" },
            { mutating: true, name: "purgeAll", visibility: "owner" },
        ],
        scope: "control",
    });
    const model = modelInContext("ctx-1", UUID_A, "box-a");

    // Without controlMounts or bind-control, /control/instances is unmounted in Context space.
    assert.throws(
        () => core.dispatcher.resolve(model, "/control/instances"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );

    // Rule-project ["create", "enable", "disable", "purgeAll"] on entry box-a.
    core.registry.upsertInstance({
        controlMounts: { instances: ["create", "enable", "disable", "purgeAll"] },
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });

    // Model discovery exposes ONLY the mounted caller-delegatable subset (never owner-only purgeAll or unmounted delete).
    const mounted = core.dispatcher
        .visibleObjects(model)
        .find((entry) => entry.handle.path === "/control/instances");
    assert.ok(mounted !== undefined);
    assert.deepEqual(
        mounted.definition.methods.map((m) => m.name),
        ["create", "enable", "disable"],
    );

    const ruleHandle = core.dispatcher.resolve(model, "/control/instances");
    assert.deepEqual(
        await core.dispatcher.invoke(model, ruleHandle, "create", {}),
        { controlMethod: "create" },
    );
    assert.deepEqual(
        await core.dispatcher.invoke(model, ruleHandle, "disable", {}),
        { controlMethod: "disable" },
    );
    await assert.rejects(
        core.dispatcher.invoke(model, ruleHandle, "delete", {}),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );
    await assert.rejects(
        core.dispatcher.invoke(model, ruleHandle, "purgeAll", {}),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );

    // Explicit bind-control ref in ctx-1 intersects monotonically with rule projection.
    core.projection.setRef("ctx-1", {
        kind: "bind-control",
        objectId: "instances",
        permission: { allowedMethods: ["create", "delete"] },
    });
    const narrowedHandle = core.dispatcher.resolve(model, "/control/instances");
    assert.ok(narrowedHandle.controlRefId !== undefined);
    assert.equal(core.dispatcher.explain(model, narrowedHandle, "create").allowed, true);
    // "disable" narrowed away by bind-control; "delete" blocked by rule projection intersection!
    assert.equal(core.dispatcher.explain(model, narrowedHandle, "disable").allowed, false);
    assert.equal(core.dispatcher.explain(model, narrowedHandle, "delete").allowed, false);

    // Revoking bind-control invalidates narrowedHandle instead of silently widening back to rule projection.
    core.projection.removeControlBinding("ctx-1", "instances");
    assert.equal(core.dispatcher.explain(model, narrowedHandle, "create").allowed, false);
    assert.equal(core.dispatcher.explain(model, narrowedHandle, "create").layer, "handle");

    // Clearing controlMounts to undefined while a bind-control ref is still active
    // MUST immediately unmount /control/instances rather than widening to bind-control alone!
    core.projection.setRef("ctx-1", {
        kind: "bind-control",
        objectId: "instances",
        permission: { allowedMethods: ["create", "delete"] },
    });
    const boundBeforeClear = core.dispatcher.resolve(model, "/control/instances");
    assert.equal(core.dispatcher.explain(model, boundBeforeClear, "create").allowed, true);
    assert.equal(core.dispatcher.explain(model, boundBeforeClear, "delete").allowed, false);
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });
    assert.equal(core.dispatcher.explain(model, boundBeforeClear, "create").allowed, false);
    assert.equal(core.dispatcher.explain(model, boundBeforeClear, "delete").allowed, false);
    assert.throws(
        () => core.dispatcher.resolve(model, "/control/instances"),
        (error: unknown) => error instanceof ObjectError && error.code === "object.notFound",
    );

    // Clearing controlMounts with empty array also unmounts /control/instances and invalidates ruleHandle.
    core.registry.upsertInstance({
        controlMounts: { instances: [] },
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });
    assert.equal(core.dispatcher.explain(model, ruleHandle, "create").allowed, false);

    // Attempting to mount "contexts" into Context space is always rejected.
    assert.throws(
        () =>
            core.projection.setRef("ctx-1", {
                kind: "bind-control",
                objectId: "contexts",
                permission: { allowedMethods: ["list"] },
            }),
        (error: unknown) => error instanceof ObjectError && error.code === "object.invalidTarget",
    );
    assert.throws(
        () =>
            core.registry.upsertInstance({
                controlMounts: { contexts: ["list"] },
                enabled: true,
                id: UUID_A,
                name: "box-a",
                provider: "local",
                remoteAcl: [],
            }),
        /contexts/u,
    );
    core.dispose();
});
