import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

export const NATIVE_DRIVER_CAPABILITIES: C.DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: true,
    rollbackConversation: true,
    approvalInterception: true,
    mcpInjection: false,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};
export const NATIVE_MODES: readonly C.ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];
export const NATIVE_REASONING_LEVELS: readonly C.ReasoningEffort[] = Core.REASONING_EFFORT_ORDER;
export const NATIVE_BUILTIN_MODEL_DESCRIPTORS: readonly C.ModelDescriptor[] = (
    [
        ["native-mock", "Native Mock", 128_000, ["low", "medium", "high"], "medium"],
        ["gpt-5.4", "GPT-5.4", 400_000, ["low", "medium", "high", "xhigh"], "high"],
        [
            "claude-sonnet-4-6",
            "Claude Sonnet 4.6",
            200_000,
            ["none", "low", "medium", "high"],
            "medium",
        ],
        [
            "gemini-2.5-pro",
            "Gemini 2.5 Pro",
            1_000_000,
            ["none", "low", "medium", "high"],
            "medium",
        ],
    ] as const
).map(([id, label, contextWindow, reasoningLevels, defaultEffort]) => ({
    id,
    label,
    contextWindow,
    reasoningLevels,
    defaultEffort,
    supportsVision: true,
}));
export const NATIVE_SLASH_COMMANDS: readonly C.SlashCommandDescriptor[] = [
    {
        name: "tool",
        description: "Invoke a registered tool directly in native mock mode",
        source: "provider",
        argumentHint: "<toolName> [jsonArgs]",
    },
];
export function isLocalBaseUrl(rawUrl: string): boolean {
    try {
        return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
            new URL(rawUrl.trim()).hostname.toLowerCase(),
        );
    } catch {
        return false;
    }
}
export function findKnownContextWindow(modelId: string): number | undefined {
    const b = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === modelId);
    if (b?.contextWindow !== undefined) return b.contextWindow;
    const n = modelId.trim().toLowerCase().split("/").pop() ?? "";
    if (n.startsWith("claude-")) return 200_000;
    if (n.startsWith("gpt-5") || n.startsWith("gpt-6")) return 400_000;
    if (n.startsWith("gpt-4.1") || n.startsWith("gemini-")) return 1_000_000;
    if (n.startsWith("k3") || n.startsWith("kimi")) return 262_144;
    return /^(?:gpt-4o|o3|o4|deepseek-|qwen)/u.test(n) ? 128_000 : undefined;
}
export function buildNativeModelDescriptors(
    inst: C.DriverInstanceConfig,
): readonly C.ModelDescriptor[] {
    const seen = new Set<string>();
    const out: C.ModelDescriptor[] = [];
    const add = (raw: string) => {
        const id = raw.trim();
        if (!id || seen.has(id)) return;
        seen.add(id);
        out.push(
            NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === id) ?? {
                id,
                label: id,
                ...Core.compactObj({ contextWindow: findKnownContextWindow(id) }),
            },
        );
    };
    [...(inst.models ?? []), ...(inst.model ? [inst.model] : [])].forEach(add);
    if (!out.length || inst.apiProtocol === "mock")
        NATIVE_BUILTIN_MODEL_DESCRIPTORS.forEach((b) => add(b.id));
    return out;
}
export function parseModelsResponse(raw: unknown): C.ModelDescriptor[] {
    if (!Core.isRecord(raw)) return [];
    const entries = Array.isArray(raw.data)
        ? raw.data
        : Array.isArray(raw.models)
          ? raw.models
          : undefined;
    if (!entries) return [];
    const hasImg = (a: unknown) =>
        Array.isArray(a)
            ? a.some((x) => typeof x === "string" && x.toLowerCase() === "image")
            : undefined;
    const seen = new Set<string>();
    const out: C.ModelDescriptor[] = [];
    for (const e of entries) {
        if (!Core.isRecord(e)) continue;
        const rawId = Core.asOptionalString(e.id) ?? Core.asOptionalString(e.name);
        const id = rawId?.replace(/^models\//u, "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const b = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === id);
        const ctx = Core.pickNumber(
            e,
            "context_window",
            "contextWindow",
            "context_length",
            "max_input_tokens",
            "inputTokenLimit",
        );
        const r = Core.asBoolean(e.reasoning) ?? Core.asBoolean(e.thinking);
        const vision =
            Core.asBoolean(e.supports_vision) ??
            Core.asBoolean(e.supportsVision) ??
            hasImg(e.input) ??
            (Core.isRecord(e.architecture) ? hasImg(e.architecture.input_modalities) : undefined) ??
            b?.supportsVision;
        out.push({
            id,
            label:
                Core.pickString(e, "display_name", "displayName", "name", "label") ??
                b?.label ??
                id,
            ...Core.compactObj({
                description: Core.asOptionalString(e.description) ?? b?.description,
                contextWindow:
                    ctx && ctx > 0
                        ? Math.floor(ctx)
                        : (b?.contextWindow ?? findKnownContextWindow(id)),
                reasoningLevels:
                    r === false
                        ? (["none"] as const)
                        : r === true
                          ? NATIVE_REASONING_LEVELS
                          : b?.reasoningLevels,
                defaultEffort: b?.defaultEffort,
                supportsVision: vision,
            }),
        });
    }
    return out;
}
export function resolveApiKey(
    inst: C.DriverInstanceConfig,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined {
    const get = (k: string) => inst.extraEnv?.[k] || env[k] || undefined;
    if (inst.envKeys?.length) return inst.envKeys.map(get).find(Boolean);
    const p = inst.apiProtocol ?? "openai-responses";
    return p === "anthropic-messages"
        ? get("ANTHROPIC_API_KEY")
        : p === "google-gemini"
          ? (get("GEMINI_API_KEY") ?? get("GOOGLE_API_KEY"))
          : p === "openai-responses" || p === "openai-chat"
            ? get("OPENAI_API_KEY")
            : undefined;
}
export const defaultModelForInstance = (i: C.DriverInstanceConfig) =>
    i.model ??
    i.models?.[0] ??
    (i.apiProtocol === "mock"
        ? "native-mock"
        : i.apiProtocol === "anthropic-messages"
          ? "claude-sonnet-4-6"
          : i.apiProtocol === "google-gemini"
            ? "gemini-2.5-pro"
            : "gpt-5.4");
