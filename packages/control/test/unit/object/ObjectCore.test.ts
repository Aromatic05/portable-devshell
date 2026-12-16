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
    AuthDecisionLayer,
    DelegationCeiling,
    ObjectDefinition,
    ObjectErrorCode,
    ObjectHandle,
    ObjectMethodDescriptor,
    Principal,
} from "../../../src/object/Api.js";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const UUID_B_NEW = "44444444-4444-4444-8444-444444444444";

const capDef = (id: string, methods: readonly ObjectMethodDescriptor[]): ObjectDefinition => ({
    id, kind: "capability", methods, scope: "instance",
});

const BASE_DEFS: readonly ObjectDefinition[] = [
    capDef("file", [
        { name: "read", requiresWorkspace: true, visibility: "caller" },
        { mutating: true, name: "write", requiresWorkspace: true, visibility: "caller" },
    ]),
    capDef("secret", [
        { name: "get", visibility: "caller" },
        { mutating: true, name: "set", visibility: "owner" },
    ]),
    capDef("artifact", [
        { mutating: true, name: "share", visibility: "caller" },
        { maintenanceWhenDisabled: true, name: "shares", visibility: "caller" },
        { maintenanceWhenDisabled: true, mutating: true, name: "revoke", visibility: "caller" },
    ]),
    {
        id: "control.instances", kind: "control", scope: "control",
        methods: [{ mutating: true, name: "create", visibility: "owner" }, { name: "list", visibility: "owner" }],
    },
    {
        id: "context", kind: "context", scope: "context",
        methods: [{ name: "info", visibility: "caller" }, { mutating: true, name: "mask", visibility: "context" }],
    },
];

type Core = ReturnType<typeof createObjectCore>;

const ownerRoot = (channel: "local-socket" | "oauth2" | "bearer-token" | "pair-code" | "web-session" = "local-socket"): Principal => ({
    actor: { channel, kind: "owner", subjectId: `owner:${channel}` },
    audience: "human",
    effectiveSpace: { kind: "root" },
});

const modelInContext = (ctxId: string, entryInstanceId: string, entryInstanceName: string, stateless = false): Principal => ({
    actor: { entryInstanceId, entryInstanceName, kind: "mcp-client", subjectId: "client-1" },
    audience: "model",
    effectiveSpace: { ctxId, entryInstanceId, entryInstanceName, kind: "context", ...(stateless ? { stateless: true } : {}) },
});

const extPrincipal = (parent: Principal, extensionId: string, delegationCeiling?: DelegationCeiling): Principal => ({
    actor: { extensionId, kind: "extension", parentActor: parent.actor },
    audience: "human",
    ...(delegationCeiling === undefined ? {} : { delegationCeiling }),
    effectiveSpace: parent.effectiveSpace,
});

const objErr = (expected: {
    code?: ObjectErrorCode;
    details?: Record<string, unknown>;
    layer?: AuthDecisionLayer;
    message?: string;
    noTargetUuid?: boolean;
}) => (error: unknown): boolean => {
    if (!(error instanceof ObjectError)) return false;
    if (expected.code !== undefined && error.code !== expected.code) return false;
    if (expected.layer !== undefined && error.layer !== expected.layer) return false;
    if (expected.noTargetUuid && error.details?.targetUuid !== undefined) return false;
    if (expected.message !== undefined && error.message !== expected.message) return false;
    if (expected.details !== undefined) assert.deepEqual(error.details, expected.details);
    return true;
};

const NOT_FOUND = objErr({ code: "object.notFound" });
const NOT_FOUND_PATH = objErr({ code: "object.notFound", layer: "path" });
const DENIED = objErr({ code: "object.permissionDenied" });
const DENIED_DELEGATION = objErr({ code: "object.permissionDenied", layer: "delegation" });
const INVALID_TARGET = objErr({ code: "object.invalidTarget" });
const scrubbedNotFound = (path: string) =>
    objErr({ code: "object.notFound", details: { path }, layer: "path", message: `Resource "${path}" was not found.` });

const upsertBox = (
    core: Core,
    id: string,
    name: string,
    opts: {
        controlMounts?: Record<string, readonly string[]>;
        enabled?: boolean;
        provider?: "local" | "ssh";
        remoteAcl?: readonly string[];
        status?: "active" | "disabled" | "stopped";
    } = {},
) => {
    core.registry.upsertInstance({
        ...(opts.controlMounts === undefined ? {} : { controlMounts: opts.controlMounts }),
        enabled: opts.enabled ?? true,
        id,
        name,
        provider: opts.provider ?? (id === UUID_A ? "local" : "ssh"),
        remoteAcl: opts.remoteAcl ?? [],
        ...(opts.status === undefined ? {} : { status: opts.status }),
    });
};

const checkExplain = (
    core: Core,
    principal: Principal,
    target: string | ObjectHandle,
    method: string,
    expect: { allowed?: boolean; layer?: string },
) => {
    const dec = core.dispatcher.explain(principal, target, method);
    if (expect.allowed !== undefined) assert.equal(dec.allowed, expect.allowed);
    if (expect.layer !== undefined) assert.equal(dec.layer, expect.layer);
};

function withCore<T>(fn: (core: Core) => T): T {
    const core = createObjectCore();
    for (const def of BASE_DEFS) core.registry.registerDefinition(def);
    core.registry.upsertControlObject("instances", "control.instances");
    upsertBox(core, UUID_A, "box-a", { provider: "local", remoteAcl: ["box-b"] });
    upsertBox(core, UUID_B, "box-b", { provider: "ssh", remoteAcl: ["box-c"] });
    upsertBox(core, UUID_C, "box-c", { provider: "ssh", remoteAcl: [] });
    for (const instanceId of [UUID_A, UUID_B, UUID_C]) {
        for (const cap of ["file", "secret", "artifact"]) {
            core.registry.upsertCapability({ capabilityId: cap, definitionId: cap, instanceId });
        }
    }
    core.registry.upsertContext({ ctxId: "ctx-1", entryInstanceId: UUID_A });
    core.registry.upsertContext({ ctxId: "ctx-2", entryInstanceId: UUID_A });
    core.registry.upsertContext({ ctxId: "stateless-a", entryInstanceId: UUID_A, stateless: true });
    core.dispatcher.registerHandler("file", (h, method, input) => ({
        input, instanceId: h.instanceId ?? null, instanceName: h.instanceName ?? null, method, uuid: h.uuid,
    }));
    core.dispatcher.registerHandler("secret", (h, method) => ({ instanceId: h.instanceId ?? null, method }));
    core.dispatcher.registerHandler("artifact", (h, method) => ({
        disabledMaintenanceFacet: h.disabledMaintenanceFacet === true, instanceId: h.instanceId ?? null, method,
    }));
    core.dispatcher.registerHandler("control.instances", (_h, method) => ({ controlMethod: method }));
    core.dispatcher.registerHandler("context", (h, method) => ({ ctxId: h.ctxId ?? null, method, path: h.path }));
    try {
        const result = fn(core);
        if (result instanceof Promise) return result.finally(() => core.dispose()) as T;
        core.dispose();
        return result;
    } catch (error) {
        core.dispose();
        throw error;
    }
}

test("ObjectRegistry derives deterministic capability UUIDs and isolates definitionRevision from policyEpoch", () =>
    withCore((core) => {
        const initialDefRev = core.registry.definitionRevision;
        assert.equal(core.registry.getCapability(UUID_B, "artifact")!.uuid, deriveCapabilityUuid(UUID_B, "artifact"));
        const epochBefore = core.registry.policyEpoch;
        core.registry.setCapabilityStatus(UUID_B, "artifact", "disabled");
        assert.equal(core.registry.definitionRevision, initialDefRev);
        assert.ok(core.registry.policyEpoch > epochBefore);
    }));

test("entry security.remote is non-transitive and tightening ACL immediately invalidates bindings and handles", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        checkExplain(core, model, "/instances/box-c/file", "read", { layer: "remote-acl" });
        assert.throws(
            () => core.dispatcher.resolve(model, "/instances/box-c/file"),
            objErr({ code: "object.notFound", layer: "path", message: 'Resource "/instances/box-c/file" was not found.', noTargetUuid: true }),
        );

        core.projection.setRef("ctx-1", { alias: "ih-b", kind: "bind-bundle", targetInstanceId: UUID_B, workspace: "/srv/b" });
        const handleB = core.dispatcher.resolve(model, "/instances/ih-b/file");
        assert.equal(handleB.instanceId, UUID_B);
        assert.equal(handleB.workspace, "/srv/b");
        assert.deepEqual(await core.dispatcher.invoke(model, handleB, "read", { path: "README.md" }), {
            input: { path: "README.md" }, instanceId: UUID_B, instanceName: "box-b", method: "read", uuid: deriveCapabilityUuid(UUID_B, "file"),
        });

        upsertBox(core, UUID_A, "box-a", { remoteAcl: [] });
        assert.equal(core.dispatcher.visibleObjects(model).some((e) => e.handle.instanceId === UUID_B), false);
        checkExplain(core, model, handleB, "read", { layer: "remote-acl" });
        checkExplain(core, model, "/instances/ih-b/file", "read", { layer: "remote-acl" });
        await assert.rejects(
            core.dispatcher.invoke(model, handleB, "read", { path: "README.md" }),
            objErr({ code: "object.notFound", layer: "path", noTargetUuid: true }),
        );
        assert.throws(() => core.dispatcher.resolve(model, "/instances/ih-b/file"), NOT_FOUND_PATH);
    }));

test("monotonic mask overrides aliases, explicit bindings, and handles by target UUID", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-2", UUID_A, "box-a");
        core.projection.setRef("ctx-2", { alias: "ih-b", kind: "bind-bundle", targetInstanceId: UUID_B, workspace: "/srv/b" });
        const handleB = core.dispatcher.resolve(model, "/instances/ih-b/file");

        core.projection.maskInstance("ctx-2", UUID_B);
        assert.equal(core.projection.isMasked("ctx-2", UUID_B), true);
        assert.deepEqual(core.projection.referencingContexts(UUID_B), ["ctx-2"]);
        assert.throws(() => core.projection.setRef("ctx-2", { kind: "bind-bundle", targetInstanceId: UUID_B }), objErr({ layer: "mask" }));

        for (const path of ["/instances/box-b/file", "/instances/ih-b/file"]) {
            assert.throws(() => core.dispatcher.resolve(model, path), NOT_FOUND_PATH);
        }
        checkExplain(core, model, "/instances/box-b/file", "read", { layer: "mask" });
        checkExplain(core, model, handleB, "read", { layer: "mask" });
        await assert.rejects(core.dispatcher.invoke(model, handleB, "read", {}), NOT_FOUND_PATH);

        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["*"] });
        core.registry.renameInstance(UUID_B, "box-b-2");
        checkExplain(core, model, "/instances/box-b-2/file", "read", { layer: "mask" });
        assert.throws(() => core.dispatcher.resolve(model, "/instances/box-b-2/file"), NOT_FOUND_PATH);
    }));

test("Owner parity across channels, /control and /contexts isolation, and plugin delegation intersection", () =>
    withCore(async (core) => {
        const [localOwner, remoteOAuthOwner, remoteTokenOwner] = [ownerRoot("local-socket"), ownerRoot("oauth2"), ownerRoot("bearer-token")];
        assert.equal(isOwnerPrincipal(localOwner), true);
        assert.equal(isOwnerPrincipal(remoteOAuthOwner), true);

        for (const owner of [localOwner, remoteOAuthOwner, remoteTokenOwner]) {
            assert.deepEqual(await core.dispatcher.invoke(owner, "/control/instances", "create", {}), { controlMethod: "create" });
            assert.deepEqual(await core.dispatcher.invoke(owner, "/contexts/ctx-1", "info", {}), { ctxId: "ctx-1", method: "info", path: "/contexts/ctx-1" });
        }

        const model = modelInContext("ctx-1", UUID_A, "box-a");
        for (const blocked of ["/control/instances", "/contexts/ctx-1"]) {
            assert.throws(() => core.dispatcher.resolve(model, blocked), NOT_FOUND);
        }
        assert.deepEqual(await core.dispatcher.invoke(model, "/context", "info", {}), { ctxId: "ctx-1", method: "info", path: "/context" });

        const spoofedRoot: Principal = { actor: model.actor, audience: "model", effectiveSpace: { kind: "root" } };
        checkExplain(core, spoofedRoot, "/control/instances", "list", { layer: "space" });
        assert.throws(() => core.dispatcher.resolve(spoofedRoot, "/control/instances"), NOT_FOUND_PATH);

        const pluginCeiling = { allowedCapabilities: { file: ["read"] } };
        for (const parentOwner of [localOwner, remoteOAuthOwner]) {
            const delegated = extPrincipal(parentOwner, "readonly-helper", pluginCeiling);
            assert.deepEqual(await core.dispatcher.invoke(delegated, "/instances/box-a/file", "read", {}), {
                input: {}, instanceId: UUID_A, instanceName: "box-a", method: "read", uuid: deriveCapabilityUuid(UUID_A, "file"),
            });
            for (const [path, method] of [["/instances/box-a/file", "write"], ["/instances/box-a/secret", "get"], ["/control/instances", "create"]] as const) {
                await assert.rejects(core.dispatcher.invoke(delegated, path, method, {}), DENIED_DELEGATION);
            }
        }

        const chained = intersectDelegationCeilings(
            { allowedCapabilities: { file: ["read"] } },
            { allowControl: true, allowedCapabilities: { file: "*", secret: "*" } },
        );
        assert.equal(chained.allowControl, false);
        assert.equal(chained.allowContexts, false);
        assert.equal(Object.getPrototypeOf(chained.allowedCapabilities), null);
        assert.deepEqual(Object.entries(chained.allowedCapabilities), [["file", ["read"]]]);
    }));

test("disabled capability unmounts in Context space but preserves Owner maintenance Facet in root space", () =>
    withCore(async (core) => {
        const owner = ownerRoot();
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        const modelHandle = core.dispatcher.resolve(model, "/instances/box-a/artifact");

        core.registry.setCapabilityStatus(UUID_A, "artifact", "disabled");
        assert.throws(() => core.dispatcher.resolve(model, "/instances/box-a/artifact"), NOT_FOUND);
        await assert.rejects(core.dispatcher.invoke(model, modelHandle, "shares", {}), NOT_FOUND);

        const ownerHandle = core.dispatcher.resolve(owner, "/instances/box-a/artifact");
        assert.equal(ownerHandle.disabledMaintenanceFacet, true);
        assert.deepEqual(await core.dispatcher.invoke(owner, ownerHandle, "revoke", {}), {
            disabledMaintenanceFacet: true, instanceId: UUID_A, method: "revoke",
        });
        await assert.rejects(
            core.dispatcher.invoke(owner, ownerHandle, "share", {}),
            objErr({ code: "object.permissionDenied", layer: "status" }),
        );

        const humanArtifact = core.dispatcher.visibleObjects(owner).find((e) => e.handle.path === "/instances/box-a/artifact");
        assert.ok(humanArtifact !== undefined);
        assert.equal(humanArtifact.disabledMaintenanceFacet, true);
        const shareMethod = humanArtifact.methods.find((m) => m.descriptor.name === "share")!;
        assert.equal(shareMethod.allowed, false);
        assert.match(shareMethod.deniedReason!, /only maintenance methods/u);
        assert.equal(core.dispatcher.visibleObjects(model).some((e) => e.handle.path === "/instances/box-a/artifact"), false);
    }));

test("rename preserves UUID handle identity while delete+recreate with same name invalidates old handles", () =>
    withCore(async (core) => {
        const owner = ownerRoot();
        const handleB = core.dispatcher.resolve(owner, "/instances/box-b/file");

        core.registry.renameInstance(UUID_B, "box-b-renamed");
        assert.deepEqual(await core.dispatcher.invoke(owner, handleB, "read", {}), {
            input: {}, instanceId: UUID_B, instanceName: "box-b-renamed", method: "read", uuid: deriveCapabilityUuid(UUID_B, "file"),
        });

        core.registry.removeInstance(UUID_B);
        upsertBox(core, UUID_B_NEW, "box-b-renamed");
        core.registry.upsertCapability({ capabilityId: "file", definitionId: "file", instanceId: UUID_B_NEW });
        await assert.rejects(core.dispatcher.invoke(owner, handleB, "read", {}), objErr({ code: "object.notFound", layer: "handle" }));
        assert.equal(core.dispatcher.resolve(owner, "/instances/box-b-renamed/file").instanceId, UUID_B_NEW);
    }));

test("stateless context is frozen against refs/masks/workspace and does not mount mutable /context", () =>
    withCore((core) => {
        const stateless = modelInContext("stateless-a", UUID_A, "box-a", true);
        assert.throws(() => core.projection.maskInstance("stateless-a", UUID_B), DENIED);
        assert.throws(() => core.projection.setRef("stateless-a", { kind: "bind-bundle", targetInstanceId: UUID_B, workspace: "/srv/b" }), DENIED);
        checkExplain(core, stateless, "/context", "info", { layer: "space" });
        assert.throws(() => core.dispatcher.resolve(stateless, "/context"), NOT_FOUND_PATH);
        assert.equal(core.dispatcher.resolve(stateless, "/instances/box-a").workspace, undefined);
    }));

test("single-path bundle and capability permissions compose by intersection and reject cross-space handles", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        const owner = ownerRoot();
        core.projection.setRef("ctx-1", { kind: "bind-bundle", permission: { readOnly: true }, targetInstanceId: UUID_B, workspace: "/srv/b" });
        core.projection.setRef("ctx-1", { capabilityId: "file", kind: "bind-capability", permission: { allowedMethods: ["read", "write"] }, targetInstanceId: UUID_B });

        checkExplain(core, model, "/instances/box-b/file", "read", { allowed: true });
        checkExplain(core, model, "/instances/box-b/file", "write", { allowed: false, layer: "bundle-permission" });

        const rootHandle = core.dispatcher.resolve(owner, "/instances/box-a/file");
        checkExplain(core, model, rootHandle, "read", { layer: "handle" });
        await assert.rejects(core.dispatcher.invoke(model, rootHandle, "read", {}), NOT_FOUND_PATH);
        assert.throws(() => core.dispatcher.resolve(owner, "/instances/../control/instances"), objErr({ code: "object.invalidPath" }));
    }));

test("removed or unregistered Context fails closed, cleans reverse index, and prevents entry/stateless cache cross-talk", () =>
    withCore((core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        core.projection.maskInstance("ctx-1", UUID_B);
        assert.deepEqual(core.projection.referencingContexts(UUID_B), ["ctx-1"]);

        core.registry.removeContext("ctx-1");
        assert.deepEqual(core.projection.referencingContexts(UUID_B), []);
        for (const path of ["/instances/box-b/file", "/instances/box-a/file"]) {
            checkExplain(core, model, path, "read", { allowed: false });
        }

        checkExplain(core, modelInContext("ctx-unregistered", UUID_A, "box-a"), "/instances/box-a/file", "read", { allowed: false });
        assert.throws(() => core.projection.maskInstance("ctx-unregistered", UUID_B), DENIED);

        assert.equal(core.projection.project({ ctxId: "ctx-2", entryInstanceId: UUID_A, entryInstanceName: "box-a", kind: "context" }).contextActive, true);
        const mismatched = core.projection.project({ ctxId: "ctx-2", entryInstanceId: UUID_B, entryInstanceName: "box-b", kind: "context", stateless: true });
        assert.equal(mismatched.contextActive, false);
        assert.equal(mismatched.instancesById.size, 0);
        assert.equal(mismatched.selfContext, undefined);
    }));

test("extension actor without delegationCeiling fails closed, and ceiling blocks resolve & prototype keys safely", () =>
    withCore((core) => {
        const owner = ownerRoot();
        const missingCeiling = extPrincipal(owner, "untrusted-ext");
        checkExplain(core, missingCeiling, "/control/instances", "create", { allowed: false });
        assert.throws(() => core.dispatcher.resolve(missingCeiling, "/instances/box-a/file"), DENIED_DELEGATION);
        assert.deepEqual(core.dispatcher.visibleObjects(missingCeiling), []);

        const narrowExt = extPrincipal(owner, "narrow-ext", { allowedCapabilities: { file: ["read"] } });
        for (const path of ["/control/instances", "/instances/box-a/secret"]) {
            assert.throws(() => core.dispatcher.resolve(narrowExt, path), objErr({ layer: "delegation" }));
        }

        core.registry.registerDefinition(capDef("toString", [{ name: "read", visibility: "caller" }]));
        core.registry.upsertCapability({ capabilityId: "toString", definitionId: "toString", instanceId: UUID_A });
        assert.throws(() => core.dispatcher.resolve(narrowExt, "/instances/box-a/toString"), DENIED_DELEGATION);
        const protoIntersect = intersectDelegationCeilings({ allowedCapabilities: { file: ["read"] } }, { allowedCapabilities: { toString: ["read"] } });
        assert.equal(Object.hasOwn(protoIntersect.allowedCapabilities, "toString"), false);
    }));

test("removing or replacing an explicit binding invalidates old handles instead of widening permissions", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        const perm = { allowCapabilities: ["file"], readOnly: true };
        core.projection.setRef("ctx-1", { alias: "ih-b", kind: "bind-bundle", permission: perm, targetInstanceId: UUID_B, workspace: "/srv/b" });
        perm.readOnly = false;
        perm.allowCapabilities.push("secret");

        const roHandle = core.dispatcher.resolve(model, "/instances/ih-b/file");
        assert.equal(roHandle.resolvedPath, "/instances/ih-b/file");
        checkExplain(core, model, roHandle, "write", { allowed: false });
        checkExplain(core, model, roHandle, "read", { allowed: true });

        core.projection.removeBinding("ctx-1", UUID_B);
        checkExplain(core, model, roHandle, "write", { allowed: false });
        checkExplain(core, model, roHandle, "read", { allowed: false, layer: "handle" });
        await assert.rejects(
            core.dispatcher.invoke(model, roHandle, "read", {}),
            objErr({ code: "object.notFound", layer: "path", message: 'Resource "/instances/ih-b/file" was not found.', noTargetUuid: true }),
        );
    }));

test("alias validation blocks reserved current and real instance names; UUID validation rejects names; removed instances free aliases", () =>
    withCore((core) => {
        assert.throws(() => core.projection.maskInstance("ctx-1", "box-b"), INVALID_TARGET);
        for (const alias of ["current", "box-c"]) {
            assert.throws(() => core.projection.setRef("ctx-1", { alias, kind: "bind-bundle", targetInstanceId: UUID_B }), INVALID_TARGET);
        }
        core.projection.setRef("ctx-1", { alias: "worker-slot", kind: "bind-bundle", targetInstanceId: UUID_B });
        core.registry.removeInstance(UUID_B);
        assert.deepEqual(core.projection.referencingContexts(UUID_B), []);
        upsertBox(core, UUID_B_NEW, "box-b");
        core.projection.setRef("ctx-1", { alias: "worker-slot", kind: "bind-bundle", targetInstanceId: UUID_B_NEW });
        assert.deepEqual(core.projection.referencingContexts(UUID_B_NEW), ["ctx-1"]);
    }));

test("definition changes invalidate root maintenance Facet cache; stopped/inactive objects deny ordinary methods; model discovery trims definitions; authoritative stateless blocks context visibility", () =>
    withCore((core) => {
        const owner = ownerRoot();
        core.registry.registerDefinition(capDef("custom-cap", [{ mutating: true, name: "create", visibility: "caller" }]));
        core.registry.upsertCapability({ capabilityId: "custom-cap", definitionId: "custom-cap", instanceId: UUID_A, status: "disabled" });
        assert.throws(() => core.dispatcher.resolve(owner, "/instances/box-a/custom-cap"), NOT_FOUND);

        core.registry.registerDefinition(capDef("custom-cap", [
            { mutating: true, name: "create", visibility: "caller" },
            { maintenanceWhenDisabled: true, name: "cleanup", visibility: "caller" },
        ]));
        checkExplain(core, owner, "/instances/box-a/custom-cap", "cleanup", { allowed: true });
        checkExplain(core, owner, "/instances/box-a/custom-cap", "create", { allowed: false });

        core.registry.setCapabilityStatus(UUID_A, "file", "stopped");
        checkExplain(core, owner, "/instances/box-a/file", "read", { allowed: false });
        core.registry.setCapabilityStatus(UUID_A, "file", "active");

        core.registry.upsertControlObject("instances", "control.instances", "disabled");
        assert.equal(core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/control/instances"), false);
        assert.throws(() => core.dispatcher.resolve(owner, "/control/instances"), NOT_FOUND);

        const model = modelInContext("ctx-1", UUID_A, "box-a");
        core.projection.setRef("ctx-1", { kind: "bind-bundle", permission: { readOnly: true }, targetInstanceId: UUID_B, workspace: "/srv/b" });
        const modelFileB = core.dispatcher.visibleObjects(model).find((e) => e.handle.path === "/instances/box-b/file");
        assert.deepEqual(modelFileB?.definition.methods.map((m) => m.name), ["read"]);

        core.registry.registerDefinition(capDef("ctx-secret", [{ mutating: true, name: "put", visibility: "context" }]));
        core.registry.upsertCapability({ capabilityId: "ctx-secret", definitionId: "ctx-secret", instanceId: UUID_A });
        checkExplain(core, modelInContext("stateless-a", UUID_A, "box-a", false), "/instances/box-a/ctx-secret", "put", { allowed: false });
    }));

test("context entry immutability, entry deactivation, and mcp-client actor entry parity", () =>
    withCore((core) => {
        assert.throws(() => core.registry.upsertContext({ ctxId: "ctx-1", entryInstanceId: UUID_C }), /Cannot change immutable entryInstanceId/u);
        assert.throws(() => core.registry.upsertContext({ ctxId: "ctx-1", entryInstanceId: UUID_A, stateless: true }), /Cannot change immutable stateless mode/u);
        assert.notEqual(
            spaceKeyOf({ ctxId: "ctx-1", entryInstanceId: UUID_A, entryInstanceName: "box-a", kind: "context" }),
            spaceKeyOf({ ctxId: "ctx-1", entryInstanceId: UUID_C, entryInstanceName: "box-c", kind: "context" }),
        );

        const mismatchedActor: Principal = {
            actor: { entryInstanceId: UUID_C, entryInstanceName: "box-c", kind: "mcp-client", subjectId: "client-1" },
            audience: "model",
            effectiveSpace: { ctxId: "ctx-1", entryInstanceId: UUID_A, entryInstanceName: "box-a", kind: "context" },
        };
        checkExplain(core, mismatchedActor, "/context", "info", { allowed: false, layer: "space" });
        assert.throws(
            () => core.projection.setRef("ctx-1", { kind: "bind-bundle", targetInstanceId: UUID_B }, { expectedEntryInstanceId: UUID_C }),
            DENIED,
        );

        const model = modelInContext("ctx-1", UUID_A, "box-a");
        const ctxHandle = core.dispatcher.resolve(model, "/context");
        checkExplain(core, model, ctxHandle, "mask", { allowed: true });
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"], status: "stopped" });
        checkExplain(core, model, "/context", "mask", { allowed: false });
        checkExplain(core, model, ctxHandle, "mask", { allowed: false });
        assert.throws(() => core.projection.setRef("ctx-1", { kind: "bind-bundle", targetInstanceId: UUID_B }), DENIED);
    }));

test("shadowing an alias invalidates alias-resolved handles while canonical handles survive rename, and own-name alias is rejected", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["*"] });
        assert.throws(() => core.projection.setRef("ctx-1", { alias: "box-b", kind: "bind-bundle", targetInstanceId: UUID_B }), INVALID_TARGET);

        core.projection.setRef("ctx-1", { alias: "worker-one", kind: "bind-bundle", targetInstanceId: UUID_B });
        const aliasHandle = core.dispatcher.resolve(model, "/instances/worker-one/file");
        const canonicalHandle = core.dispatcher.resolve(model, "/instances/box-b/file");
        assert.equal(aliasHandle.resolvedAlias, "worker-one");
        assert.equal(canonicalHandle.resolvedAlias, undefined);

        const UUID_SHADOW = "55555555-5555-4555-8555-555555555555";
        upsertBox(core, UUID_SHADOW, "worker-one");
        core.registry.upsertCapability({ capabilityId: "file", definitionId: "file", instanceId: UUID_SHADOW });

        assert.equal(core.dispatcher.resolve(model, "/instances/worker-one/file").instanceId, UUID_SHADOW);
        checkExplain(core, model, aliasHandle, "read", { layer: "handle" });
        await assert.rejects(
            core.dispatcher.invoke(model, aliasHandle, "read", {}),
            objErr({ code: "object.notFound", layer: "path", message: 'Resource "/instances/worker-one/file" was not found.' }),
        );

        core.registry.renameInstance(UUID_B, "box-b-renamed");
        assert.deepEqual(await core.dispatcher.invoke(model, canonicalHandle, "read", {}), {
            input: {}, instanceId: UUID_B, instanceName: "box-b-renamed", method: "read", uuid: deriveCapabilityUuid(UUID_B, "file"),
        });
    }));

test("instance-bundle status matrix, maintenance Facet, and visibleObjects stay consistent", () =>
    withCore((core) => {
        const owner = ownerRoot();
        core.registry.registerDefinition({
            id: "instance-bundle", kind: "instance-bundle", scope: "instance",
            methods: [{ mutating: true, name: "exec", visibility: "caller" }],
        });
        core.dispatcher.registerHandler("instance-bundle", (h, method) => ({ instanceId: h.instanceId ?? null, method }));

        const activeHandle = core.dispatcher.resolve(owner, "/instances/box-b");
        const hasBundle = () => core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances/box-b");
        assert.equal(hasBundle(), true);
        checkExplain(core, owner, activeHandle, "exec", { allowed: true });

        for (const status of ["disabled", "stopped"] as const) {
            upsertBox(core, UUID_B, "box-b", { enabled: status !== "disabled", status });
            assert.throws(() => core.dispatcher.resolve(owner, "/instances/box-b"), objErr({ code: "object.notFound", layer: "status" }));
            checkExplain(core, owner, activeHandle, "exec", { allowed: false, layer: "status" });
            assert.equal(hasBundle(), false);
        }

        core.registry.registerDefinition({
            id: "instance-bundle", kind: "instance-bundle", scope: "instance",
            methods: [
                { mutating: true, name: "exec", visibility: "caller" },
                { maintenanceWhenDisabled: true, name: "inspect", visibility: "owner" },
            ],
        });
        checkExplain(core, owner, "/instances/box-b", "inspect", { allowed: true });
        checkExplain(core, owner, "/instances/box-b", "exec", { allowed: false });
        assert.equal(hasBundle(), true);

        core.registry.removeInstance(UUID_B);
        checkExplain(core, owner, "/instances/box-b", "inspect", { allowed: false });
        checkExplain(core, owner, activeHandle, "inspect", { allowed: false });
        assert.equal(hasBundle(), false);
    }));

test("/contexts delegation uses allowContexts, empty method allowlists fail resolve, and __proto__ permission keys remain intact", () =>
    withCore((core) => {
        const owner = ownerRoot();
        core.registry.registerDefinition({ id: "control.contexts", kind: "control", methods: [{ name: "list", visibility: "owner" }], scope: "control" });
        core.registry.upsertControlObject("contexts", "control.contexts");

        const controlOnlyExt = extPrincipal(owner, "control-only-ext", { allowControl: true, allowedCapabilities: { file: [] } });
        for (const path of ["/contexts", "/instances/box-a/file"]) {
            assert.throws(() => core.dispatcher.resolve(controlOnlyExt, path), objErr({ layer: "delegation" }));
        }
        checkExplain(core, extPrincipal(owner, "contexts-ext", { allowContexts: true, allowedCapabilities: {} }), "/contexts", "list", { allowed: true });

        const protoMap = Object.create(null) as Record<string, readonly string[]>;
        Object.defineProperty(protoMap, "__proto__", { enumerable: true, value: ["read"] });
        for (const dict of [
            intersectBundlePermissions({ allowMethods: protoMap }, { allowMethods: protoMap })?.allowMethods,
            intersectDelegationCeilings({ allowedCapabilities: protoMap }, { allowedCapabilities: protoMap }).allowedCapabilities,
        ]) {
            assert.ok(dict !== undefined);
            assert.equal(Object.getPrototypeOf(dict), null);
            assert.equal(Object.hasOwn(dict, "__proto__"), true);
            assert.deepEqual(dict["__proto__"], ["read"]);
        }
    }));

test("model alias errors preserve resolvedPath across method denials and missing handlers, bundle allowCapabilities spares bundle methods, and registry reserves current", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        assert.throws(() => upsertBox(core, "66666666-6666-4666-8666-666666666666", "current"), /reserved/u);
        assert.throws(() => core.registry.renameInstance(UUID_B, "current"), /reserved/u);

        core.registry.registerDefinition({ id: "instance-bundle", kind: "instance-bundle", methods: [{ name: "status", visibility: "caller" }], scope: "instance" });
        core.dispatcher.registerHandler("instance-bundle", (h, method) => ({ instanceId: h.instanceId ?? null, method }));
        core.registry.registerDefinition(capDef("unhandled", [{ name: "ping", visibility: "caller" }]));
        core.registry.upsertCapability({ capabilityId: "unhandled", definitionId: "unhandled", instanceId: UUID_B });

        core.projection.setRef("ctx-1", {
            alias: "worker-one", kind: "bind-bundle", permission: { allowCapabilities: ["file", "unhandled"], readOnly: true }, targetInstanceId: UUID_B, workspace: "/srv/b",
        });
        assert.deepEqual(await core.dispatcher.invoke(model, "/instances/worker-one", "status", {}), { instanceId: UUID_B, method: "status" });

        const aliasFileHandle = core.dispatcher.resolve(model, "/instances/worker-one/file");
        const aliasUnhandledHandle = core.dispatcher.resolve(model, "/instances/worker-one/unhandled");
        for (const [target, method, path] of [
            ["/instances/worker-one/file", "write", "/instances/worker-one/file"],
            [aliasFileHandle, "write", "/instances/worker-one/file"],
            ["/instances/worker-one/unhandled", "ping", "/instances/worker-one/unhandled"],
            [aliasUnhandledHandle, "ping", "/instances/worker-one/unhandled"],
        ] as const) {
            await assert.rejects(core.dispatcher.invoke(model, target, method, {}), scrubbedNotFound(path));
        }

        const rawHandle = core.dispatcher.resolve(model, "/instances/box-a/file");
        core.registry.renameInstance(UUID_A, "renamed-entry-a");
        await assert.rejects(core.dispatcher.invoke(model, { ...rawHandle, resolvedPath: undefined }, "nonexistent", {}), scrubbedNotFound("/instances/box-a/file"));
    }));

test("controlMounts rule projection and bind-control refs delegate /control/instances methods monotonically and invalidate old handles on revoke", () =>
    withCore(async (core) => {
        core.registry.registerDefinition({
            id: "control.instances", kind: "control", scope: "control",
            methods: [
                ...["create", "enable", "disable", "update", "rename", "delete"].map((name) => ({ mutating: true, name, visibility: "caller" as const })),
                { mutating: true, name: "purgeAll", visibility: "owner" },
            ],
        });
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        assert.throws(() => core.dispatcher.resolve(model, "/control/instances"), NOT_FOUND);

        upsertBox(core, UUID_A, "box-a", { controlMounts: { instances: ["create", "enable", "disable", "purgeAll"] }, remoteAcl: ["box-b"] });
        const mounted = core.dispatcher.visibleObjects(model).find((e) => e.handle.path === "/control/instances");
        assert.deepEqual(mounted?.definition.methods.map((m) => m.name), ["create", "enable", "disable"]);

        const ruleHandle = core.dispatcher.resolve(model, "/control/instances");
        for (const m of ["create", "disable"]) assert.deepEqual(await core.dispatcher.invoke(model, ruleHandle, m, {}), { controlMethod: m });
        for (const m of ["delete", "purgeAll"]) await assert.rejects(core.dispatcher.invoke(model, ruleHandle, m, {}), NOT_FOUND);

        core.projection.setRef("ctx-1", { kind: "bind-control", objectId: "instances", permission: { allowedMethods: ["create", "delete"] } });
        const narrowedHandle = core.dispatcher.resolve(model, "/control/instances");
        assert.ok(narrowedHandle.controlRefId !== undefined);
        for (const [m, allowed] of [["create", true], ["disable", false], ["delete", false]] as const) {
            checkExplain(core, model, narrowedHandle, m, { allowed });
        }

        core.projection.removeControlBinding("ctx-1", "instances");
        checkExplain(core, model, narrowedHandle, "create", { allowed: false, layer: "handle" });

        core.projection.setRef("ctx-1", { kind: "bind-control", objectId: "instances", permission: { allowedMethods: ["create", "delete"] } });
        const boundBeforeClear = core.dispatcher.resolve(model, "/control/instances");
        checkExplain(core, model, boundBeforeClear, "create", { allowed: true });
        checkExplain(core, model, boundBeforeClear, "delete", { allowed: false });
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"] });
        checkExplain(core, model, boundBeforeClear, "create", { allowed: false });
        checkExplain(core, model, boundBeforeClear, "delete", { allowed: false });
        assert.throws(() => core.dispatcher.resolve(model, "/control/instances"), NOT_FOUND);

        upsertBox(core, UUID_A, "box-a", { controlMounts: { instances: [] }, remoteAcl: ["box-b"] });
        checkExplain(core, model, ruleHandle, "create", { allowed: false });

        assert.throws(
            () => core.projection.setRef("ctx-1", { kind: "bind-control", objectId: "contexts", permission: { allowedMethods: ["list"] } }),
            INVALID_TARGET,
        );
        assert.throws(() => upsertBox(core, UUID_A, "box-a", { controlMounts: { contexts: ["list"] } }), /contexts/u);
    }));

test("ObjectRegistry materializes one frozen stateless-ctx per entry instance and removes it when entry instance is deleted", () =>
    withCore((core) => {
        const first = core.registry.ensureStatelessContext(UUID_A);
        const second = core.registry.ensureStatelessContext(UUID_A);
        assert.equal(first.ctxId, second.ctxId);
        assert.equal(first.stateless, true);
        assert.equal(first.entryInstanceId, UUID_A);

        const stateless = modelInContext(first.ctxId, UUID_A, "box-a", true);
        assert.throws(() => core.dispatcher.resolve(stateless, "/context"), NOT_FOUND);
        assert.throws(() => core.projection.maskInstance(first.ctxId, UUID_B), DENIED);
        assert.equal(core.dispatcher.resolve(stateless, "/instances/box-a").workspace, undefined);

        core.registry.removeInstance(UUID_A);
        assert.equal(core.registry.getStatelessContext(UUID_A), undefined);
        checkExplain(core, stateless, "/instances/box-a/file", "read", { allowed: false });
    }));
