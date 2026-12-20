import assert from "node:assert/strict";
import test from "node:test";
import { deriveCapabilityUuid } from "@portable-devshell/shared";
import type { Principal } from "../../../src/object/Api.js";
import { isOwnerPrincipal } from "../../../src/object/Public.js";
import {
    NOT_FOUND,
    NOT_FOUND_PATH,
    UUID_A,
    UUID_B,
    UUID_C,
    capDef,
    checkExplain,
    modelInContext,
    objErr,
    ownerRoot,
    upsertBox,
    withCore,
} from "./ObjectTestHarness.js";

test("ObjectRegistry derives deterministic capability UUIDs and isolates definitionRevision from policyEpoch", () =>
    withCore((core) => {
        const rev = core.registry.definitionRevision,
            epoch = core.registry.policyEpoch;
        assert.equal(
            core.registry.getCapability(UUID_B, "artifact")!.uuid,
            deriveCapabilityUuid(UUID_B, "artifact"),
        );
        core.registry.upsertCapability({
            capabilityId: "artifact",
            definitionId: "artifact",
            instanceId: UUID_B,
            status: "disabled",
        });
        assert.equal(core.registry.definitionRevision, rev);
        assert.ok(core.registry.policyEpoch > epoch);
    }));

test("entry security.remote is non-transitive and tightening ACL immediately revokes remote access", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
        checkExplain(core, model, "/instances/box-c/file", "read", { layer: "remote-acl" });
        assert.throws(
            () => core.dispatcher.resolve(model, "/instances/box-c/file"),
            objErr({
                code: "object.notFound",
                layer: "path",
                message: 'Resource "/instances/box-c/file" was not found.',
                noTargetUuid: true,
            }),
        );
        assert.deepEqual(
            await core.dispatcher.invoke(model, "/instances/box-b/file", "read", {
                path: "README.md",
            }),
            {
                input: { path: "README.md" },
                instanceId: UUID_B,
                instanceName: "box-b",
                method: "read",
                uuid: deriveCapabilityUuid(UUID_B, "file"),
            },
        );

        upsertBox(core, UUID_A, "box-a", { remoteAcl: [] });
        assert.equal(
            core.dispatcher.headers(model).some((h) => h.path.startsWith("/instances/box-b")),
            false,
        );
        checkExplain(core, model, "/instances/box-b/file", "read", { layer: "remote-acl" });
        await assert.rejects(
            core.dispatcher.invoke(model, "/instances/box-b/file", "read", { path: "README.md" }),
            objErr({ code: "object.notFound", layer: "path", noTargetUuid: true }),
        );
    }));

test("context maskedInstanceIds hides target instance and rejects with mask layer", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-2", UUID_A, "box-a");
        core.registry.upsertContext({
            ctxId: "ctx-2",
            entryInstanceId: UUID_A,
            maskedInstanceIds: [UUID_B],
        });
        checkExplain(core, model, "/instances/box-b/file", "read", {
            allowed: false,
            layer: "mask",
        });
        await assert.rejects(
            core.dispatcher.invoke(model, "/instances/box-b/file", "read", {}),
            NOT_FOUND_PATH,
        );
        assert.equal(
            core.dispatcher.headers(model).some((h) => h.path.startsWith("/instances/box-b")),
            false,
        );
    }));

test("Owner parity across channels and /control /contexts isolation from Context space", () =>
    withCore(async (core) => {
        const internal = core.registry.ensureStatelessContext(UUID_A);
        assert.equal(
            core.dispatcher.headers(ownerRoot()).some((h) => h.uuid === internal.uuid),
            false,
        );
        assert.throws(
            () => core.dispatcher.resolve(ownerRoot(), `/contexts/${internal.ctxId}`),
            NOT_FOUND,
        );
        for (const owner of [
            ownerRoot("local-socket"),
            ownerRoot("oauth2"),
            ownerRoot("bearer-token"),
        ]) {
            assert.equal(isOwnerPrincipal(owner), true);
            assert.deepEqual(await core.dispatcher.invoke(owner, "/instances", "list", {}), {
                controlMethod: "list",
            });
            checkExplain(core, owner, "/contexts/ctx-1", "info", { allowed: true });
        }

        const model = modelInContext("ctx-1", UUID_A, "box-a");
        assert.equal(isOwnerPrincipal(model), false);
        checkExplain(core, model, "/instances", "list", { allowed: false, layer: "space" });
        checkExplain(core, model, "/contexts/ctx-1", "info", { allowed: false, layer: "space" });
        checkExplain(core, model, "/instances/box-a/secret", "set", {
            allowed: false,
            layer: "visibility",
        });
        checkExplain(core, model, "/instances/box-a/secret", "get", { allowed: true });
    }));

test("disabled capability unmounts in Context space, preserves Owner maintenance Facet, and invalidates cache on definition update", () =>
    withCore(async (core) => {
        const owner = ownerRoot(),
            model = modelInContext("ctx-1", UUID_A, "box-a");
        core.registry.upsertCapability({
            capabilityId: "artifact",
            definitionId: "artifact",
            instanceId: UUID_A,
            status: "disabled",
        });
        checkExplain(core, model, "/instances/box-a/artifact", "shares", {
            allowed: false,
            layer: "status",
        });
        const ownerHandle = core.dispatcher.resolve(owner, "/instances/box-a/artifact");
        assert.equal(ownerHandle.disabledMaintenanceFacet, true);
        assert.deepEqual(await core.dispatcher.invoke(owner, ownerHandle.path, "revoke", {}), {
            disabledMaintenanceFacet: true,
            instanceId: UUID_A,
            method: "revoke",
        });
        await assert.rejects(
            core.dispatcher.invoke(owner, ownerHandle.path, "share", {}),
            objErr({ code: "object.permissionDenied", layer: "status" }),
        );
        const described = core.dispatcher.describeObject(owner, "/instances/box-a/artifact")!;
        assert.equal(described.disabledMaintenanceFacet, true);
        assert.deepEqual(
            described.methods.map((m) => m.name),
            ["shares", "revoke"],
        );

        core.registry.registerDefinition(
            capDef("custom-cap", [{ mutating: true, name: "create", visibility: "caller" }]),
        );
        core.registry.upsertCapability({
            capabilityId: "custom-cap",
            definitionId: "custom-cap",
            instanceId: UUID_A,
            status: "disabled",
        });
        assert.throws(
            () => core.dispatcher.resolve(owner, "/instances/box-a/custom-cap"),
            NOT_FOUND,
        );
        core.registry.registerDefinition(
            capDef("custom-cap", [
                { mutating: true, name: "create", visibility: "caller" },
                { maintenanceWhenDisabled: true, name: "cleanup", visibility: "caller" },
            ]),
        );
        checkExplain(core, owner, "/instances/box-a/custom-cap", "cleanup", { allowed: true });
        checkExplain(core, owner, "/instances/box-a/custom-cap", "create", { allowed: false });

        core.registry.upsertControlObject("/instances", "control.instances", "disabled");
        assert.equal(
            core.dispatcher.headers(owner).some((h) => h.path === "/instances"),
            false,
        );
        assert.throws(() => core.dispatcher.resolve(owner, "/instances"), NOT_FOUND);
    }));

test("stateless contexts are frozen, isolated per entry, and deleted with their entry instance", () =>
    withCore((core) => {
        const sA = core.registry.ensureStatelessContext(UUID_A),
            sB = core.registry.ensureStatelessContext(UUID_B);
        assert.notEqual(sA.ctxId, sB.ctxId);
        assert.equal(sA.stateless, true);
        const statelessModel = modelInContext(sA.ctxId, UUID_A, "box-a", true);
        checkExplain(core, statelessModel, "/context", "info", { allowed: false, layer: "space" });
        checkExplain(core, statelessModel, "/instances/box-a/file", "read", { allowed: true });

        core.registry.removeInstance(UUID_A);
        assert.equal(core.registry.getContext(sA.ctxId), undefined);
    }));

test("context immutability, entry deactivation, and controlMounts monotonic delegation", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a");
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

        const mismatchedActor: Principal = {
            actor: {
                entryInstanceId: UUID_C,
                entryInstanceName: "box-c",
                kind: "mcp-client",
                subjectId: "c1",
            },
            audience: "model",
            effectiveSpace: model.effectiveSpace,
        };
        checkExplain(core, mismatchedActor, "/context", "info", { allowed: false, layer: "space" });

        checkExplain(core, model, "/context", "mask", { allowed: true });
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"], status: "stopped" });
        checkExplain(core, model, "/context", "mask", { allowed: false });
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"], status: "active" });

        core.registry.registerDefinition({
            id: "control.instances",
            kind: "control",
            scope: "control",
            methods: [
                ...["create", "enable", "disable", "delete"].map((name) => ({
                    mutating: true,
                    name,
                    visibility: "caller" as const,
                })),
                { mutating: true, name: "purgeAll", visibility: "owner" },
            ],
        });
        assert.throws(() => core.dispatcher.resolve(model, "/instances"), NOT_FOUND);
        upsertBox(core, UUID_A, "box-a", {
            controlMounts: { instances: ["create", "enable", "disable", "purgeAll"] },
            remoteAcl: ["box-b"],
        });
        assert.deepEqual(
            core.dispatcher.describeObject(model, "/instances")?.methods.map((m) => m.name),
            ["create", "enable", "disable"],
        );
        for (const m of ["create", "disable"]) {
            assert.deepEqual(await core.dispatcher.invoke(model, "/instances", m, {}), {
                controlMethod: m,
            });
        }
        checkExplain(core, model, "/instances", "delete", {
            allowed: false,
            layer: "capability-permission",
        });
        checkExplain(core, model, "/instances", "purgeAll", {
            allowed: false,
            layer: "visibility",
        });
    }));

test("control-scoped extension capabilities mount under /extensions/<id>/<cap>", () =>
    withCore(async (core) => {
        const owner = ownerRoot(),
            model = modelInContext("ctx-1", UUID_A, "box-a");
        core.registry.registerDefinition({
            extensionId: "ext-ctrl",
            id: "ext-ctrl-cap",
            kind: "control",
            methods: [
                { name: "ping", visibility: "caller" },
                { mutating: true, name: "admin", visibility: "owner" },
            ],
            scope: "control",
        });
        core.registry.upsertControlObject(
            "/extensions/ext-ctrl/ext-ctrl-cap",
            "ext-ctrl-cap",
            "active",
            "capability",
        );
        core.dispatcher.registerHandler("ext-ctrl-cap", (_h, method) => ({ method, ok: true }));
        const header = core.dispatcher
            .headers(owner)
            .find((h) => h.path === "/extensions/ext-ctrl/ext-ctrl-cap");
        assert.equal(header?.extensionId, "ext-ctrl");
        assert.deepEqual(
            await core.dispatcher.invoke(owner, "/extensions/ext-ctrl/ext-ctrl-cap", "admin", {}),
            { method: "admin", ok: true },
        );
        checkExplain(core, model, "/extensions/ext-ctrl/ext-ctrl-cap", "ping", {
            allowed: false,
            layer: "space",
        });
    }));
