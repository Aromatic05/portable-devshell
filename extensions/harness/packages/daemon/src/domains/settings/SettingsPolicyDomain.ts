import { randomUUID } from "node:crypto";

import {
    DEFAULT_GLOBAL_SETTINGS,
    type GlobalSettings,
    type PermissionDecision,
    type PermissionRule,
    type PermissionScope,
} from "@portable-devshell/harness-contracts";

import {
    buildScopeVisibilitySql,
    commitDomainTx,
    normalizeScopeAnchors,
    pickNullable,
    rowToPermissionRule,
    type ChangeBus,
    type Store,
} from "../../base/index.js";

export { DEFAULT_GLOBAL_SETTINGS };

export interface SettingsPolicyDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
}

export type UpdateGlobalSettingsInput = {
    readonly [K in keyof GlobalSettings]?: GlobalSettings[K] | null;
};

export interface ListPermissionRulesFilter {
    readonly scope?: PermissionScope;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
}

export interface AddPermissionRuleInput {
    readonly id?: string;
    readonly scope: PermissionScope;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly toolPattern: string;
    readonly commandPattern?: string;
    readonly decision: PermissionDecision;
    readonly note?: string;
}

const NULLABLE_OPTIONAL_KEYS = [
    "defaultDriverInstanceId",
    "defaultModel",
    "defaultReasoningEffort",
    "textGenDriverInstanceId",
    "textGenModel",
    "customInstructions",
    "titleInstructions",
] as const;

const DEFAULTED_OPTIONAL_KEYS = [
    "defaultExecutionMode",
    "defaultApprovalProfile",
    "autoHandoffOnCacheExpiry",
    "locale",
    "theme",
    "desktopNotifications",
    "toolDiscoveryMode",
    "strictKeepWebSearch",
    "enableProgrammaticToolCalling",
    "defaultWorktree",
    "keepAwake",
    "autoTitle",
    "suggestedNextPrompt",
    "sendShortcut",
    "followUpBehavior",
    "toolCallVisibility",
    "chatWidth",
    "diffLayout",
    "diffIgnoreWhitespace",
    "wordWrap",
    "timestampFormat",
    "confirmDestructive",
] as const;

export class SettingsPolicyDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;

    constructor(options: SettingsPolicyDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
    }

    getSettings(): GlobalSettings {
        const row = this.store
            .stmt("SELECT settings_json FROM global_settings WHERE id = 1")
            .get() as { settings_json: string } | undefined;
        if (!row) return { ...DEFAULT_GLOBAL_SETTINGS };
        const parsed = JSON.parse(row.settings_json) as Partial<GlobalSettings>;
        return { ...DEFAULT_GLOBAL_SETTINGS, ...parsed };
    }

    updateSettings(patch: UpdateGlobalSettingsInput): GlobalSettings {
        return commitDomainTx(this.store, this.bus, "settings", "settings.updated", () => {
            const current = this.getSettings();

            const autoCompactThresholdPct =
                patch.autoCompactThresholdPct === null
                    ? DEFAULT_GLOBAL_SETTINGS.autoCompactThresholdPct
                    : (patch.autoCompactThresholdPct ?? current.autoCompactThresholdPct);
            if (
                !Number.isFinite(autoCompactThresholdPct) ||
                autoCompactThresholdPct < 1 ||
                autoCompactThresholdPct > 100
            ) {
                throw new Error("autoCompactThresholdPct must be between 1 and 100");
            }
            const handoffMinTokens =
                patch.handoffMinTokens === null
                    ? DEFAULT_GLOBAL_SETTINGS.handoffMinTokens
                    : (patch.handoffMinTokens ?? current.handoffMinTokens);
            if (!Number.isFinite(handoffMinTokens) || handoffMinTokens < 0) {
                throw new Error("handoffMinTokens must be >= 0");
            }
            const defaultCacheTtlMinutes =
                patch.defaultCacheTtlMinutes === null
                    ? DEFAULT_GLOBAL_SETTINGS.defaultCacheTtlMinutes
                    : (patch.defaultCacheTtlMinutes ?? current.defaultCacheTtlMinutes);
            if (!Number.isFinite(defaultCacheTtlMinutes) || defaultCacheTtlMinutes < 1) {
                throw new Error("defaultCacheTtlMinutes must be >= 1");
            }
            const idleCompactionMinutes =
                patch.idleCompactionMinutes === null
                    ? (DEFAULT_GLOBAL_SETTINGS.idleCompactionMinutes ?? 0)
                    : (patch.idleCompactionMinutes ?? current.idleCompactionMinutes ?? 0);
            if (!Number.isFinite(idleCompactionMinutes) || idleCompactionMinutes < 0) {
                throw new Error("idleCompactionMinutes must be >= 0");
            }

            type MutableSettings = { -readonly [K in keyof GlobalSettings]: GlobalSettings[K] };
            const assign = <K extends keyof GlobalSettings>(
                target: MutableSettings,
                key: K,
                value: GlobalSettings[K],
            ): void => {
                target[key] = value;
            };
            const mutable: MutableSettings = { ...DEFAULT_GLOBAL_SETTINGS };
            for (const key of NULLABLE_OPTIONAL_KEYS) {
                const resolved = pickNullable(patch[key], current[key]);
                if (resolved !== null) {
                    assign(mutable, key, resolved);
                } else {
                    delete mutable[key];
                }
            }
            for (const key of DEFAULTED_OPTIONAL_KEYS) {
                const raw = patch[key];
                if (raw === null) {
                    assign(mutable, key, DEFAULT_GLOBAL_SETTINGS[key]);
                } else if (raw !== undefined) {
                    assign(mutable, key, raw);
                } else if (current[key] !== undefined) {
                    assign(mutable, key, current[key]);
                }
            }
            mutable.autoCompactThresholdPct = Math.trunc(autoCompactThresholdPct);
            mutable.handoffMinTokens = Math.trunc(handoffMinTokens);
            mutable.defaultCacheTtlMinutes = Math.trunc(defaultCacheTtlMinutes);
            mutable.idleCompactionMinutes = Math.trunc(idleCompactionMinutes);

            return this.persistSettingsInTx(mutable);
        });
    }

    reset(): GlobalSettings {
        return commitDomainTx(this.store, this.bus, "settings", "settings.updated", () =>
            this.persistSettingsInTx({ ...DEFAULT_GLOBAL_SETTINGS }),
        );
    }

    private persistSettingsInTx(next: GlobalSettings): {
        readonly result: GlobalSettings;
        readonly payload: { readonly settings: GlobalSettings };
    } {
        const now = new Date().toISOString();
        this.store
            .stmt(
                `INSERT INTO global_settings (id, settings_json, updated_at)
                 VALUES (1, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = excluded.updated_at`,
            )
            .run(JSON.stringify(next), now);
        return { result: next, payload: { settings: next } };
    }

    listRules(filter: ListPermissionRulesFilter = {}): PermissionRule[] {
        const clauses: string[] = [];
        const params: string[] = [];
        if (filter.scope) {
            clauses.push("scope = ?");
            params.push(filter.scope);
        }
        if (filter.projectId) {
            clauses.push("project_id = ?");
            params.push(filter.projectId);
        }
        if (filter.sessionId) {
            clauses.push("session_id = ?");
            params.push(filter.sessionId);
        }
        if (filter.threadId) {
            clauses.push("thread_id = ?");
            params.push(filter.threadId);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.store
            .stmt(`SELECT * FROM permission_rules ${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as Record<string, unknown>[];
        return rows.map(rowToPermissionRule);
    }

    getRule(id: string): PermissionRule | undefined {
        const row = this.store.stmt("SELECT * FROM permission_rules WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToPermissionRule(row) : undefined;
    }

    addRule(input: AddPermissionRuleInput): PermissionRule {
        const toolPattern = input.toolPattern.trim();
        if (!toolPattern) throw new Error("Permission rule toolPattern must not be empty");
        const anchors = normalizeScopeAnchors(input.scope, input);
        const id = input.id?.trim() || `rule_${randomUUID().slice(0, 12)}`;

        return commitDomainTx(this.store, this.bus, "settings", "permission_rule.created", () => {
            const now = new Date().toISOString();
            this.store
                .stmt(
                    `INSERT INTO permission_rules (
                        id, scope, project_id, session_id, thread_id,
                        tool_pattern, command_pattern, decision, note, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    input.scope,
                    anchors.projectId ?? null,
                    anchors.sessionId ?? null,
                    anchors.threadId ?? null,
                    toolPattern,
                    input.commandPattern?.trim() || null,
                    input.decision,
                    input.note?.trim() || null,
                    now,
                );
            const rule = this.getRule(id)!;
            return { result: rule, payload: { rule } };
        });
    }

    updateRule(
        id: string,
        patch: {
            readonly toolPattern?: string;
            readonly commandPattern?: string | null;
            readonly decision?: PermissionDecision;
            readonly note?: string | null;
        },
    ): PermissionRule {
        return commitDomainTx(this.store, this.bus, "settings", "permission_rule.updated", () => {
            const cur = this.getRule(id);
            if (!cur) throw new Error(`Permission rule "${id}" not found`);
            const toolPattern =
                patch.toolPattern !== undefined ? patch.toolPattern.trim() : cur.toolPattern;
            if (!toolPattern) throw new Error("Permission rule toolPattern must not be empty");
            this.store
                .stmt(
                    "UPDATE permission_rules SET tool_pattern = ?, command_pattern = ?, decision = ?, note = ? WHERE id = ?",
                )
                .run(
                    toolPattern,
                    pickNullable(patch.commandPattern, cur.commandPattern),
                    patch.decision ?? cur.decision,
                    pickNullable(patch.note, cur.note),
                    id,
                );
            const updated = this.getRule(id)!;
            return { result: updated, payload: { rule: updated } };
        });
    }

    deleteRule(id: string): boolean {
        return commitDomainTx(this.store, this.bus, "settings", "permission_rule.deleted", () => {
            const info = this.store.stmt("DELETE FROM permission_rules WHERE id = ?").run(id);
            if (info.changes === 0) return { result: false, payload: null, skipPublish: true };
            return { result: true, payload: { id } };
        });
    }

    getEffectiveRules(projectId?: string, sessionId?: string, threadId?: string): PermissionRule[] {
        const vis = buildScopeVisibilitySql("r", {
            ...(projectId ? { projectId } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(threadId ? { threadId } : {}),
        });
        const rows = this.store
            .stmt(
                `SELECT r.* FROM permission_rules r
                 WHERE ${vis.clause}
                 ORDER BY r.created_at ASC, r.id ASC`,
            )
            .all(...vis.params) as Record<string, unknown>[];
        return rows.map(rowToPermissionRule);
    }
}
