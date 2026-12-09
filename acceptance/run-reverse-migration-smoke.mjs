import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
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
let rejectTarget = true;

async function entrance(reject = () => false, rejectAck = () => false) {
    const sockets = new Set();
    const server = createServer((req, res) => {
        if ((blockAck || rejectAck()) && req.url?.endsWith("/migration-ack")) {
            req.resume();
            res.writeHead(503).end();
            return;
        }
        const upstream = httpRequest(
            {
                host: "127.0.0.1",
                port: fixture.port,
                method: req.method,
                path: req.url,
                headers: req.headers,
            },
            (response) => {
                res.writeHead(response.statusCode, response.headers);
                response.pipe(res);
            },
        );
        upstream.on("error", () => {
            if (!res.headersSent) res.writeHead(503);
            res.end();
        });
        req.pipe(upstream);
    });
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
        url: `http://127.0.0.1:${server.address().port}`,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}
const old = await entrance(
    () => false,
    () => blockOldAck,
);
const target = await entrance(() => rejectTarget);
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
    await until("unreachable new entrance reported", async () =>
        Boolean((await current()).failedInstances[online.name]),
    );
    assert.equal(await controller(online), `controllerUrl = "${old.url}"`);
    assert.deepEqual((await current()).completedInstances, []);
    assert.equal(await ready(online), true);
    await migration((client) => client.cancelMigration());
    rejectTarget = false;
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
        // Deny only the fixture's atomic configuration replacement; the
        // existing config and child runtime directories remain readable.
        const root = join(online.devshellHome, online.name);
        await chmod(root, 0o500);
        try {
            await migration((client) =>
                client.startMigration({ controllerUrl: target.url }),
            );
            await until("local configuration replacement failed", async () =>
                Boolean((await current()).failedInstances[online.name]),
            );
            assert.deepEqual((await current()).completedInstances, []);
            assert.equal(
                await controller(online),
                `controllerUrl = "${old.url}"`,
            );
            await migration((client) => client.cancelMigration());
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
        client.startMigration({ controllerUrl: target.url }),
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
        "PASS unreachable target retains old URL; successful candidate persists new URL without prematurely reporting completion",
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
    await until("Ready after Worker restart", () => ready(online));
    assert.equal(await controller(online), `controllerUrl = "${target.url}"`);
    assert.equal(
        (await config(online)).includes("pendingMigrationReceipts"),
        true,
    );
    // The administrator may retire the old entrance once the new one is
    // available. Only the new entrance can accept success receipts now.
    blockOldAck = true;
    blockAck = false;
    await until("persisted receipt delivered", async () =>
        (await current()).completedInstances.includes(online.name),
    );
    await until(
        "persisted receipt retired",
        async () =>
            !(await config(online)).includes("pendingMigrationReceipts"),
    );
    console.log(
        "PASS Control and Worker restart preserve migration and deliver/retire the durable receipt through the new entrance while old ACKs remain unavailable",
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
    await migration((client) => client.cancelMigration());
    assert.equal(await current(), null);
    assert.equal(await controller(online), `controllerUrl = "${target.url}"`);
    assert.equal(await controller(offline), `controllerUrl = "${target.url}"`);
    console.log(
        "PASS offline registered Worker resumes and completes the same durable migration; cancellation does not undo confirmed addresses",
    );
} finally {
    for (const device of devices) {
        await worker(device, ["stop"]).catch(() => undefined);
        await worker(device, ["retire"]).catch(() => undefined);
    }
    await old.close();
    await target.close();
    await fixture.cleanup();
}
