import assert from "node:assert/strict";
import test from "node:test";
import { deriveCapabilityUuid } from "@portable-devshell/shared";
import type { Principal } from "../../../src/object/Api.js";
import {
    intersectBundlePermissions,
    intersectDelegationCeilings,
    isOwnerPrincipal,
    spaceKeyOf,
} from "../../../src/object/Public.js";
import {
    DENIED,
    DENIED_DELEGATION,
    INVALID_TARGET,
    NOT_FOUND,
    NOT_FOUND_PATH,
    UUID_A,
    UUID_B,
    UUID_B_NEW,
    UUID_C,
    capDef,
    checkExplain,
    extPrincipal,
    modelInContext,
    objErr,
    ownerRoot,
    scrubbedNotFound,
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
        core.registry.setCapabilityStatus(UUID_B, "artifact", "disabled");
        assert.equal(core.registry.definitionRevision, rev);
        assert.ok(core.registry.policyEpoch > epoch);
    }));

test("entry security.remote is non-transitive and tightening ACL immediately invalidates bindings and handles", () =>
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

        core.projection.setRef("ctx-1", {
            alias: "ih-b",
            kind: "bind-bundle",
            targetInstanceId: UUID_B,
            workspace: "/srv/b",
        });
        const handleB = core.dispatcher.resolve(model, "/instances/ih-b/file");
        assert.deepEqual([handleB.instanceId, handleB.workspace], [UUID_B, "/srv/b"]);
        assert.deepEqual(
            await core.dispatcher.invoke(model, handleB, "read", { path: "README.md" }),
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
            core.dispatcher.visibleObjects(model).some((e) => e.handle.instanceId === UUID_B),
            false,
        );
        for (const t of [handleB, "/instances/ih-b/file"] as const)
            checkExplain(core, model, t, "read", { layer: "remote-acl" });
        await assert.rejects(
            core.dispatcher.invoke(model, handleB, "read", { path: "README.md" }),
            objErr({ code: "object.notFound", layer: "path", noTargetUuid: true }),
        );
        assert.throws(() => core.dispatcher.resolve(model, "/instances/ih-b/file"), NOT_FOUND_PATH);
    }));

test("monotonic mask overrides aliases, explicit bindings, and handles by target UUID", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-2", UUID_A, "box-a");
        core.projection.setRef("ctx-2", {
            alias: "ih-b",
            kind: "bind-bundle",
            targetInstanceId: UUID_B,
            workspace: "/srv/b",
        });
        core.projection.setRef("ctx-2", {
            capabilityId: "file",
            kind: "bind-capability",
            permission: { allowedMethods: ["read"] },
            targetInstanceId: UUID_B,
        });
        const handleB = core.dispatcher.resolve(model, "/instances/ih-b/file");

        core.projection.maskInstance("ctx-2", UUID_B);
        assert.equal(core.projection.isMasked("ctx-2", UUID_B), true);
        assert.deepEqual(core.projection.referencingContexts(UUID_B), ["ctx-2"]);
        assert.deepEqual(core.projection.listRefs("ctx-2"), [
            { kind: "mask", targetInstanceId: UUID_B },
        ]);
        assert.equal(core.projection.resolveBoundAlias("ctx-2", "ih-b"), undefined);
        core.projection.setRef("ctx-2", {
            alias: "ih-b",
            kind: "bind-bundle",
            targetInstanceId: UUID_C,
        });
        assert.equal(core.projection.resolveBoundAlias("ctx-2", "ih-b"), UUID_C);
        core.projection.removeBinding("ctx-2", UUID_C);
        assert.throws(
            () =>
                core.projection.setRef("ctx-2", { kind: "bind-bundle", targetInstanceId: UUID_B }),
            objErr({ layer: "mask" }),
        );

        for (const p of ["/instances/box-b/file", "/instances/ih-b/file"])
            assert.throws(() => core.dispatcher.resolve(model, p), NOT_FOUND_PATH);
        for (const t of ["/instances/box-b/file", handleB] as const)
            checkExplain(core, model, t, "read", { layer: "mask" });
        await assert.rejects(core.dispatcher.invoke(model, handleB, "read", {}), NOT_FOUND_PATH);

        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["*"] });
        core.registry.renameInstance(UUID_B, "box-b-2");
        checkExplain(core, model, "/instances/box-b-2/file", "read", { layer: "mask" });
        assert.throws(
            () => core.dispatcher.resolve(model, "/instances/box-b-2/file"),
            NOT_FOUND_PATH,
        );
    }));

test("Owner parity across channels, /control and /contexts isolation, and extension delegation ceilings", () =>
    withCore(async (core) => {
        const owners = [ownerRoot("local-socket"), ownerRoot("oauth2"), ownerRoot("bearer-token")];
        for (const owner of owners) {
            assert.equal(isOwnerPrincipal(owner), true);
            assert.deepEqual(await core.dispatcher.invoke(owner, "/instances", "create", {}), {
                controlMethod: "create",
            });
            assert.deepEqual(await core.dispatcher.invoke(owner, "/contexts/ctx-1", "info", {}), {
                ctxId: "ctx-1",
                method: "info",
                path: "/contexts/ctx-1",
            });
        }

        const model = modelInContext("ctx-1", UUID_A, "box-a");
        for (const blocked of ["/instances", "/contexts/ctx-1"])
            assert.throws(() => core.dispatcher.resolve(model, blocked), NOT_FOUND);
        assert.deepEqual(await core.dispatcher.invoke(model, "/context", "info", {}), {
            ctxId: "ctx-1",
            method: "info",
            path: "/context",
        });

        const spoofedRoot: Principal = {
            actor: model.actor,
            audience: "model",
            effectiveSpace: { kind: "root" },
        };
        checkExplain(core, spoofedRoot, "/instances", "list", { layer: "space" });
        assert.throws(() => core.dispatcher.resolve(spoofedRoot, "/instances"), NOT_FOUND_PATH);

        const pluginCeiling = { allowedCapabilities: { file: ["read"] } };
        for (const parent of owners.slice(0, 2)) {
            const delegated = extPrincipal(parent, "readonly-helper", pluginCeiling);
            assert.deepEqual(
                await core.dispatcher.invoke(delegated, "/instances/box-a/file", "read", {}),
                {
                    input: {},
                    instanceId: UUID_A,
                    instanceName: "box-a",
                    method: "read",
                    uuid: deriveCapabilityUuid(UUID_A, "file"),
                },
            );
            for (const [p, m] of [
                ["/instances/box-a/file", "write"],
                ["/instances/box-a/secret", "get"],
                ["/instances", "create"],
            ] as const) {
                await assert.rejects(
                    core.dispatcher.invoke(delegated, p, m, {}),
                    DENIED_DELEGATION,
                );
            }
        }

        const owner = owners[0]!,
            missingCeiling = extPrincipal(owner, "untrusted-ext");
        checkExplain(core, missingCeiling, "/instances", "create", { allowed: false });
        assert.throws(
            () => core.dispatcher.resolve(missingCeiling, "/instances/box-a/file"),
            DENIED_DELEGATION,
        );
        assert.deepEqual(core.dispatcher.visibleObjects(missingCeiling), []);

        core.registry.registerDefinition(
            capDef("toString", [{ name: "read", visibility: "caller" }]),
        );
        core.registry.upsertCapability({
            capabilityId: "toString",
            definitionId: "toString",
            instanceId: UUID_A,
        });
        core.registry.registerDefinition({
            id: "control.contexts",
            kind: "control",
            methods: [{ name: "list", visibility: "owner" }],
            scope: "control",
        });
        core.registry.upsertControlObject("/contexts", "control.contexts");

        const narrowExt = extPrincipal(owner, "narrow-ext", pluginCeiling);
        for (const p of ["/instances", "/instances/box-a/secret", "/instances/box-a/toString"])
            assert.throws(() => core.dispatcher.resolve(narrowExt, p), DENIED_DELEGATION);
        const ctrlOnly = extPrincipal(owner, "ctrl-only", {
            allowControl: true,
            allowedCapabilities: { file: [] },
        });
        for (const p of ["/contexts", "/instances/box-a/file"])
            assert.throws(() => core.dispatcher.resolve(ctrlOnly, p), DENIED_DELEGATION);
        checkExplain(
            core,
            extPrincipal(owner, "ctx-ext", { allowContexts: true, allowedCapabilities: {} }),
            "/contexts",
            "list",
            { allowed: true },
        );

        const chained = intersectDelegationCeilings(pluginCeiling, {
            allowControl: true,
            allowedCapabilities: { file: "*", secret: "*" },
        });
        assert.deepEqual(
            [
                chained.allowControl,
                chained.allowContexts,
                Object.getPrototypeOf(chained.allowedCapabilities),
                Object.entries(chained.allowedCapabilities),
            ],
            [false, false, null, [["file", ["read"]]]],
        );
        assert.equal(
            Object.hasOwn(
                intersectDelegationCeilings(pluginCeiling, {
                    allowedCapabilities: { toString: ["read"] },
                }).allowedCapabilities,
                "toString",
            ),
            false,
        );

        const protoMap = Object.create(null) as Record<string, readonly string[]>;
        Object.defineProperty(protoMap, "__proto__", { enumerable: true, value: ["read"] });
        for (const dict of [
            intersectBundlePermissions({ allowMethods: protoMap }, { allowMethods: protoMap })
                ?.allowMethods,
            intersectDelegationCeilings(
                { allowedCapabilities: protoMap },
                { allowedCapabilities: protoMap },
            ).allowedCapabilities,
        ]) {
            assert.ok(
                dict && Object.getPrototypeOf(dict) === null && Object.hasOwn(dict, "__proto__"),
            );
            assert.deepEqual(dict["__proto__"], ["read"]);
        }
    }));

test("disabled capability unmounts in Context space, preserves Owner maintenance Facet, and invalidates cache on definition update", () =>
    withCore(async (core) => {
        const owner = ownerRoot(),
            model = modelInContext("ctx-1", UUID_A, "box-a");
        const modelHandle = core.dispatcher.resolve(model, "/instances/box-a/artifact");

        core.registry.setCapabilityStatus(UUID_A, "artifact", "disabled");
        assert.throws(() => core.dispatcher.resolve(model, "/instances/box-a/artifact"), NOT_FOUND);
        await assert.rejects(core.dispatcher.invoke(model, modelHandle, "shares", {}), NOT_FOUND);
        assert.equal(
            core.dispatcher
                .visibleObjects(model)
                .some((e) => e.handle.path === "/instances/box-a/artifact"),
            false,
        );

        const ownerHandle = core.dispatcher.resolve(owner, "/instances/box-a/artifact");
        assert.equal(ownerHandle.disabledMaintenanceFacet, true);
        assert.deepEqual(await core.dispatcher.invoke(owner, ownerHandle, "revoke", {}), {
            disabledMaintenanceFacet: true,
            instanceId: UUID_A,
            method: "revoke",
        });
        await assert.rejects(
            core.dispatcher.invoke(owner, ownerHandle, "share", {}),
            objErr({ code: "object.permissionDenied", layer: "status" }),
        );
        const humanArtifact = core.dispatcher
            .visibleObjects(owner)
            .find((e) => e.handle.path === "/instances/box-a/artifact")!;
        assert.equal(humanArtifact.disabledMaintenanceFacet, true);
        const shareMethod = humanArtifact.methods.find((m) => m.descriptor.name === "share")!;
        assert.equal(shareMethod.allowed, false);
        assert.match(shareMethod.deniedReason!, /only maintenance methods/u);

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
        for (const [m, allowed] of [
            ["cleanup", true],
            ["create", false],
        ] as const)
            checkExplain(core, owner, "/instances/box-a/custom-cap", m, { allowed });

        core.registry.setCapabilityStatus(UUID_A, "file", "stopped");
        checkExplain(core, owner, "/instances/box-a/file", "read", { allowed: false });
        core.registry.setCapabilityStatus(UUID_A, "file", "active");
        core.registry.upsertControlObject("/instances", "control.instances", "disabled");
        assert.equal(
            core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances"),
            false,
        );
        assert.throws(() => core.dispatcher.resolve(owner, "/instances"), NOT_FOUND);

        core.projection.setRef("ctx-1", {
            kind: "bind-bundle",
            permission: { readOnly: true },
            targetInstanceId: UUID_B,
            workspace: "/srv/b",
        });
        assert.deepEqual(
            core.dispatcher
                .visibleObjects(model)
                .find((e) => e.handle.path === "/instances/box-b/file")
                ?.definition.methods.map((m) => m.name),
            ["read"],
        );
        core.registry.registerDefinition(
            capDef("ctx-secret", [{ mutating: true, name: "put", visibility: "context" }]),
        );
        core.registry.upsertCapability({
            capabilityId: "ctx-secret",
            definitionId: "ctx-secret",
            instanceId: UUID_A,
        });
        checkExplain(
            core,
            modelInContext("stateless-a", UUID_A, "box-a", false),
            "/instances/box-a/ctx-secret",
            "put",
            { allowed: false },
        );
    }));

test("rename preserves UUID handle identity while delete+recreate invalidates old handles; alias shadowing & validation", () =>
    withCore(async (core) => {
        const owner = ownerRoot(),
            model = modelInContext("ctx-1", UUID_A, "box-a");
        const handleB = core.dispatcher.resolve(owner, "/instances/box-b/file");

        core.registry.renameInstance(UUID_B, "box-b-renamed");
        assert.deepEqual(await core.dispatcher.invoke(owner, handleB, "read", {}), {
            input: {},
            instanceId: UUID_B,
            instanceName: "box-b-renamed",
            method: "read",
            uuid: deriveCapabilityUuid(UUID_B, "file"),
        });

        assert.throws(() => core.projection.maskInstance("ctx-1", "box-b-renamed"), INVALID_TARGET);
        for (const alias of ["current", "box-c", "box-b-renamed"])
            assert.throws(
                () =>
                    core.projection.setRef("ctx-1", {
                        alias,
                        kind: "bind-bundle",
                        targetInstanceId: UUID_B,
                    }),
                INVALID_TARGET,
            );
        assert.throws(
            () => upsertBox(core, "66666666-6666-4666-8666-666666666666", "current"),
            /reserved/u,
        );
        assert.throws(() => core.registry.renameInstance(UUID_B, "current"), /reserved/u);

        core.projection.setRef("ctx-1", {
            alias: "worker-slot",
            kind: "bind-bundle",
            targetInstanceId: UUID_B,
        });
        core.registry.removeInstance(UUID_B);
        assert.deepEqual(core.projection.referencingContexts(UUID_B), []);
        upsertBox(core, UUID_B_NEW, "box-b-renamed", { caps: ["file"] });
        await assert.rejects(
            core.dispatcher.invoke(owner, handleB, "read", {}),
            objErr({ code: "object.notFound", layer: "handle" }),
        );
        assert.equal(
            core.dispatcher.resolve(owner, "/instances/box-b-renamed/file").instanceId,
            UUID_B_NEW,
        );

        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["*"] });
        core.projection.setRef("ctx-1", {
            alias: "worker-slot",
            kind: "bind-bundle",
            targetInstanceId: UUID_B_NEW,
        });
        assert.deepEqual(core.projection.referencingContexts(UUID_B_NEW), ["ctx-1"]);
        const aliasHandle = core.dispatcher.resolve(model, "/instances/worker-slot/file"),
            canonicalHandle = core.dispatcher.resolve(model, "/instances/box-b-renamed/file");
        assert.deepEqual(
            [aliasHandle.resolvedAlias, canonicalHandle.resolvedAlias],
            ["worker-slot", undefined],
        );

        const UUID_SHADOW = "55555555-5555-4555-8555-555555555555";
        upsertBox(core, UUID_SHADOW, "worker-slot", { caps: ["file"] });
        assert.equal(
            core.dispatcher.resolve(model, "/instances/worker-slot/file").instanceId,
            UUID_SHADOW,
        );
        checkExplain(core, model, aliasHandle, "read", { layer: "handle" });
        await assert.rejects(
            core.dispatcher.invoke(model, aliasHandle, "read", {}),
            objErr({
                code: "object.notFound",
                layer: "path",
                message: 'Resource "/instances/worker-slot/file" was not found.',
            }),
        );
        core.registry.renameInstance(UUID_B_NEW, "box-b-v3");
        assert.deepEqual(await core.dispatcher.invoke(model, canonicalHandle, "read", {}), {
            input: {},
            instanceId: UUID_B_NEW,
            instanceName: "box-b-v3",
            method: "read",
            uuid: deriveCapabilityUuid(UUID_B_NEW, "file"),
        });
    }));

test("stateless contexts are frozen, isolated per entry, and deleted with their entry instance", () =>
    withCore((core) => {
        const sA = core.registry.ensureStatelessContext(UUID_A),
            sB = core.registry.ensureStatelessContext(UUID_B);
        assert.equal(core.registry.ensureStatelessContext(UUID_A).ctxId, sA.ctxId);
        assert.notEqual(sA.ctxId, sB.ctxId);
        assert.equal(sA.stateless, true);

        const pA = modelInContext(sA.ctxId, UUID_A, "box-a", true),
            pB = modelInContext(sB.ctxId, UUID_B, "box-b", true);
        assert.throws(() => core.projection.maskInstance(sA.ctxId, UUID_B), DENIED);
        assert.throws(
            () =>
                core.projection.setRef(sA.ctxId, {
                    kind: "bind-bundle",
                    targetInstanceId: UUID_B,
                    workspace: "/srv/b",
                }),
            DENIED,
        );
        checkExplain(core, pA, "/context", "info", { layer: "space" });
        assert.throws(() => core.dispatcher.resolve(pA, "/context"), NOT_FOUND_PATH);
        assert.equal(core.dispatcher.resolve(pA, "/instances/box-a").workspace, undefined);
        checkExplain(core, pA, "/instances/box-c/file", "read", { allowed: false });
        checkExplain(core, pB, "/instances/box-b/file", "read", { allowed: true });

        core.registry.removeInstance(UUID_A);
        assert.equal(core.registry.getStatelessContext(UUID_A), undefined);
        assert.ok(core.registry.getStatelessContext(UUID_B));
        checkExplain(core, pA, "/instances/box-a/file", "read", { allowed: false });
    }));

test("bundle/capability permission intersection, defensive cloning, handle invalidation, cross-space & traversal checks, and alias scrubbed errors", () =>
    withCore(async (core) => {
        const model = modelInContext("ctx-1", UUID_A, "box-a"),
            owner = ownerRoot();
        core.registry.registerDefinition({
            id: "instance-bundle",
            kind: "instance-bundle",
            methods: [{ name: "status", visibility: "caller" }],
            scope: "instance",
        });
        core.dispatcher.registerHandler("instance-bundle", (h, method) => ({
            instanceId: h.instanceId ?? null,
            method,
        }));
        core.registry.registerDefinition(
            capDef("unhandled", [{ name: "ping", visibility: "caller" }]),
        );
        core.registry.upsertCapability({
            capabilityId: "unhandled",
            definitionId: "unhandled",
            instanceId: UUID_B,
        });

        const perm = { allowCapabilities: ["file", "unhandled"], readOnly: true };
        core.projection.setRef("ctx-1", {
            alias: "worker-one",
            kind: "bind-bundle",
            permission: perm,
            targetInstanceId: UUID_B,
            workspace: "/srv/b",
        });
        core.projection.setRef("ctx-1", {
            capabilityId: "file",
            kind: "bind-capability",
            permission: { allowedMethods: ["read", "write"] },
            targetInstanceId: UUID_B,
        });
        perm.readOnly = false;
        perm.allowCapabilities.push("secret");

        assert.deepEqual(
            await core.dispatcher.invoke(model, "/instances/worker-one", "status", {}),
            { instanceId: UUID_B, method: "status" },
        );
        const roHandle = core.dispatcher.resolve(model, "/instances/worker-one/file"),
            unhandledHandle = core.dispatcher.resolve(model, "/instances/worker-one/unhandled");
        assert.equal(roHandle.resolvedPath, "/instances/worker-one/file");
        checkExplain(core, model, roHandle, "read", { allowed: true });
        checkExplain(core, model, roHandle, "write", {
            allowed: false,
            layer: "bundle-permission",
        });

        for (const [target, method, path] of [
            ["/instances/worker-one/file", "write", "/instances/worker-one/file"],
            [roHandle, "write", "/instances/worker-one/file"],
            ["/instances/worker-one/unhandled", "ping", "/instances/worker-one/unhandled"],
            [unhandledHandle, "ping", "/instances/worker-one/unhandled"],
        ] as const)
            await assert.rejects(
                core.dispatcher.invoke(model, target, method, {}),
                scrubbedNotFound(path),
            );

        core.projection.removeBinding("ctx-1", UUID_B);
        checkExplain(core, model, roHandle, "read", { allowed: false, layer: "handle" });
        await assert.rejects(
            core.dispatcher.invoke(model, roHandle, "read", {}),
            objErr({
                code: "object.notFound",
                layer: "path",
                message: 'Resource "/instances/worker-one/file" was not found.',
                noTargetUuid: true,
            }),
        );

        const rootHandle = core.dispatcher.resolve(owner, "/instances/box-a/file");
        checkExplain(core, model, rootHandle, "read", { layer: "handle" });
        await assert.rejects(core.dispatcher.invoke(model, rootHandle, "read", {}), NOT_FOUND_PATH);
        assert.throws(
            () => core.dispatcher.resolve(owner, "/instances/../control/instances"),
            objErr({ code: "object.invalidPath" }),
        );

        const rawHandle = core.dispatcher.resolve(model, "/instances/box-a/file");
        core.registry.renameInstance(UUID_A, "renamed-entry-a");
        await assert.rejects(
            core.dispatcher.invoke(
                model,
                { ...rawHandle, resolvedPath: undefined },
                "nonexistent",
                {},
            ),
            scrubbedNotFound("/instances/box-a/file"),
        );
    }));

test("context lifecycle, entry immutability/deactivation, instance-bundle status matrix, and controlMounts monotonic delegation", () =>
    withCore(async (core) => {
        const owner = ownerRoot(),
            model = modelInContext("ctx-1", UUID_A, "box-a");
        core.projection.maskInstance("ctx-1", UUID_B);
        assert.deepEqual(core.projection.referencingContexts(UUID_B), ["ctx-1"]);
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
        assert.throws(
            () =>
                core.projection.setRef(
                    "ctx-1",
                    { kind: "bind-bundle", targetInstanceId: UUID_B },
                    { expectedEntryInstanceId: UUID_C },
                ),
            DENIED,
        );

        const ctxHandle = core.dispatcher.resolve(model, "/context");
        checkExplain(core, model, ctxHandle, "mask", { allowed: true });
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"], status: "stopped" });
        for (const t of ["/context", ctxHandle] as const)
            checkExplain(core, model, t, "mask", { allowed: false });
        assert.throws(
            () =>
                core.projection.setRef("ctx-1", { kind: "bind-bundle", targetInstanceId: UUID_B }),
            DENIED,
        );
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"], status: "active" });

        // controlMounts & bind-control monotonic delegation
        core.registry.registerDefinition({
            id: "control.instances",
            kind: "control",
            scope: "control",
            methods: [
                ...["create", "enable", "disable", "update", "rename", "delete"].map((name) => ({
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
            core.dispatcher
                .visibleObjects(model)
                .find((e) => e.handle.path === "/instances")
                ?.definition.methods.map((m) => m.name),
            ["create", "enable", "disable"],
        );

        const ruleHandle = core.dispatcher.resolve(model, "/instances");
        for (const m of ["create", "disable"])
            assert.deepEqual(await core.dispatcher.invoke(model, ruleHandle, m, {}), {
                controlMethod: m,
            });
        for (const m of ["delete", "purgeAll"])
            await assert.rejects(core.dispatcher.invoke(model, ruleHandle, m, {}), NOT_FOUND);
        core.projection.setRef("ctx-1", {
            kind: "bind-control",
            objectId: "instances",
            permission: { allowedMethods: ["create", "delete"] },
        });
        const narrowed = core.dispatcher.resolve(model, "/instances");
        assert.ok(narrowed.controlRefId !== undefined);
        for (const [m, allowed] of [
            ["create", true],
            ["disable", false],
            ["delete", false],
        ] as const)
            checkExplain(core, model, narrowed, m, { allowed });
        core.projection.removeControlBinding("ctx-1", "instances");
        checkExplain(core, model, narrowed, "create", { allowed: false, layer: "handle" });

        core.projection.setRef("ctx-1", {
            kind: "bind-control",
            objectId: "instances",
            permission: { allowedMethods: ["create", "delete"] },
        });
        const boundBeforeClear = core.dispatcher.resolve(model, "/instances");
        upsertBox(core, UUID_A, "box-a", { remoteAcl: ["box-b"] });
        for (const m of ["create", "delete"])
            checkExplain(core, model, boundBeforeClear, m, { allowed: false });
        assert.throws(() => core.dispatcher.resolve(model, "/instances"), NOT_FOUND);
        upsertBox(core, UUID_A, "box-a", {
            controlMounts: { instances: [] },
            remoteAcl: ["box-b"],
        });
        checkExplain(core, model, ruleHandle, "create", { allowed: false });
        assert.throws(
            () =>
                core.projection.setRef("ctx-1", {
                    kind: "bind-control",
                    objectId: "contexts",
                    permission: { allowedMethods: ["list"] },
                }),
            INVALID_TARGET,
        );
        assert.throws(
            () => upsertBox(core, UUID_A, "box-a", { controlMounts: { contexts: ["list"] } }),
            /contexts/u,
        );

        // Context removal, unregistered fail-closed, cache isolation
        core.registry.removeContext("ctx-1");
        assert.deepEqual(core.projection.referencingContexts(UUID_B), []);
        for (const p of ["/instances/box-b/file", "/instances/box-a/file"])
            checkExplain(core, model, p, "read", { allowed: false });
        checkExplain(
            core,
            modelInContext("ctx-unregistered", UUID_A, "box-a"),
            "/instances/box-a/file",
            "read",
            { allowed: false },
        );
        assert.throws(() => core.projection.maskInstance("ctx-unregistered", UUID_B), DENIED);
        assert.equal(
            core.projection.project({
                ctxId: "ctx-2",
                entryInstanceId: UUID_A,
                entryInstanceName: "box-a",
                kind: "context",
            }).contextActive,
            true,
        );
        const mismatched = core.projection.project({
            ctxId: "ctx-2",
            entryInstanceId: UUID_B,
            entryInstanceName: "box-b",
            kind: "context",
            stateless: true,
        });
        assert.deepEqual(
            [mismatched.contextActive, mismatched.instancesById.size, mismatched.selfContext],
            [false, 0, undefined],
        );

        // instance-bundle status matrix & maintenance facet
        core.registry.registerDefinition({
            id: "instance-bundle",
            kind: "instance-bundle",
            scope: "instance",
            methods: [{ mutating: true, name: "exec", visibility: "caller" }],
        });
        const hasBundle = () =>
            core.dispatcher.visibleObjects(owner).some((e) => e.handle.path === "/instances/box-b");
        const activeHandle = core.dispatcher.resolve(owner, "/instances/box-b");
        assert.equal(hasBundle(), true);
        checkExplain(core, owner, activeHandle, "exec", { allowed: true });
        for (const status of ["disabled", "stopped"] as const) {
            upsertBox(core, UUID_B, "box-b", { enabled: status !== "disabled", status });
            assert.throws(
                () => core.dispatcher.resolve(owner, "/instances/box-b"),
                objErr({ code: "object.notFound", layer: "status" }),
            );
            checkExplain(core, owner, activeHandle, "exec", { allowed: false, layer: "status" });
            assert.equal(hasBundle(), false);
        }
        core.registry.registerDefinition({
            id: "instance-bundle",
            kind: "instance-bundle",
            scope: "instance",
            methods: [
                { mutating: true, name: "exec", visibility: "caller" },
                { maintenanceWhenDisabled: true, name: "inspect", visibility: "owner" },
            ],
        });
        checkExplain(core, owner, "/instances/box-b", "inspect", { allowed: true });
        checkExplain(core, owner, "/instances/box-b", "exec", { allowed: false });
        assert.equal(hasBundle(), true);
        core.registry.removeInstance(UUID_B);
        for (const t of ["/instances/box-b", activeHandle] as const)
            checkExplain(core, owner, t, "inspect", { allowed: false });
        assert.equal(hasBundle(), false);
    }));

test("control-scoped extension capabilities mount under /extensions/<id>/capabilities/<cap> without clobbering /instances", () =>
    withCore(async (core) => {
        const owner = ownerRoot(),
            model = modelInContext("ctx-1", UUID_A, "box-a");
        const accessDef = {
            id: "access",
            kind: "control" as const,
            methods: [{ name: "status", visibility: "owner" as const }],
            scope: "control" as const,
        };
        const storageDef = {
            id: "storage",
            kind: "control" as const,
            methods: [{ name: "list", visibility: "caller" as const }],
            scope: "control" as const,
        };
        core.registry.registerDefinition(accessDef);
        core.registry.registerDefinition(storageDef);
        core.registry.upsertControlObject(
            "/extensions/access/capabilities/access",
            "access",
            "active",
        );
        core.registry.upsertControlObject(
            "/extensions/storage/capabilities/storage",
            "storage",
            "active",
        );

        const ownerPaths = new Set(core.dispatcher.visibleObjects(owner).map((e) => e.handle.path));
        assert.equal(ownerPaths.has("/extensions/access/capabilities/access"), true);
        assert.equal(ownerPaths.has("/extensions/storage/capabilities/storage"), true);
        assert.equal(
            core.registry.getControlObject("/instances")?.definitionId,
            "control.instances",
        );
        assert.equal(
            core.dispatcher
                .visibleObjects(model)
                .some(
                    (e) =>
                        e.handle.path === "/extensions/access/capabilities/access" ||
                        e.handle.path === "/extensions/storage/capabilities/storage",
                ),
            false,
        );

        core.dispatcher.registerHandler("storage", (_h, method) => ({ ok: true, method }));
        assert.deepEqual(
            await core.dispatcher.invoke(
                owner,
                "/extensions/storage/capabilities/storage",
                "list",
                {},
            ),
            { ok: true, method: "list" },
        );

        core.registry.removeControlObject("/extensions/storage/capabilities/storage");
        core.registry.unregisterDefinition("storage");
        assert.equal(
            core.registry.getControlObject("/extensions/storage/capabilities/storage"),
            undefined,
        );
        assert.equal(core.registry.getDefinition("storage"), undefined);
        assert.ok(core.registry.getControlObject("/extensions/access/capabilities/access"));
        assert.equal(
            core.registry.getControlObject("/instances")?.definitionId,
            "control.instances",
        );
    }));
