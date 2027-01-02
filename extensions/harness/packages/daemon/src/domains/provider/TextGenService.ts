import type {
    DriverInstanceConfig,
    DriverKind,
    TextGenTaskKind,
} from "@portable-devshell/harness-contracts";
import type { HarnessDriver } from "@portable-devshell/harness-driver-core";

export interface TextGenCompleteOptions {
    readonly prompt: string;
    readonly system?: string;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
}

export interface TextGenDefaultSelection {
    readonly driverInstanceId?: string;
    readonly model?: string;
}

export interface TextGenServiceOptions {
    readonly providers: {
        listDrivers(): readonly DriverInstanceConfig[];
        getDriverInstance(id: string): DriverInstanceConfig | undefined;
        getDriver(kind: DriverKind): HarnessDriver | undefined;
        resolveRuntimeEnv?(instance: DriverInstanceConfig): Record<string, string | undefined>;
    };
    readonly resolveDefaults?: () => TextGenDefaultSelection | undefined;
}

interface TaskSpec {
    readonly system: string;
    readonly maxTokens: number;
    readonly postProcess: (raw: string) => string;
}

const TASK_SPECS: Record<TextGenTaskKind, TaskSpec> = {
    thread_title: {
        system: "Generate a short, descriptive session title (3-7 words, same language as the user message). Output ONLY the plain title with no quotes, markdown, or trailing punctuation.",
        maxTokens: 64,
        postProcess: (raw) =>
            raw
                .split(/\r?\n/u)[0]!
                .trim()
                .replace(/^["'`#*\s-]+|["'`.\s]+$/gu, "")
                .slice(0, 120),
    },
    next_prompt: {
        system: "Suggest a concise, actionable follow-up prompt the user is most likely to ask next based on the conversation. Output ONLY the suggested prompt text with no preamble or quotes.",
        maxTokens: 160,
        postProcess: (raw) => raw.trim().replace(/^["'`]+|["'`]+$/gu, ""),
    },
    commit_message: {
        system: "Write a clear, concise Conventional Commits message (subject line <= 72 chars, optional short body) summarizing the changes. Output ONLY the commit message.",
        maxTokens: 256,
        postProcess: (raw) => raw.replace(/^```[\w-]*\n?|\n?```$/gu, "").trim(),
    },
    branch_name: {
        system: "Generate a concise lowercase git branch name (e.g. feat/add-quota-cache or fix/model-refresh). Output ONLY the branch name.",
        maxTokens: 48,
        postProcess: (raw) =>
            raw
                .split(/\r?\n/u)[0]!
                .trim()
                .replace(/^["'`]+|["'`]+$/gu, "")
                .toLowerCase()
                .replace(/[^a-z0-9/_-]+/gu, "-")
                .replace(/-+/gu, "-")
                .replace(/^[-/]+|[-/]+$/gu, "")
                .slice(0, 64),
    },
    pr_description: {
        system: "Write a clear, structured pull request description in Markdown with Summary and Verification sections. Output ONLY the PR description.",
        maxTokens: 1_024,
        postProcess: (raw) => raw.trim(),
    },
    handoff_summary: {
        system: "Produce a dense, accurate engineering handoff summary preserving goals, key decisions, modified files, open issues, and next steps. Output clean Markdown.",
        maxTokens: 2_048,
        postProcess: (raw) => raw.trim(),
    },
};

/**
 * Stateless single-shot text generation service for lightweight auxiliary tasks.
 */
export class TextGenService {
    private readonly providers: TextGenServiceOptions["providers"];
    private readonly resolveDefaults?: () => TextGenDefaultSelection | undefined;

    constructor(options: TextGenServiceOptions) {
        this.providers = options.providers;
        this.resolveDefaults = options.resolveDefaults;
    }

    async completeText(taskKind: TextGenTaskKind, opts: TextGenCompleteOptions): Promise<string> {
        const spec = TASK_SPECS[taskKind];
        const defaults = this.resolveDefaults?.();
        const { instance, driver } = this.selectDriver(
            opts.driverInstanceId ?? defaults?.driverInstanceId,
        );
        // Never leak defaults.model when the selected driver differs from defaults.driverInstanceId
        const defaultModelForSelected =
            defaults?.driverInstanceId === instance.id ? defaults.model?.trim() : undefined;
        const model =
            opts.model?.trim() ||
            defaultModelForSelected ||
            instance.defaultModel?.trim() ||
            instance.models[0]?.id ||
            undefined;
        const effectiveConfig: DriverInstanceConfig = this.providers.resolveRuntimeEnv
            ? {
                  ...instance,
                  env: this.providers.resolveRuntimeEnv(instance) as Record<string, string>,
              }
            : instance;

        const raw = await driver.completeText!({
            instanceConfig: effectiveConfig,
            ...(model ? { model } : {}),
            system: opts.system?.trim() || spec.system,
            prompt: opts.prompt,
            maxTokens: opts.maxTokens ?? spec.maxTokens,
            ...(opts.signal ? { signal: opts.signal } : {}),
        });

        return spec.postProcess(raw);
    }

    private selectDriver(preferredInstanceId?: string): {
        readonly instance: DriverInstanceConfig;
        readonly driver: HarnessDriver;
    } {
        if (preferredInstanceId) {
            const inst = this.providers.getDriverInstance(preferredInstanceId);
            const drv = inst?.enabled ? this.providers.getDriver(inst.kind) : undefined;
            if (inst && drv?.completeText) return { instance: inst, driver: drv };
        }
        for (const inst of this.providers.listDrivers()) {
            if (!inst.enabled) continue;
            const drv = this.providers.getDriver(inst.kind);
            if (drv?.completeText) return { instance: inst, driver: drv };
        }
        throw new Error(
            preferredInstanceId
                ? `No enabled driver supporting completeText found (requested "${preferredInstanceId}")`
                : "No enabled driver supporting completeText is registered",
        );
    }
}
