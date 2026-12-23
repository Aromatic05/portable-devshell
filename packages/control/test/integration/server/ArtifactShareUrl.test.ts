import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";

import {
    Endpoint,
    LocalChannel,
    createArtifactTransport,
    createConfigTransport,
    createObjectClient,
    createProcessTransport,
    createServerTransport,
    normalizeConfigDraft,
} from "@portable-devshell/shared";
import { Control } from "../../../src/Control.ts";
import { ControlFactory } from "../../../src/Factory.ts";
import { ControlConfigStore } from "../../../src/config/store/index.ts";
import { requireTcpPort } from "../../../../../test/TestHttpSupport.ts";
import {
    realWorkerTestOptions,
    resolveTestWorkerBinary,
    workerPathEnvironmentName,
} from "../../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

async function availablePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const port = requireTcpPort(server.address());
    await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
    );
    return port;
}

const worker = resolveTestWorkerBinary();

test(
    "artifact share URLs follow the running listener until Control restarts",
    {
        ...realWorkerTestOptions(worker),
        timeout: 30_000,
    },
    async (t) => {
        assert.ok(worker);
        const home = await createTestTempDirectory("artifact-share-url");
        const instance = "share-url-local";
        const content = "artifact share across listener restart";
        await writeFile(join(home, "result.txt"), content);
        const oldPort = await availablePort();
        const oldBase = `http://127.0.0.1:${oldPort}/old`;
        const store = new ControlConfigStore();
        await store.write(
            normalizeConfigDraft({
                instances: [{ name: instance, provider: "local", mcp: { enabled: false } }],
                mcp: { enabled: true, listenPort: oldPort, publicBaseUrl: oldBase },
                web: { enabled: true, listenPort: oldPort, publicBaseUrl: oldBase },
            }),
            home,
        );

        const environment = {
            HOME: home,
            USERPROFILE: home,
            PORTABLE_DEVSHELL_HOME: join(home, ".devshell"),
            XDG_RUNTIME_DIR: home,
            [workerPathEnvironmentName()]: worker,
        };
        const previous = Object.fromEntries(
            Object.keys(environment).map((key) => [key, process.env[key]]),
        );
        Object.assign(process.env, environment);
        const control = new Control({
            configStore: store,
            factory: new ControlFactory({ builtinExtensionSources: [] }),
            homeDirectory: home,
            xdgRuntimeDir: home,
        });
        const openEndpoint = () =>
            new Endpoint({
                connectChannel: (signal) => LocalChannel.connect(control.socketPath, { signal }),
            });
        let endpoint = openEndpoint();
        let running = false;
        const startWorker = async () => {
            const started = await createProcessTransport(endpoint, instance).start();
            running = true;
            await started.snapshot;
        };
        const stopWorker = async () => {
            await createProcessTransport(endpoint, instance).stop();
            running = false;
        };
        t.after(async () => {
            try {
                if (running) await stopWorker();
            } finally {
                endpoint.close();
                try {
                    await control.stop();
                } finally {
                    for (const key of Object.keys(environment)) {
                        if (previous[key] === undefined) delete process.env[key];
                        else process.env[key] = previous[key];
                    }
                    await rm(home, { force: true, recursive: true });
                }
            }
        });

        await control.start();
        await createServerTransport(endpoint, { clientKind: "cli" }).hello();
        await startWorker();
        const artifacts = createArtifactTransport(endpoint);
        const source = { path: "./result.txt", workspace: home };
        const share = await artifacts.createShare(instance, source);
        const token = new URL(share.url).pathname.split("/").at(-1);
        assert.ok(token);
        assert.equal(share.url, `${oldBase}/artifacts/share/${token}`);

        const newPort = await availablePort();
        const newBase = `http://127.0.0.1:${newPort}/new`;
        const updated = await createConfigTransport(endpoint).update({
            mcp: { listenPort: newPort, publicBaseUrl: newBase },
            web: { listenPort: newPort, publicBaseUrl: newBase },
        });
        assert.equal(updated.restartControlRequired, true);
        assert.equal((await store.readOrCreate(home)).mcp.publicBaseUrl, newBase);

        const before = (await artifacts.snapshot()).shares.find(
            (entry) => entry.shareId === share.shareId,
        );
        assert.equal(before?.url, "[redacted]");
        const beforeShare = (await createObjectClient(endpoint).invoke(
            "/extensions/artifact",
            "shareUrl",
            { shareId: share.shareId },
        )) as { shareId: string; url: string };
        assert.equal(beforeShare.url, share.url);
        const downloadedBefore = await fetch(beforeShare.url, {
            signal: AbortSignal.timeout(5_000),
        });
        assert.equal(downloadedBefore.status, 200);
        assert.equal(await downloadedBefore.text(), content);
        const createdBeforeRestart = await artifacts.createShare(instance, source);
        assert.ok(createdBeforeRestart.url.startsWith(`${oldBase}/artifacts/share/`));
        assert.equal(
            (
                await fetch(createdBeforeRestart.url, {
                    method: "HEAD",
                    signal: AbortSignal.timeout(5_000),
                })
            ).status,
            200,
        );

        await stopWorker();
        endpoint.close();
        await control.restart();
        endpoint = openEndpoint();
        await createServerTransport(endpoint, { clientKind: "cli" }).hello();
        await startWorker();

        const restarted = createArtifactTransport(endpoint);
        const after = (await restarted.snapshot()).shares.find(
            (entry) => entry.shareId === share.shareId,
        );
        assert.equal(after?.url, "[redacted]");
        assert.equal(after?.downloadCount, 1);
        const afterShare = (await createObjectClient(endpoint).invoke(
            "/extensions/artifact",
            "shareUrl",
            { shareId: share.shareId },
        )) as { shareId: string; url: string };
        assert.equal(afterShare.url, `${newBase}/artifacts/share/${token}`);
        const downloadedAfter = await fetch(afterShare.url, { signal: AbortSignal.timeout(5_000) });
        assert.equal(downloadedAfter.status, 200);
        assert.equal(await downloadedAfter.text(), content);
        await assert.rejects(fetch(share.url, { signal: AbortSignal.timeout(5_000) }));
        const createdAfterRestart = await restarted.createShare(instance, source);
        assert.ok(createdAfterRestart.url.startsWith(`${newBase}/artifacts/share/`));
        assert.equal(
            (
                await fetch(createdAfterRestart.url, {
                    method: "HEAD",
                    signal: AbortSignal.timeout(5_000),
                })
            ).status,
            200,
        );
    },
);
