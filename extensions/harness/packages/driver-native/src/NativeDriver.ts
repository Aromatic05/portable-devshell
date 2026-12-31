import type { DriverInstanceConfig, DriverModelInfo } from "@portable-devshell/harness-contracts";
import type {
    CompleteTextOptions,
    DriverOpenOptions,
    HarnessDriver,
    HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import { AnthropicChannel } from "./channels/AnthropicChannel.js";
import { GoogleGeminiChannel } from "./channels/GoogleGeminiChannel.js";
import { OpenAiChatChannel, OpenAiResponsesChannel } from "./channels/OpenAiChannel.js";
import { fetchNativeModels } from "./ModelCatalog.js";
import type { NativeContextSnapshot } from "./NativeContext.js";
import { NativeSession } from "./NativeSession.js";
import {
    resolveApiKey,
    resolveNativeProtocol,
    type FetchLike,
    type ModelChannel,
} from "./Types.js";

const MAX_FORK_SNAPSHOTS = 128;

export interface NativeDriverOptions {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: FetchLike;
    readonly channelFactory?: (config: DriverInstanceConfig) => ModelChannel;
    readonly modelTimeoutMs?: number;
    readonly maxSteps?: number;
}

export class NativeDriver implements HarnessDriver {
    readonly kind = "native" as const;

    private readonly options: NativeDriverOptions;
    private readonly forkSnapshots = new Map<string, NativeContextSnapshot>();

    constructor(options: NativeDriverOptions = {}) {
        this.options = options;
    }

    private resolveChannel(config: DriverInstanceConfig): ModelChannel {
        if (this.options.channelFactory) return this.options.channelFactory(config);
        const protocol = resolveNativeProtocol(config);
        const apiKey = resolveApiKey(config, this.options.env);
        const baseUrl = config.apiBaseUrl?.trim() || undefined;
        const baseOpts = { ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
        if (protocol === "google-gemini") return new GoogleGeminiChannel(baseOpts);
        const httpOpts = {
            ...baseOpts,
            ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        };
        if (protocol === "anthropic") return new AnthropicChannel(httpOpts);
        if (protocol === "openai-chat") return new OpenAiChatChannel(httpOpts);
        return new OpenAiResponsesChannel(httpOpts);
    }

    private registerForkSnapshot(externalSessionId: string, snapshot: NativeContextSnapshot): void {
        if (this.forkSnapshots.has(externalSessionId)) {
            this.forkSnapshots.delete(externalSessionId);
        } else if (this.forkSnapshots.size >= MAX_FORK_SNAPSHOTS) {
            const oldest = this.forkSnapshots.keys().next().value;
            if (oldest !== undefined) this.forkSnapshots.delete(oldest);
        }
        this.forkSnapshots.set(externalSessionId, snapshot);
    }

    async open(options: DriverOpenOptions): Promise<HarnessHandle> {
        const channel = this.resolveChannel(options.instanceConfig);
        const initialContext = options.externalSessionId
            ? this.forkSnapshots.get(options.externalSessionId)
            : undefined;
        const defaultModel = options.model ?? options.instanceConfig.models[0]?.id;

        return new NativeSession({
            threadId: options.threadId,
            ...(options.externalSessionId ? { externalSessionId: options.externalSessionId } : {}),
            channel,
            ...(defaultModel ? { model: defaultModel } : {}),
            ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            approvalProfile: options.approvalProfile,
            ...(options.systemInstructions
                ? { systemInstructions: options.systemInstructions }
                : {}),
            ...(options.toolExecutor ? { toolExecutor: options.toolExecutor } : {}),
            ...(initialContext ? { initialContext } : {}),
            onRegisterFork: (id, snapshot) => this.registerForkSnapshot(id, snapshot),
            ...(this.options.maxSteps !== undefined ? { maxSteps: this.options.maxSteps } : {}),
        });
    }

    async listModels(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]> {
        return fetchNativeModels(config, signal, {
            ...(this.options.env ? { env: this.options.env } : {}),
            ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.modelTimeoutMs !== undefined
                ? { timeoutMs: this.options.modelTimeoutMs }
                : {}),
        });
    }

    /**
     * Stateless single-shot text completion for TextGenService.
     */
    async completeText(options: CompleteTextOptions): Promise<string> {
        const model = options.model?.trim() || options.instanceConfig.models[0]?.id;
        if (!model) {
            throw new Error(
                `No model specified or available for driver "${options.instanceConfig.id}"`,
            );
        }

        const channel = this.resolveChannel(options.instanceConfig);
        const messages = [
            ...(options.system?.trim()
                ? [{ role: "system" as const, content: options.system.trim() }]
                : []),
            { role: "user" as const, content: options.prompt },
        ];

        let text = "";
        for await (const chunk of channel.stream({
            model,
            messages,
            tools: [],
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
            signal: options.signal ?? new AbortController().signal,
        })) {
            if (chunk.type === "text_delta") text += chunk.delta;
        }
        return text.trim();
    }
}
