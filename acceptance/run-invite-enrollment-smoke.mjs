import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
    createAcceptanceFixture,
    runCli,
    workerEnvironmentName,
} from "./AcceptanceSupport.mjs";
import { withTestspaceControlConnection } from "../scripts/testspace/TestspaceReverse.mjs";

const fixture = await createAcceptanceFixture();
const workerExec = promisify(execFile);
const devices = await Promise.all(
    ["first", "second", "cancelled", "legacy", "managed"].map(async (label) => {
        const home = join(fixture.root, `invite-${label}-home`);
        const runtime = join(fixture.root, `invite-${label}-runtime`);
        const devshellHome = join(home, ".devshell");
        await Promise.all([
            mkdir(home, { recursive: true }),
            mkdir(runtime, { recursive: true }),
        ]);
        const env = {
            ...fixture.env,
            HOME: home,
            USERPROFILE: home,
            LOCALAPPDATA: runtime,
            PORTABLE_DEVSHELL_HOME: devshellHome,
            XDG_RUNTIME_DIR: runtime,
            [workerEnvironmentName()]: fixture.worker,
        };
        delete env.DEVSHELL_WORKER_INTERNAL_INSTANCE;
        delete env.DEVSHELL_WORKER_INTERNAL_SECURITY_MODE;
        delete env.DEVSHELL_WORKER_INTERNAL_WORKSPACE;
        return { name: `invite-${label}-${process.pid}`, env, devshellHome };
    }),
);
const [first, second, cancelled, legacy, managed] = devices;
const discarded = { enroll: 0, "enroll-commit": 0 };
let dropEnroll = true;
let dropCommit = false;
// Fault injection is restricted to the two enrollment HTTP responses. The
// Worker connects directly to the genuine Control URL returned by enrollment.
const proxy = createServer(async (request, response) => {
    try {
        const phase = request.url?.split("/").at(-1);
        if (
            request.method !== "POST" ||
            !["enroll", "enroll-commit", "enroll-abort"].includes(phase)
        ) {
            response.writeHead(404).end();
            return;
        }
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const upstream = await fetch(
            new URL(request.url, `http://127.0.0.1:${fixture.port}`),
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: Buffer.concat(chunks),
            },
        );
        const body = Buffer.from(await upstream.arrayBuffer());
        if (
            upstream.ok &&
            ((phase === "enroll" && dropEnroll) ||
                (phase === "enroll-commit" && dropCommit))
        ) {
            discarded[phase]++;
            response.destroy();
            return;
        }
        response
            .writeHead(upstream.status, {
                "content-type": "application/json",
                "content-length": body.length,
            })
            .end(body);
    } catch {
        response.destroy();
    }
});
await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
});
const address = proxy.address();
assert.ok(address && typeof address !== "string");
const controller = `http://127.0.0.1:${address.port}`;
const withControl = async (operation) =>
    withTestspaceControlConnection(fixture.runtime, operation);
const invites = async () =>
    withControl((shared, endpoint) =>
        shared.createConnectionTransport(endpoint).listInvites(),
    );
const currentInvite = async (id) =>
    (await invites()).invites.find((invite) => invite.inviteId === id);
const snapshot = async (device) =>
    withControl(
        async (shared, endpoint) =>
            (
                await shared
                    .createProcessTransport(endpoint, device.name)
                    .snapshot()
            ).snapshot,
    );
const config = (device) =>
    readFile(join(device.devshellHome, device.name, "config.toml"), "utf8");
const worker = async (device, args) =>
    workerExec(fixture.worker, args, {
        env: device.env,
        cwd: fixture.workspace,
        timeout: 90_000,
        windowsHide: true,
    });
const enroll = (device, inviteCode) =>
    worker(device, [
        "enroll",
        "--controller",
        controller,
        "--invite",
        inviteCode,
        "--instance",
        device.name,
        "--no-service",
    ]);
const ready = async (device) => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
        try {
            const state = await snapshot(device);
            if (state.ready === true) return;
        } catch {
            /* Control may be reconnecting */
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for Ready: ${device.name}`);
};

try {
    runCli(["start"], fixture.env);
    const created = await withControl((shared, endpoint) =>
        shared.createConnectionTransport(endpoint).createInvite({ maxUses: 2 }),
    );
    const id = created.invite.inviteId;
    await assert.rejects(() => enroll(first, created.inviteCode));
    assert.ok(
        discarded.enroll > 0,
        "the actual enrollment response was discarded",
    );
    assert.equal((await currentInvite(id)).usedCount, 0);
    // Restart the real Control after allocation, before the Worker received
    // its credentials. The durable allocation must remain attributable.
    runCli(["stop"], fixture.env);
    runCli(["start"], fixture.env);
    dropEnroll = false;
    dropCommit = true;
    await assert.rejects(() => enroll(first, created.inviteCode));
    assert.ok(
        discarded["enroll-commit"] > 0,
        "the real commit response was discarded",
    );
    await ready(first);
    assert.equal((await currentInvite(id)).usedCount, 1);
    const originalConfig = await config(first);
    const originalStatus = JSON.parse(
        (await worker(first, ["status", "--instance", first.name])).stdout,
    );
    dropCommit = false;
    const replay = JSON.parse((await enroll(first, created.inviteCode)).stdout);
    assert.equal(replay.instance, first.name);
    assert.equal(replay.enrolled, true);
    assert.equal(replay.transportConnected, true);
    assert.equal(replay.controlReady, true);
    assert.equal(replay.daemonRunning, true);
    assert.equal(replay.started, false);
    const replayStatus = JSON.parse(
        (await worker(first, ["status", "--instance", first.name])).stdout,
    );
    assert.ok(Number.isInteger(originalStatus.pid) && originalStatus.pid > 0);
    assert.equal(replayStatus.pid, originalStatus.pid);
    assert.ok(
        (await config(first)) === originalConfig,
        "replay must preserve the original local configuration",
    );
    assert.equal((await currentInvite(id)).usedCount, 1);
    console.log(
        "PASS original Invite identity survived lost first and commit responses, Control restart, and Worker replay without replacing the daemon",
    );

    const peer = JSON.parse((await enroll(second, created.inviteCode)).stdout);
    assert.equal(peer.instance, second.name);
    assert.equal(peer.enrolled, true);
    await ready(second);
    const completed = await currentInvite(id);
    assert.equal(completed.usedCount, 2);
    assert.deepEqual(
        new Set(completed.enrolledInstances),
        new Set([first.name, second.name]),
    );
    const tokenLine = (contents) =>
        contents.match(/^deviceToken\s*=.*$/mu)?.[0];
    assert.ok(tokenLine(originalConfig));
    assert.ok(tokenLine(await config(second)));
    assert.ok(
        tokenLine(await config(second)) !== tokenLine(originalConfig),
        "separate devices must have distinct credentials",
    );
    console.log(
        "PASS second independently configured real Worker consumed exactly one additional Invite use",
    );

    const rejoin = await withControl((shared, endpoint) =>
        shared.createConnectionTransport(endpoint).createInvite({ maxUses: 2 }),
    );
    await enroll(cancelled, rejoin.inviteCode);
    await ready(cancelled);
    const retiredToken = tokenLine(await config(cancelled));
    await worker(cancelled, ["stop", "--instance", cancelled.name]);
    await withControl((shared, endpoint) =>
        shared.createInstanceTransport(endpoint).deleteInstance(cancelled.name),
    );
    await assert.rejects(
        () => enroll(cancelled, rejoin.inviteCode),
        (error) => /Retire it explicitly/u.test(error.stderr),
    );
    await worker(cancelled, ["retire", "--instance", cancelled.name]);
    await enroll(cancelled, rejoin.inviteCode);
    await ready(cancelled);
    assert.notEqual(tokenLine(await config(cancelled)), retiredToken);
    assert.equal((await currentInvite(rejoin.invite.inviteId)).usedCount, 2);
    await worker(cancelled, ["stop", "--instance", cancelled.name]);
    await worker(cancelled, ["retire", "--instance", cancelled.name]);
    await withControl((shared, endpoint) =>
        shared.createInstanceTransport(endpoint).deleteInstance(cancelled.name),
    );
    console.log(
        "PASS deliberate retirement permits a fresh enrollment with the same usable Invite, without replacing a remaining local identity",
    );

    const revoked = await withControl((shared, endpoint) =>
        shared.createConnectionTransport(endpoint).createInvite({ maxUses: 1 }),
    );
    dropEnroll = true;
    await assert.rejects(() => enroll(cancelled, revoked.inviteCode));
    await withControl((shared, endpoint) =>
        shared
            .createConnectionTransport(endpoint)
            .revokeInvite(revoked.invite.inviteId),
    );
    dropEnroll = false;
    await assert.rejects(
        () => enroll(cancelled, revoked.inviteCode),
        (error) => /cancelled or expired/u.test(error.stderr),
    );
    assert.equal((await currentInvite(revoked.invite.inviteId)).usedCount, 0);
    const registered = await withControl((shared, endpoint) =>
        shared.createInstanceTransport(endpoint).listInstances(),
    );
    assert.ok(
        !registered.some((instance) => instance.name === cancelled.name),
        "cancelled enrollment must leave no registered Instance",
    );
    console.log(
        "PASS cancelled enrollment did not consume its Invite or leave a usable Control Instance",
    );

    const code = await withControl(async (shared, endpoint) => {
        await shared.createInstanceTransport(endpoint).createInstance({
            name: legacy.name,
            provider: "reverse",
            enabled: true,
        });
        return await shared
            .createConnectionTransport(endpoint)
            .createCode(legacy.name);
    });
    const existing = JSON.parse(
        (
            await worker(legacy, [
                "enroll",
                "--controller",
                code.controllerUrl,
                "--device-code",
                code.deviceCode,
                "--instance",
                legacy.name,
                "--no-service",
            ])
        ).stdout,
    );
    assert.equal(existing.enrolled, true);
    await ready(legacy);
    console.log(
        "PASS original designated-Instance Device Code enrollment remains usable",
    );

    const managedCode = await withControl(async (shared, endpoint) => {
        await shared.createInstanceTransport(endpoint).createInstance({
            name: managed.name,
            provider: "reverse",
            enabled: true,
        });
        return await shared
            .createConnectionTransport(endpoint)
            .createCode(managed.name);
    });
    const enrolledOnly = JSON.parse(
        (
            await worker(managed, [
                "enroll",
                "--controller",
                managedCode.controllerUrl,
                "--device-code",
                managedCode.deviceCode,
                "--instance",
                managed.name,
                "--enroll-only",
            ])
        ).stdout,
    );
    assert.equal(enrolledOnly.enrolled, true);
    assert.equal(enrolledOnly.started, false);
    assert.equal(enrolledOnly.service, undefined);
    const beforeStart = JSON.parse(
        (await worker(managed, ["status", "--instance", managed.name])).stdout,
    );
    assert.equal(beforeStart.enrolled, true);
    assert.equal(beforeStart.running, false);
    await worker(managed, ["start", "--instance", managed.name]);
    await ready(managed);
    console.log("PASS externally managed enrollment persists credentials without starting a daemon");
} finally {
    for (const device of devices) {
        await worker(device, ["stop", "--instance", device.name]).catch(
            () => undefined,
        );
        await worker(device, ["retire", "--instance", device.name]).catch(
            () => undefined,
        );
    }
    await new Promise((resolve) => proxy.close(resolve));
    await fixture.cleanup();
}
