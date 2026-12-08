import assert from "node:assert/strict";
import test from "node:test";

import type { ControlConfig } from "@portable-devshell/shared";

import { createCoreConfigRegistry } from "../../src/config/domain/Registry.js";
import { ControlServerConfig } from "../../src/server/Config.js";

function baseConfig(): ControlConfig {
    return {
        control: { defaultInstance: "local" },
        instances: [
            {
                enabled: true,
                name: "local",
                transport: { kind: "local" },
            },
        ],
        mcp: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17890,
            publicBaseUrl: "http://127.0.0.1:17890",
        },
        network: {
            advertisePorts: ["10.0.0.1:17890"],
            direct: true,
            excludeInterfaces: [],
            includeInterfaces: [],
            listenHost: "0.0.0.0",
            listenPort: 17890,
            mode: "unified",
            stunServers: [],
        },
        web: {
            enabled: false,
            listenHost: "127.0.0.1",
            listenPort: 17891,
            publicBaseUrl: "http://127.0.0.1:17891",
        },
    } as unknown as ControlConfig;
}

test("network config registry exports candidate fields as read-write and binding fields as read", () => {
    const registry = createCoreConfigRegistry();
    const network = registry.get("network");
    assert.ok(network !== undefined);
    assert.equal(network.exports?.advertisePorts, "read-write");
    assert.equal(network.exports?.excludeInterfaces, "read-write");
    assert.equal(network.exports?.includeInterfaces, "read-write");
    assert.equal(network.exports?.mode, "read");
    assert.equal(network.exports?.listenHost, "read");
    assert.equal(network.exports?.listenPort, "read");
});

test("ControlServerConfig hot-applies candidate-only network changes without restart", async () => {
    const applied: string[][] = [];
    const serverConfig = new ControlServerConfig({
        applyNetworkCandidates: (config) => {
            applied.push([...(config.network?.advertisePorts ?? [])]);
        },
        mcp: {} as never,
        replaceHttpRoutes: async () => undefined,
        transport: {} as never,
        web: {} as never,
    });

    const previous = baseConfig();
    const nextCandidates: ControlConfig = {
        ...previous,
        network: {
            ...previous.network!,
            advertisePorts: ["10.0.0.1:17890", "10.50.250.105:17890"],
            excludeInterfaces: ["utun0"],
        },
    };
    const hotApplied = await serverConfig.apply(previous, nextCandidates, {
        instanceAuth: false,
        mcp: false,
        network: true,
        web: false,
    });
    assert.equal(hotApplied, true);
    assert.deepEqual(applied, [["10.0.0.1:17890", "10.50.250.105:17890"]]);

    const nextPort: ControlConfig = {
        ...previous,
        network: {
            ...previous.network!,
            listenPort: 19000,
        },
    };
    const portHotApplied = await serverConfig.apply(previous, nextPort, {
        instanceAuth: false,
        mcp: false,
        network: true,
        web: false,
    });
    assert.equal(portHotApplied, false);
    assert.equal(applied.length, 1);
});
