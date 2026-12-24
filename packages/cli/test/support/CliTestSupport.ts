import { CONTROL_PROTOCOL_VERSION, type JsonValue } from "@portable-devshell/shared";

export interface OutputBuffer {
    flush: () => string;
    peek: () => string;
    write: (chunk: string) => void;
}

export function createBuffer(): OutputBuffer {
    const chunks: string[] = [];
    return {
        flush() {
            const value = chunks.join("");
            chunks.length = 0;
            return value;
        },
        peek() {
            return chunks.join("");
        },
        write(chunk: string) {
            chunks.push(chunk);
        },
    };
}

export function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readySnapshot(name = "demo-local", lastSeq = 1) {
    return {
        connectionState: "connected" as const,
        daemonState: "running" as const,
        lastSeq,
        name,
        ready: true,
        status: "ready" as const,
    };
}

export function stoppedSnapshot(name = "demo-local", lastSeq = 1) {
    return {
        connectionState: "disconnected" as const,
        daemonState: "stopped" as const,
        lastSeq,
        name,
        ready: false,
        status: "stopped" as const,
    };
}

export function testClients(client: Record<string, unknown>) {
    const invoke = (name: string, args: unknown[]) => {
        const method = client[name];
        if (typeof method !== "function") {
            throw new Error(`Test client method ${name} is not available.`);
        }
        return Reflect.apply(method, client, args) as unknown;
    };
    const bind =
        (name: string) =>
        (...args: unknown[]) =>
            invoke(name, args);
    const bindInst =
        (instance: string, name: string) =>
        (...args: unknown[]) =>
            invoke(name, [instance, ...args]);
    return {
        close: () => (typeof client.close === "function" ? invoke("close", []) : undefined),
        reconnect: async () =>
            typeof client.reconnect === "function" ? await invoke("reconnect", []) : undefined,
        server: {
            async hello() {
                if (typeof client.hello === "function") return await invoke("hello", []);
                return {
                    capabilities: ["request", "stream", "streamResume"],
                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                };
            },
        },
        artifact: {
            cancelTransfer: bind("cancelTransfer"),
            createShare: bind("createShare"),
            getTransfer: bind("getTransfer"),
            listShares: bind("listShares"),
            listTransfers: bind("listTransfers"),
            revokeShare: bind("revokeShare"),
            startTransfer: bind("startTransfer"),
        },
        approval: (instance: string) => ({
            decide: bindInst(instance, "decideToolApproval"),
            get: bindInst(instance, "getToolApproval"),
            list: bindInst(instance, "listToolApprovals"),
        }),
        cli: {
            command: bind("cliCommand"),
            commands: (...args: unknown[]) =>
                typeof client.cliCommands === "function" ? invoke("cliCommands", args) : [],
        },
        config: {
            get: bind("getConfig"),
            getMessagePreferences: bind("getMessagePreferences"),
            update: bind("updateConfig"),
            updateMessagePreferences: bind("updateMessagePreferences"),
            validate: bind("validateConfig"),
        },
        context: {
            disable: bind("contextDisable"),
            list: bind("contextList"),
            renew: bind("contextRenew"),
        },
        contextMessage: {
            listContextMessages: bind("listContextMessages"),
            listMessageEntries: bind("listMessageEntries"),
            queueContextMessage: bind("createContextMessage"),
        },
        extension: {
            disable: bind("extensionDisable"),
            enable: bind("extensionEnable"),
            get: bind("extensionGet"),
            install: bind("extensionInstall"),
            list: bind("extensionList"),
            reload: bind("extensionReload"),
            remove: bind("extensionRemove"),
        },
        instance: {
            create: bind("createInstance"),
            createSchema: bind("getInstanceCreateSchema"),
            delete: bind("deleteInstance"),
            disable: bind("disableInstance"),
            enable: bind("enableInstance"),
            list: bind("listInstances"),
            validateCreate: bind("validateInstanceCreateDraft"),
        },
        mcp: {
            decideApproval: bind("decideMcpApproval"),
            listApprovals: bind("listMcpApprovals"),
            status: bind("mcpStatus"),
        },
        overview: { get: bind("overview") },
        reverse: {
            createCode: bind("createReverseDeviceCode"),
            revokeToken: bind("revokeReverseDeviceToken"),
            rotateToken: bind("rotateReverseDeviceToken"),
        },
        runtime: (instance: string) => ({
            refresh: bindInst(instance, "refreshStatus"),
            snapshot: bindInst(instance, "getSnapshot"),
            start: bindInst(instance, "startInstance"),
            stop: bindInst(instance, "stopInstance"),
            readLogs: bindInst(instance, "readLogs"),
            subscribe: bindInst(instance, "subscribe"),
        }),
        web: { applications: bind("webApplications") },
        tool: (instance: string) => ({
            call: bindInst(instance, "callTool"),
            listCalls: bindInst(instance, "listToolCalls"),
        }),
    } as never;
}
