import type {
    BotPairingChallenge,
    BotPrincipalRecord,
    BotPrincipalRole,
    BotRecord,
    ChannelChatType,
} from "@portable-devshell/harness-contracts";
import { useMemo, useState } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { RefreshIcon } from "../ui/Icons.js";
import {
    Btn,
    Field,
    Input,
    SearchBox,
    SelectMenu,
    Switch,
    Tag,
    type SelectMenuOption,
} from "../ui/Primitives.js";
import { PrincipalCapabilitiesEditor } from "./BotOpsPanels.js";

type PersonStatus = BotPrincipalRole | "blocked";
type DmPolicy = "pairing" | "allowlist" | "blocklist" | "open" | "disabled";
type GroupPolicy = "disabled" | "allowlist" | "blocklist" | "open";
type NewChatRouting = "auto_session" | "manual_only" | "shared_dm_session";

interface UnifiedPerson {
    readonly userId: string;
    readonly displayName?: string;
    readonly status: PersonStatus;
    readonly principal?: BotPrincipalRecord;
    readonly source: "principal" | "config";
}

function chatTypeTag(ct: ChannelChatType | undefined, t: (k: string) => string): string {
    if (ct === "dm") return t("Private Chat");
    if (ct === "room") return t("Room");
    return t("Group");
}

export function ChannelPeoplePanel({
    bot,
    principals,
    pairings,
    accessLoading,
    pairingFeedback,
    hasConfiguredOwner,
    dmPolicy,
    groupPolicy,
    newChatRouting,
    defaultSessionId,
    defaultSessionOptions,
    ownerUserIds,
    allowedUserIds,
    blockedUserIds,
    onChangeGate,
    onTogglePairing,
    onRefreshAccess,
    onApprovePairing,
    onRevokePairing,
    onUpsertPerson,
    onRemovePerson,
    onReloadAccess,
}: {
    readonly bot: BotRecord;
    readonly principals: readonly BotPrincipalRecord[];
    readonly pairings: readonly BotPairingChallenge[];
    readonly accessLoading: boolean;
    readonly pairingFeedback: string | null;
    readonly hasConfiguredOwner: boolean;
    readonly dmPolicy: DmPolicy;
    readonly groupPolicy: GroupPolicy;
    readonly newChatRouting: NewChatRouting;
    readonly defaultSessionId: string;
    readonly defaultSessionOptions: readonly SelectMenuOption<string>[];
    readonly ownerUserIds: readonly string[];
    readonly allowedUserIds: readonly string[];
    readonly blockedUserIds: readonly string[];
    readonly onChangeGate: (patch: {
        readonly dmPolicy?: DmPolicy;
        readonly groupPolicy?: GroupPolicy;
        readonly newChatRouting?: NewChatRouting;
        readonly defaultSessionId?: string;
    }) => void;
    readonly onTogglePairing: (allow: boolean) => void;
    readonly onRefreshAccess: () => void;
    readonly onApprovePairing: (code: string, role: BotPrincipalRole, sessionId?: string) => void;
    readonly onRevokePairing: (code: string) => void;
    readonly onUpsertPerson: (userId: string, status: PersonStatus) => void;
    readonly onRemovePerson: (person: {
        readonly userId: string;
        readonly principalId?: string;
    }) => void;
    readonly onReloadAccess: () => Promise<void> | void;
}) {
    const { t } = useI18n();
    const [query, setQuery] = useState("");
    const [newUserId, setNewUserId] = useState("");
    const [newStatus, setNewStatus] = useState<PersonStatus>("member");
    const [pairingCodeInput, setPairingCodeInput] = useState("");
    const [pairingRole, setPairingRole] = useState<BotPrincipalRole>("member");
    const [pairingSessionByCode, setPairingSessionByCode] = useState<Record<string, string>>({});

    const people = useMemo<readonly UnifiedPerson[]>(() => {
        const map = new Map<string, UnifiedPerson>();
        for (const uid of allowedUserIds) {
            map.set(uid, { userId: uid, status: "member", source: "config" });
        }
        for (const uid of ownerUserIds) {
            map.set(uid, { userId: uid, status: "owner", source: "config" });
        }
        for (const pr of principals) {
            map.set(pr.platformUserId, {
                userId: pr.platformUserId,
                displayName: pr.displayName,
                status: pr.enabled ? pr.role : "blocked",
                principal: pr,
                source: "principal",
            });
        }
        for (const uid of blockedUserIds) {
            const existing = map.get(uid);
            map.set(uid, {
                userId: uid,
                displayName: existing?.displayName,
                status: "blocked",
                principal: existing?.principal,
                source: existing?.source ?? "config",
            });
        }
        const order: Record<PersonStatus, number> = { owner: 0, trusted: 1, member: 2, blocked: 3 };
        return Array.from(map.values()).sort(
            (a, b) => order[a.status] - order[b.status] || a.userId.localeCompare(b.userId),
        );
    }, [principals, ownerUserIds, allowedUserIds, blockedUserIds]);

    const filteredPeople = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return people;
        return people.filter((p) =>
            `${p.displayName ?? ""} ${p.userId} ${p.status}`.toLowerCase().includes(q),
        );
    }, [people, query]);

    const statusOptions: SelectMenuOption<PersonStatus>[] = [
        { value: "owner", label: t("Owner") },
        { value: "trusted", label: t("Trusted") },
        { value: "member", label: t("Member") },
        { value: "blocked", label: t("Blacklisted") },
    ];

    const addNew = () => {
        const uid = newUserId.trim();
        if (!uid) return;
        onUpsertPerson(uid, newStatus);
        setNewUserId("");
    };

    return (
        <div className={shell.botsDetailSection} data-testid="channel-people-panel">
            <div className={shell.botsFormGrid}>
                <Field
                    label={t("DM Access Policy")}
                    hint={t(
                        "Controls who can DM this bot. Pairing only triggers when 'Allow new pairing requests' is enabled (auto-locks after Owner is set).",
                    )}
                >
                    <SelectMenu
                        value={dmPolicy}
                        options={[
                            { value: "pairing", label: t("Pairing Code (Recommended)") },
                            { value: "allowlist", label: t("Allowlist Only") },
                            { value: "blocklist", label: t("Blocklist Mode") },
                            { value: "open", label: t("Open (All DMs)") },
                            { value: "disabled", label: t("Disabled") },
                        ]}
                        onChange={(v) => onChangeGate({ dmPolicy: v as DmPolicy })}
                    />
                </Field>
                <Field
                    label={t("Group Access Policy")}
                    hint={t(
                        "Controls whether group chats/rooms can talk to this bot. Channel-level blocked users and blocked groups always take highest priority.",
                    )}
                >
                    <SelectMenu
                        value={groupPolicy}
                        options={[
                            { value: "disabled", label: t("Disabled") },
                            { value: "allowlist", label: t("Allowlist Only") },
                            { value: "blocklist", label: t("Blocklist Mode") },
                            { value: "open", label: t("Open (All Groups)") },
                        ]}
                        onChange={(v) => onChangeGate({ groupPolicy: v as GroupPolicy })}
                    />
                </Field>
                <Field
                    label={t("New Chat Auto-Routing")}
                    hint={t(
                        "How unbound chats are handled on first message. Groups always use isolated sessions.",
                    )}
                >
                    <SelectMenu
                        value={newChatRouting}
                        options={[
                            {
                                value: "auto_session",
                                label: t("Auto-create dedicated session per chat (Recommended)"),
                            },
                            { value: "manual_only", label: t("Require manual binding in Web UI") },
                            {
                                value: "shared_dm_session",
                                label: t("Route new DMs to a shared default session"),
                            },
                        ]}
                        onChange={(v) => onChangeGate({ newChatRouting: v as NewChatRouting })}
                    />
                </Field>
                {newChatRouting === "shared_dm_session" && (
                    <Field label={t("Default DM Session")}>
                        <SelectMenu
                            value={defaultSessionId}
                            options={[...defaultSessionOptions]}
                            onChange={(v) => onChangeGate({ defaultSessionId: v })}
                        />
                    </Field>
                )}
            </div>

            <div className={shell.botsDetailSection}>
                <div className={shell.botsBindingTop}>
                    <span className={shell.botsSectionLabel}>{t("Pairing & Discovery")}</span>
                    <div className={shell.botsInlineRow}>
                        <Switch
                            checked={
                                typeof bot.config.allowPairing === "boolean"
                                    ? bot.config.allowPairing
                                    : !hasConfiguredOwner
                            }
                            label={t("Allow new pairing requests")}
                            onChange={onTogglePairing}
                        />
                        <Btn
                            variant="ghost"
                            size="xs"
                            icon={<RefreshIcon size={12} />}
                            disabled={accessLoading}
                            onClick={onRefreshAccess}
                        >
                            {t("Refresh")}
                        </Btn>
                    </div>
                </div>
                {pairingFeedback && <span className={shell.botsTestOk}>{pairingFeedback}</span>}
                {pairings.length > 0 && (
                    <div className={shell.botsFlatList}>
                        {pairings.map((p) => {
                            const chosenSid = pairingSessionByCode[p.code] ?? "";
                            return (
                                <div key={p.code} className={shell.botsFlatRow}>
                                    <div className={shell.botsFlatMain}>
                                        <div className={shell.botsFlatTitleRow}>
                                            <Tag variant="amber">{p.code}</Tag>
                                            <Tag variant="blue">{chatTypeTag(p.chatType, t)}</Tag>
                                            <span className={shell.botsFlatTitle}>
                                                {p.displayName || p.platformUserId}
                                            </span>
                                        </div>
                                        <span className={shell.botsFlatMeta}>
                                            {`${p.platformUserId} · ${p.externalChatId}`}
                                            {p.lastText ? ` · 「${p.lastText}」` : ""}
                                        </span>
                                    </div>
                                    <div className={shell.botsFlatRight}>
                                        <SelectMenu
                                            value={chosenSid}
                                            options={[...defaultSessionOptions]}
                                            onChange={(v) =>
                                                setPairingSessionByCode((prev) => ({
                                                    ...prev,
                                                    [p.code]: v,
                                                }))
                                            }
                                        />
                                        <Btn
                                            variant="primary"
                                            size="xs"
                                            onClick={() =>
                                                onApprovePairing(
                                                    p.code,
                                                    "owner",
                                                    chosenSid || undefined,
                                                )
                                            }
                                        >
                                            {t("Approve Owner")}
                                        </Btn>
                                        <Btn
                                            variant="secondary"
                                            size="xs"
                                            onClick={() =>
                                                onApprovePairing(
                                                    p.code,
                                                    "member",
                                                    chosenSid || undefined,
                                                )
                                            }
                                        >
                                            {t("Approve Member")}
                                        </Btn>
                                        <Btn
                                            variant="ghost"
                                            size="xs"
                                            onClick={() => onRevokePairing(p.code)}
                                        >
                                            {t("Reject")}
                                        </Btn>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
                <div className={shell.botsBindRow}>
                    <Input
                        dir="ltr"
                        value={pairingCodeInput}
                        placeholder={t("Enter pairing code...")}
                        onChange={(e) => setPairingCodeInput(e.target.value)}
                    />
                    <SelectMenu
                        value={pairingRole}
                        options={[
                            { value: "owner", label: t("Owner") },
                            { value: "trusted", label: t("Trusted") },
                            { value: "member", label: t("Member") },
                        ]}
                        onChange={(v) => setPairingRole(v as BotPrincipalRole)}
                    />
                    <Btn
                        variant="secondary"
                        size="xs"
                        disabled={!pairingCodeInput.trim()}
                        onClick={() => {
                            onApprovePairing(pairingCodeInput, pairingRole);
                            setPairingCodeInput("");
                        }}
                    >
                        {t("Approve Code")}
                    </Btn>
                </div>
            </div>

            <div className={shell.botsDetailSection}>
                <span className={shell.botsSectionLabel}>
                    {`${t("Authorized Users & Blacklist")} (${people.length})`}
                </span>
                <div className={shell.botsBindRow}>
                    <Input
                        dir="ltr"
                        value={newUserId}
                        placeholder={t("Add platform user ID...")}
                        onChange={(e) => setNewUserId(e.target.value)}
                    />
                    <SelectMenu
                        value={newStatus}
                        options={statusOptions}
                        onChange={(v) => setNewStatus(v as PersonStatus)}
                    />
                    <Btn
                        variant="secondary"
                        size="xs"
                        disabled={!newUserId.trim()}
                        onClick={addNew}
                    >
                        {t("Add User")}
                    </Btn>
                </div>
                {people.length > 4 && (
                    <SearchBox
                        value={query}
                        onChange={setQuery}
                        placeholder={t("Search users or roles...")}
                    />
                )}
                {filteredPeople.length === 0 ? (
                    <span className={shell.botsFlatMeta}>
                        {t("No authorized or blocked users recorded yet.")}
                    </span>
                ) : (
                    <div className={shell.botsFlatList}>
                        {filteredPeople.map((person) => (
                            <div key={person.userId} className={shell.botsFlatRow}>
                                <div className={shell.botsFlatMain}>
                                    <div className={shell.botsFlatTitleRow}>
                                        <Tag
                                            variant={
                                                person.status === "owner"
                                                    ? "emerald"
                                                    : person.status === "trusted"
                                                      ? "blue"
                                                      : person.status === "blocked"
                                                        ? "rose"
                                                        : "neutral"
                                            }
                                        >
                                            {t(
                                                person.status === "owner"
                                                    ? "Owner"
                                                    : person.status === "trusted"
                                                      ? "Trusted"
                                                      : person.status === "blocked"
                                                        ? "Blacklisted"
                                                        : "Member",
                                            )}
                                        </Tag>
                                        <span className={shell.botsFlatTitle}>
                                            {person.displayName || person.userId}
                                        </span>
                                    </div>
                                    <span className={`${shell.botsFlatMeta} h-mono`}>
                                        {person.userId}
                                    </span>
                                    {person.principal && person.status !== "blocked" && (
                                        <PrincipalCapabilitiesEditor
                                            principal={person.principal}
                                            onUpdated={async () => {
                                                await onReloadAccess();
                                            }}
                                        />
                                    )}
                                </div>
                                <div className={shell.botsFlatRight}>
                                    <SelectMenu
                                        value={person.status}
                                        options={statusOptions}
                                        onChange={(v) =>
                                            onUpsertPerson(person.userId, v as PersonStatus)
                                        }
                                    />
                                    <Btn
                                        variant="ghost"
                                        size="xs"
                                        onClick={() =>
                                            onRemovePerson({
                                                userId: person.userId,
                                                principalId: person.principal?.id,
                                            })
                                        }
                                    >
                                        {t("Remove")}
                                    </Btn>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
