import type {
    DriverInstanceConfig,
    DriverModelInfo,
    DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asString,
    isRecord,
    spawnProcessGroup,
    StdioJsonRpcClient,
    type DriverOpenOptions,
    type HarnessDriver,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import { CodexHandle } from "./CodexHandle.js";
import {
    CODEX_INIT_PARAMS,
    parseCodexQuotaSnapshot,
    parseCodexRouting,
    parseCodexRpcModelList,
} from "./CodexProtocol.js";

async function withAppServer<T>(
    config: DriverInstanceConfig,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    fn: (rpc: StdioJsonRpcClient) => Promise<T>,
): Promise<T | undefined> {
    if (signal?.aborted) return undefined;
    const child = spawnProcessGroup({
        command: config.command?.trim() || "codex",
        args: ["app-server"],
        env: { ...config.env },
    });
    child.stderr.resume();
    const rpc = new StdioJsonRpcClient(child, timeoutMs);
    try {
        await rpc.request("initialize", CODEX_INIT_PARAMS, { timeoutMs, signal });
        rpc.sendNotification("initialized", {});
        return await fn(rpc);
    } catch {
        return undefined;
    } finally {
        await rpc.close();
    }
}

async function readAccount(rpc: StdioJsonRpcClient, timeoutMs: number, signal?: AbortSignal) {
    const res = await rpc.request("account/read", {}, { timeoutMs, signal });
    const rec = isRecord(res) ? res : undefined;
    return {
        account: isRecord(rec?.account) ? rec.account : null,
        requiresOpenaiAuth: asBoolean(rec?.requiresOpenaiAuth) ?? false,
    };
}

export class CodexDriver implements HarnessDriver {
    readonly kind = "codex" as const;

    async open(options: DriverOpenOptions): Promise<HarnessHandle> {
        return CodexHandle.open(options);
    }

    async listModels(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]> {
        if (signal?.aborted) return [];
        const models = await withAppServer(config, 12_000, signal, async (rpc) => {
            const { account, requiresOpenaiAuth } = await readAccount(rpc, 10_000, signal);
            if (account === null && requiresOpenaiAuth) return [];
            const out: DriverModelInfo[] = [];
            const seen = new Set<string>();
            let cursor: string | undefined;
            for (let page = 0; page < 20; page += 1) {
                const res = await rpc.request("model/list", cursor ? { cursor } : {}, {
                    timeoutMs: 10_000,
                    signal,
                });
                for (const m of parseCodexRpcModelList(res)) {
                    if (!seen.has(m.id)) {
                        seen.add(m.id);
                        out.push(m);
                    }
                }
                cursor = isRecord(res) ? asString(res.nextCursor) : undefined;
                if (!cursor) break;
            }
            return out;
        });
        return models ?? [];
    }

    async readQuota(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverQuotaSnapshot | undefined> {
        const updatedAt = new Date().toISOString();
        const unauth = (): DriverQuotaSnapshot => ({
            driverInstanceId: config.id,
            accountKey: "unauthenticated",
            authenticated: false,
            windows: [],
            updatedAt,
        });
        if (signal?.aborted) return unauth();

        const snapshot = await withAppServer(config, 12_000, signal, async (rpc) => {
            const [{ account, requiresOpenaiAuth }, cfgRaw] = await Promise.all([
                readAccount(rpc, 10_000, signal),
                rpc
                    .request("config/read", { includeLayers: false }, { timeoutMs: 10_000, signal })
                    .then((r) => (isRecord(r) && isRecord(r.config) ? r.config : r))
                    .catch(() => undefined),
            ]);

            if (account === null && requiresOpenaiAuth) return unauth();

            const acctType = asString(account?.type);
            const email = acctType === "chatgpt" ? asString(account?.email) : undefined;
            const plan = acctType === "chatgpt" ? asString(account?.planType) : acctType;
            const accountKey = email ?? acctType ?? "codex-default";

            if (
                acctType === "apiKey" ||
                !requiresOpenaiAuth ||
                (cfgRaw !== undefined && !parseCodexRouting(cfgRaw).isNativeOpenai)
            ) {
                return {
                    driverInstanceId: config.id,
                    accountKey,
                    authenticated: true,
                    ...(plan ? { plan } : {}),
                    windows: [],
                    updatedAt,
                };
            }

            const limits = await rpc
                .request("account/rateLimits/read", {}, { timeoutMs: 10_000, signal })
                .catch(() => undefined);
            return limits
                ? parseCodexQuotaSnapshot(limits, config.id, accountKey, plan, updatedAt)
                : {
                      driverInstanceId: config.id,
                      accountKey,
                      authenticated: true,
                      ...(plan ? { plan } : {}),
                      windows: [],
                      updatedAt,
                  };
        });

        return snapshot ?? unauth();
    }
}
