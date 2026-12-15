import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
    createAcceptanceFixture,
    runCli,
    workerEnvironmentName,
} from "./AcceptanceSupport.mjs";
import { withTestspaceControlConnection } from "../scripts/testspace/TestspaceReverse.mjs";

const fixture = await createAcceptanceFixture();
const exec = promisify(execFile);
let blockAck = false;
let blockOldAck = false;
let rejectTarget = false;

async function entrance({
    pem,
    reject = () => false,
    rejectAck = () => false,
    redirectAck = () => undefined,
} = {}) {
    const sockets = new Set();
    const requests = { acceptedFrames: 0, acks: 0, commits: 0, redirects: 0 };
    const handleRequest = (req, res) => {
        if (req.url?.endsWith("/migration-ack")) {
            requests.acks += 1;
            const location = redirectAck();
            if (location !== undefined) {
                requests.redirects += 1;
                req.resume();
                res.writeHead(307, { location }).end();
                return;
            }
            if (blockAck || rejectAck()) {
                req.resume();
                res.writeHead(503).end();
                return;
            }
        }
        if (req.url?.endsWith("/migration-commit")) requests.commits += 1;
        const upstream = httpRequest(
            {
                host: "127.0.0.1",
                port: fixture.port,
                method: req.method,
                path: req.url,
                headers: req.headers,
            },
            (response) => {
                if (req.url?.endsWith("/frames") && response.statusCode === 200)
                    requests.acceptedFrames += 1;
                res.writeHead(response.statusCode, response.headers);
                response.pipe(res);
            },
        );
        upstream.on("error", () => {
            if (!res.headersSent) res.writeHead(503);
            res.end();
        });
        req.pipe(upstream);
    };
    const server = pem === undefined
        ? createServer(handleRequest)
        : createHttpsServer({ key: pem, cert: pem }, handleRequest);
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
    });
    server.on("upgrade", (req, socket, head) => {
        if (reject()) {
            socket.end(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
            );
            return;
        }
        const upstream = connect(
            { host: "127.0.0.1", port: fixture.port },
            () => {
                let header = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
                for (let index = 0; index < req.rawHeaders.length; index += 2)
                    header += `${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}\r\n`;
                upstream.write(header + "\r\n");
                if (head.length) upstream.write(head);
                socket.pipe(upstream).pipe(socket);
            },
        );
        upstream.on("error", () => socket.destroy());
        socket.on("error", () => upstream.destroy());
        socket.on("close", () => upstream.destroy());
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    return {
        url: `${pem === undefined ? "http" : "https"}://127.0.0.1:${server.address().port}`,
        requests,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}
async function tlsFixture(name) {
    // Deliberately self-signed test-only keys; Worker trust must come from SPKI.
    const pem = await readFile(new URL(`./fixtures/reverse-migration-${name}.pem`, import.meta.url));
    const key = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
    const spkiSha256 = createHash("sha256").update(key).digest("base64url");
    return { pem, spkiSha256 };
}
const targetTls = await tlsFixture("target");
const nextTls = await tlsFixture("next");
const old = await entrance({ rejectAck: () => blockOldAck });
const redirected = await entrance({ pem: targetTls.pem });
let redirectTargetAck = false;
const target = await entrance({
    pem: targetTls.pem,
    reject: () => rejectTarget,
    redirectAck: () => redirectTargetAck ? `${redirected.url}/reverse/v1/migration-ack` : undefined,
});
const next = await entrance({ pem: nextTls.pem, rejectAck: () => true });
const targetMigration = { controllerUrl: target.url, spkiSha256: targetTls.spkiSha256 };
const configPath = join(fixture.home, ".devshell", "control", "config.toml");
await writeFile(
    configPath,
    (await readFile(configPath, "utf8")).replace(
        `publicBaseUrl = "http://127.0.0.1:${fixture.port}"`,
        `publicBaseUrl = "${old.url}"`,
    ),
);
const devices = await Promise.all(
    ["online", "offline"].map(async (label) => {
        const home = join(fixture.root, `migration-${label}-home`);
        const runtime = join(fixture.root, `migration-${label}-runtime`);
        await Promise.all([
            mkdir(home, { recursive: true }),
            mkdir(runtime, { recursive: true }),
        ]);
        const devshellHome = join(home, ".devshell");
        const env = {
            ...fixture.env,
            HOME: home,
            USERPROFILE: home,
            LOCALAPPDATA: runtime,
            XDG_RUNTIME_DIR: runtime,
            PORTABLE_DEVSHELL_HOME: devshellHome,
            [workerEnvironmentName()]: fixture.worker,
        };
        delete env.DEVSHELL_WORKER_INTERNAL_INSTANCE;
        delete env.DEVSHELL_WORKER_INTERNAL_SECURITY_MODE;
        delete env.DEVSHELL_WORKER_INTERNAL_WORKSPACE;
        return { name: `migration-${label}-${process.pid}`, env, devshellHome };
    }),
);
const [online, offline] = devices;
const withControl = (operation) =>
    withTestspaceControlConnection(fixture.runtime, operation);
const migration = (operation) =>
    withControl((shared, endpoint) =>
        operation(shared.createConnectionTransport(endpoint)),
    );
const current = async () =>
    (await migration((client) => client.getMigrationStatus())).migration;
const cancel = async (directive) => {
    const result = await migration((client) => client.cancelMigration(directive.migrationId));
    assert.equal(result.cancelled, true);
};
const worker = (device, args) =>
    exec(fixture.worker, [...args, "--instance", device.name], {
        env: device.env,
        cwd: fixture.workspace,
        timeout: 90_000,
        windowsHide: true,
    });
const config = (device) =>
    readFile(join(device.devshellHome, device.name, "config.toml"), "utf8");
const field = (contents, key) =>
    contents.split("\n").find((line) => line.startsWith(key + " = "));
const identity = async (device) => field(await config(device), "deviceToken");
const controller = async (device) =>
    field(await config(device), "controllerUrl");
const snapshot = async (device) =>
    withControl(
        async (shared, endpoint) =>
            (
                await shared
                    .createProcessTransport(endpoint, device.name)
                    .snapshot()
            ).snapshot,
    );
const ready = async (device) => (await snapshot(device)).ready;
async function until(label, predicate, timeout = 45_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) return;
        } catch {
            /* reconnecting */
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("Timed out: " + label);
}

try {
    runCli(["start"], fixture.env);
    const invite = await migration((client) =>
        client.createInvite({ maxUses: 2 }),
    );
    for (const device of devices) {
        await worker(device, [
            "enroll",
            "--controller",
            old.url,
            "--invite",
            invite.inviteCode,
            "--no-service",
        ]);
        await until("initial Ready " + device.name, () => ready(device));
        assert.equal(await controller(device), `controllerUrl = "${old.url}"`);
    }
    const tokens = await Promise.all(devices.map(identity));
    assert.ok(tokens.every(Boolean));
    const firstPid = JSON.parse((await worker(online, ["status"])).stdout).pid;
    await worker(offline, ["stop"]);
    await until(
        "offline device observed",
        async () =>
            (await snapshot(offline)).reverse?.availability === "offline",
    );
    const offlineHistory = (await snapshot(offline)).reverse;
    assert.equal(offlineHistory.enrollmentState, "enrolled");
    assert.ok(offlineHistory.lastSeenAt);
    assert.ok(offlineHistory.lastErrorCode);
    const failure = await migration((client) =>
        client.startMigration({ controllerUrl: target.url }),
    );
    assert.deepEqual(
        failure.targetInstances,
        devices.map((device) => device.name).sort(),
    );
    await until("unpinned self-signed entrance rejected", async () =>
        Boolean((await current()).failedInstances[online.name]),
    );
    assert.equal(await controller(online), `controllerUrl = "${old.url}"`);
    assert.deepEqual((await current()).completedInstances, []);
    assert.equal(await ready(online), true);
    await assert.rejects(
        migration((client) => client.startMigration(targetMigration)),
        { code: "control.reverseMigrationConflict" },
    );
    await cancel(failure);
    const wrongPin = await migration((client) => client.startMigration({
        ...targetMigration,
        spkiSha256: nextTls.spkiSha256,
    }));
    await assert.rejects(
        migration((client) => client.cancelMigration(failure.migrationId)),
        { code: "control.reverseMigrationConflict" },
    );
    assert.equal((await current()).migrationId, wrongPin.migrationId);
    console.log("PASS competing start and stale cancellation leave the active migration intact");
    await until("wrong pin rejected", async () =>
        Boolean((await current()).failedInstances[online.name]),
    );
    assert.equal(await controller(online), `controllerUrl = "${old.url}"`);
    assert.deepEqual((await current()).completedInstances, []);
    await cancel(wrongPin);
    console.log("PASS ordinary PKI and a mismatched pin both reject the self-signed candidate");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
        // Deny only the fixture's atomic configuration replacement; the
        // existing config and child runtime directories remain readable.
        const root = join(online.devshellHome, online.name);
        await chmod(root, 0o500);
        try {
            const failedSave = await migration((client) =>
                client.startMigration(targetMigration),
            );
            await until("local configuration replacement failed", async () =>
                Boolean((await current()).failedInstances[online.name]),
            );
            assert.deepEqual((await current()).completedInstances, []);
            assert.equal(
                await controller(online),
                `controllerUrl = "${old.url}"`,
            );
            await cancel(failedSave);
            console.log(
                "PASS actual configuration replacement failure does not complete the migration or replace the original address",
            );
        } finally {
            await chmod(root, 0o700);
        }
        await until("old entrance recovered after failed persistence", () =>
            ready(online),
        );
    }
    blockAck = true;
    const started = await migration((client) =>
        client.startMigration(targetMigration),
    );
    await until(
        "new address persisted with receipt",
        async () =>
            (await controller(online)) === `controllerUrl = "${target.url}"` &&
            (await config(online)).includes("pendingMigrationReceipts"),
    );
    assert.deepEqual((await current()).completedInstances, []);
    assert.equal(
        JSON.parse((await worker(online, ["status"])).stdout).pid,
        firstPid,
    );
    assert.equal((await identity(online)) === tokens[0], true);
    assert.equal(await controller(offline), `controllerUrl = "${old.url}"`);
    console.log(
        "PASS verified candidate persists the new entrance without prematurely reporting completion",
    );

    // Restart both sides while success ACK is unavailable. The new URL and
    // original receipt must survive, and the offline device remains pending.
    await worker(online, ["stop"]);
    runCli(["stop"], fixture.env);
    runCli(["start"], fixture.env);
    assert.equal((await current()).migrationId, started.migrationId);
    assert.deepEqual(
        (await current()).targetInstances,
        started.targetInstances,
    );
    assert.deepEqual((await current()).completedInstances, []);
    const restoredOffline = await snapshot(offline);
    assert.equal(restoredOffline.ready, false);
    assert.equal(restoredOffline.reverse.availability, "offline");
    assert.equal(restoredOffline.reverse.enrollmentState, "enrolled");
    assert.equal(restoredOffline.reverse.lastSeenAt, offlineHistory.lastSeenAt);
    assert.equal(
        restoredOffline.reverse.lastErrorCode,
        offlineHistory.lastErrorCode,
    );
    assert.equal(
        restoredOffline.reverse.lastErrorMessage,
        offlineHistory.lastErrorMessage,
    );
    console.log(
        "PASS Control restart restores registered offline identity, last seen and failure reason without restoring live readiness",
    );
    await worker(online, ["start"]);
    await until("pinned WSS Ready after Worker restart", async () => {
        const status = await snapshot(online);
        return status.ready && status.reverse.transport === "wss";
    });
    assert.equal(await controller(online), `controllerUrl = "${target.url}"`);
    assert.equal(field(await config(online), "spkiSha256"), `spkiSha256 = "${targetTls.spkiSha256}"`);
    assert.equal(
        (await config(online)).includes("pendingMigrationReceipts"),
        true,
    );
    // The administrator may retire the old entrance once the new one is
    // available. Only the new entrance can accept success receipts now.
    blockOldAck = true;
    redirectTargetAck = true;
    blockAck = false;
    // Both HTTPS origins use the same key. If the pinned HTTP client follows
    // this 307, certificate verification alone will not stop the request.
    await until("pinned ACK retried after redirect", () => target.requests.redirects >= 2);
    assert.equal(redirected.requests.acks, 0);
    assert.deepEqual((await current()).completedInstances, []);
    redirectTargetAck = false;
    await until("persisted receipt delivered", async () =>
        (await current()).completedInstances.includes(online.name),
    );
    await until(
        "persisted receipt retired",
        async () =>
            !(await config(online)).includes("pendingMigrationReceipts"),
    );
    console.log(
        "PASS pinned WSS reconnects after restart; durable ACK stays at the new entrance even when redirected to a host with the same key",
    );

    await worker(offline, ["start"]);
    await until(
        "offline device migration",
        async () =>
            (await current()).completedInstances.includes(offline.name) &&
            (await controller(offline)) === `controllerUrl = "${target.url}"`,
    );
    assert.deepEqual(
        (await current()).completedInstances,
        started.targetInstances,
    );
    assert.deepEqual((await current()).failedInstances, {});
    assert.ok(
        (await identity(online)) === tokens[0] &&
            (await identity(offline)) === tokens[1],
        "migration preserves both credentials",
    );
    await cancel(started);
    assert.equal(await current(), null);
    assert.equal(await controller(online), `controllerUrl = "${target.url}"`);
    assert.equal(await controller(offline), `controllerUrl = "${target.url}"`);
    console.log(
        "PASS offline registered Worker resumes and completes the same durable migration; cancellation does not undo confirmed addresses",
    );

    // A fresh Worker must use the persisted pin for both the SSE stream and
    // the upstream HTTP frames that answer Control's activation requests.
    await worker(online, ["stop"]);
    await until("Worker offline before SSE restart", async () => !(await ready(online)));
    rejectTarget = true;
    await worker(online, ["start"]);
    await until("pinned SSE Ready with accepted upstream frames", async () => {
        const status = await snapshot(online);
        return status.ready && status.reverse.transport === "sse" && target.requests.acceptedFrames > 0;
    });
    console.log("PASS pinned SSE receives events and uploads frames after a Worker restart");

    // Migrate again, this time between two self-signed entrances with different
    // keys. The new entrance rejects ACKs, so completion requires the old pin.
    blockAck = true;
    const oldCommits = target.requests.commits;
    const oldAcks = target.requests.acks;
    await migration((client) => client.startMigration({
        controllerUrl: next.url,
        spkiSha256: nextTls.spkiSha256,
    }));
    await until("second pinned migration persisted", async () =>
        (await controller(online)) === `controllerUrl = "${next.url}"`,
    );
    const persisted = await config(online);
    assert.equal(field(persisted, "spkiSha256"), `spkiSha256 = "${nextTls.spkiSha256}"`);
    const receipt = persisted.split("[[reverse.pendingMigrationReceipts]]")[1];
    assert.ok(receipt?.includes(`controllerUrl = "${target.url}"`));
    assert.ok(receipt.includes(`spkiSha256 = "${targetTls.spkiSha256}"`));
    assert.ok(target.requests.commits > oldCommits);
    await worker(online, ["stop"]);
    await worker(online, ["start"]);
    blockAck = false;
    await until("old pinned entrance accepted the receipt after restart", async () =>
        (await current()).completedInstances.includes(online.name),
    );
    assert.ok(target.requests.acks > oldAcks);
    await until("old pinned receipt retired", async () =>
        !(await config(online)).includes("pendingMigrationReceipts"),
    );
    console.log("PASS second migration commits and delivers its persisted receipt with the previous entrance's pin");
} finally {
    for (const device of devices) {
        await worker(device, ["stop"]).catch(() => undefined);
        await worker(device, ["retire"]).catch(() => undefined);
    }
    await Promise.all([old, target, redirected, next].map((entry) => entry.close()));
    await fixture.cleanup();
}
