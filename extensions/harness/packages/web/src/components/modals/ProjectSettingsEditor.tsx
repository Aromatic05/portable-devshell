import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/settings.css";
import * as Ic from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    APPROVAL_OPTS,
    Btn,
    buildDriverMenuOptions,
    buildInstanceMenuOptions,
    collectDriverModels,
    ConfirmButton,
    Dot,
    EXEC_OPTS,
    FieldGrid,
    FieldRow,
    fld,
    IconBtn,
    MemoryManager,
    menuFld,
    mkOpts,
    Monogram,
    REASONING_OPTS,
    Tag,
    translateOpts,
    useAsyncAction,
    useDraftState,
    type FieldSpec,
} from "../ui/Primitives.js";
import { Switch } from "../ui/Switch.js";

export type ProjectSettingsSectionId =
    "general" | "instructions" | "memory" | "permissions" | "automation" | "danger";

export interface ProjectSettingsEditorProps {
    client: HarnessClient;
    onSafe: (p: Promise<unknown>) => Promise<void>;
    project: C.ProjectRecord;
    activeSection?: ProjectSettingsSectionId;
    drivers: readonly C.DriverStatusEntry[];
    instances: readonly C.InstanceStatusEntry[];
    memories: readonly C.MemoryRecord[];
    onRunScript?: (script: C.ProjectScriptRecord) => void;
    onDeleted?: () => void;
}

const STARTER_RULES: ReadonlyArray<readonly [string, string]> = [
    ["Strict TypeScript", "- Enforce strict TypeScript with zero `any` types."],
    [
        "Run tests before finish",
        "- Run build and test suites after edits and report exact results.",
    ],
    ["Minimal diff", "- Keep changes minimal, scoped, and preserve existing formatting."],
    ["Conventional commits", "- Follow conventional commit style when preparing commit messages."],
];
const STRUCTURED_SECTIONS = [
    {
        key: "architecture" as const,
        heading: "### Architecture & Context",
        label: "Architecture & Context",
        placeholder: "Key directories, module boundaries, design invariants...",
    },
    {
        key: "rules" as const,
        heading: "### Coding & Verification Rules",
        label: "Coding & Verification Rules",
        placeholder: "Coding conventions, lint/test commands, review expectations...",
    },
    {
        key: "workflow" as const,
        heading: "### Environment & Workflow",
        label: "Environment & Workflow",
        placeholder: "Build scripts, branch/commit style, remote environment notes...",
    },
] as const;
type StructuredSectionKey = (typeof STRUCTURED_SECTIONS)[number]["key"];
type StructuredInstructions = Record<StructuredSectionKey, string>;

const HEADING_TO_KEY = new Map<string, StructuredSectionKey>(
    STRUCTURED_SECTIONS.map((s) => [s.heading.toLowerCase(), s.key]),
);

function parseStructuredInstructions(raw: string): {
    supported: boolean;
    sections: StructuredInstructions;
} {
    const empty: StructuredInstructions = { architecture: "", rules: "", workflow: "" };
    const trimmed = raw.trim();
    if (!trimmed) return { supported: true, sections: empty };
    const lines = trimmed.split(/\r?\n/u);
    let currentKey: StructuredSectionKey | undefined;
    const buffers: Record<StructuredSectionKey, string[]> = {
        architecture: [],
        rules: [],
        workflow: [],
    };
    const seen = new Set<StructuredSectionKey>();
    for (const line of lines) {
        if (line.startsWith("### ")) {
            const matched = HEADING_TO_KEY.get(line.trim().toLowerCase());
            if (!matched || seen.has(matched)) return { supported: false, sections: empty };
            seen.add(matched);
            currentKey = matched;
            continue;
        }
        if (!currentKey) {
            if (line.trim()) return { supported: false, sections: empty };
            continue;
        }
        buffers[currentKey].push(line);
    }
    if (!seen.size) return { supported: false, sections: empty };
    return {
        supported: true,
        sections: {
            architecture: buffers.architecture.join("\n").trim(),
            rules: buffers.rules.join("\n").trim(),
            workflow: buffers.workflow.join("\n").trim(),
        },
    };
}

function composeStructuredInstructions(sections: StructuredInstructions): string {
    return STRUCTURED_SECTIONS.flatMap((s) => {
        const body = sections[s.key].trim();
        return body ? [`${s.heading}\n${body}`] : [];
    }).join("\n\n");
}
const RULE_ACTION_OPTS = mkOpts([
    ["allow", "Allow", "Auto-approve matching calls"],
    ["deny", "Deny", "Block matching calls"],
]);
const PROJ_APPROVAL_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit (Global Default)" },
    ...APPROVAL_OPTS,
];
const PROJ_EXEC_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit" },
    ...EXEC_OPTS,
];
const PROJ_REASONING_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit", description: "Use driver default" },
    ...REASONING_OPTS,
];
const CUSTOM_INST = "__custom__";

const deriveAttached = (p: C.ProjectRecord): C.ProjectAttachedEnvironment[] =>
    p.attachedEnvironments
        ? p.attachedEnvironments.map((e) => ({ ...e }))
        : (p.allowedInstances ?? [])
              .filter((n) => n !== p.target.instance)
              .map((instance) => ({ instance }));

const makeGen = (p: C.ProjectRecord) => ({
    name: p.name,
    instance: p.target.instance,
    path: p.target.path,
    defaultDriverId: p.defaultDriverInstanceId ?? "",
    defaultModel: p.defaultModel ?? "",
    defaultApprovalProfile: (p.defaultApprovalProfile ?? "") as C.ApprovalProfile | "",
    defaultExecutionMode: (p.defaultExecutionMode ?? "") as C.ExecutionMode | "",
    defaultReasoningEffort: (p.defaultReasoningEffort ?? "") as C.ReasoningEffort | "",
    gitWorktreeDefault: p.gitWorktreeDefault ?? false,
    worktreeBaseRef: p.worktreeBaseRef ?? "",
});
type GenDraft = ReturnType<typeof makeGen>;

type SaveListFn = <T>(
    prev: T[],
    next: T[],
    setter: (v: T[]) => void,
    payload: Parameters<HarnessClient["updateProject"]>[0],
    hint: string,
) => Promise<boolean>;

function PermissionsSection(p: {
    client: HarnessClient;
    project: C.ProjectRecord;
    instances: readonly C.InstanceStatusEntry[];
    rules: C.PermissionRule[];
    setRules: (v: C.PermissionRule[]) => void;
    attached: C.ProjectAttachedEnvironment[];
    setAttached: (v: C.ProjectAttachedEnvironment[]) => void;
    saving: boolean;
    saveList: SaveListFn;
    setError: (e?: string) => void;
}) {
    const { t } = useI18n();
    const { project, instances, rules, attached, saving, saveList } = p;
    const [rf, patchRf] = useDraftState({
        action: "allow" as "allow" | "deny",
        toolName: "",
        pattern: "",
        label: "",
    });
    const [ef, patchEf] = useDraftState(() => ({
        choice:
            instances.find((i) => i.name !== project.target.instance)?.name ??
            instances[0]?.name ??
            CUSTOM_INST,
        custom: "",
        workspace: "",
        label: "",
        browseOpen: false,
        browseResult: undefined as C.DirectoryBrowseResponse | undefined,
    }));
    const browseAction = useAsyncAction();
    const instByName = useMemo(() => new Map(instances.map((i) => [i.name, i])), [instances]);
    const attachOpts = useMemo(
        () =>
            buildInstanceMenuOptions(instances, {
                primaryName: project.target.instance,
                includeCustom: CUSTOM_INST,
            }),
        [instances, project.target.instance, t],
    );
    const ruleActionOpts = useMemo(() => translateOpts(RULE_ACTION_OPTS, t), [t]);
    const useCustom = instances.length === 0 || ef.choice === CUSTOM_INST;
    const resolved = (useCustom ? ef.custom : ef.choice).trim();

    const browseRemote = (targetPath?: string) => {
        if (!resolved) return;
        patchEf({ browseOpen: true });
        void browseAction.run(async () => {
            patchEf({
                browseResult: await p.client.browseDirectory({
                    instance: resolved,
                    path: targetPath,
                }),
            });
        });
    };

    const addRule = (e: FormEvent) => {
        e.preventDefault();
        const toolName = rf.toolName.trim();
        if (!toolName) return p.setError(t("Tool name is required for a permission rule."));
        const next: C.PermissionRule[] = [
            ...rules,
            {
                id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                scope: "project",
                projectId: project.id,
                toolName,
                ...(rf.pattern.trim() ? { pattern: rf.pattern.trim() } : {}),
                action: rf.action,
                ...(rf.label.trim() ? { label: rf.label.trim() } : {}),
                createdAt: new Date().toISOString(),
            },
        ];
        void saveList(
            rules,
            next,
            p.setRules,
            { projectId: project.id, approvalRules: next },
            t("Permission rule added"),
        ).then((ok) => ok && patchRf({ toolName: "", pattern: "", label: "" }));
    };

    const attachEnv = (e: FormEvent) => {
        e.preventDefault();
        if (!resolved) return p.setError(t("Select or enter a DevShell instance name to attach."));
        const ws = ef.workspace.trim();
        if (resolved === project.target.instance && (!ws || ws === project.target.path))
            return p.setError(t("Primary workspace is already attached."));
        if (attached.some((a) => a.instance === resolved && (a.workspace ?? "") === ws))
            return p.setError(t("That environment is already attached to this project."));
        const next = [
            ...attached,
            {
                instance: resolved,
                ...(ws ? { workspace: ws } : {}),
                ...(ef.label.trim() ? { label: ef.label.trim() } : {}),
            },
        ];
        void saveList(
            attached,
            next,
            p.setAttached,
            { projectId: project.id, attachedEnvironments: next },
            t("Environment attached"),
        ).then((ok) => {
            if (!ok) return;
            patchEf({
                workspace: "",
                label: "",
                custom: useCustom ? "" : ef.custom,
                browseOpen: false,
            });
            browseAction.clear();
        });
    };

    const primStatus =
        instByName.get(project.target.instance)?.ready === false ? "failed" : "completed";
    const br = ef.browseResult;
    const ruleRows: (FieldSpec<typeof rf> | readonly FieldSpec<typeof rf>[])[] = [
        [
            menuFld("action", t("Action"), "pr-action", ruleActionOpts),
            fld("toolName", t("Tool Name"), "pr-tool", "ds_bash_run or *", {
                dir: "ltr",
                required: true,
            }),
            fld("pattern", t("Pattern (optional)"), "pr-pattern", "pnpm *", { dir: "ltr" }),
        ],
        fld(
            "label",
            t("Description / Label (optional)"),
            "pr-label",
            t("Allow workspace package tests"),
        ),
    ];
    const envRows: (FieldSpec<typeof ef> | readonly FieldSpec<typeof ef>[])[] = [
        [
            instances.length > 0
                ? menuFld("choice", t("DevShell Instance"), "attach-env-instance", attachOpts, {
                      ariaLabel: "Attach DevShell instance",
                      onValue: (v) => {
                          patchEf({ choice: v, browseOpen: false, browseResult: undefined });
                          browseAction.clear();
                      },
                  })
                : fld("custom", t("DevShell Instance"), "attach-env-instance", "gpu-worker-1", {
                      dir: "ltr",
                  }),
            instances.length > 0 &&
                useCustom &&
                fld(
                    "custom",
                    t("Custom Instance Name"),
                    "attach-env-custom-instance",
                    "gpu-worker-1",
                    {
                        dir: "ltr",
                        onValue: (v) =>
                            patchEf({ custom: v, browseOpen: false, browseResult: undefined }),
                    },
                ),
            {
                key: "attach-ws",
                render: (
                    <FieldRow
                        label={t("Remote Workspace Path (optional)")}
                        htmlFor="attach-env-workspace"
                    >
                        <div className="attached-env-path-input-row">
                            <Input
                                id="attach-env-workspace"
                                size="sm"
                                dir="ltr"
                                placeholder={
                                    instByName.get(resolved)?.homeDirectory ??
                                    t("Default (remote home)")
                                }
                                value={ef.workspace}
                                onChange={(e) => patchEf({ workspace: e.target.value })}
                            />
                            <Btn
                                size="sm"
                                disabled={saving || browseAction.busy || !resolved}
                                icon={<Ic.FolderIcon size={12} />}
                                onClick={() => browseRemote(ef.workspace.trim() || undefined)}
                            >
                                {browseAction.busy ? t("Loading…") : t("Browse")}
                            </Btn>
                        </div>
                    </FieldRow>
                ),
            },
            fld("label", t("Label (optional)"), "attach-env-label", t("GPU build node")),
        ],
    ];

    return (
        <div className="settings-stack" data-testid="project-permissions-panel">
            <section id="project-approval-rules" className="settings-group">
                <div>
                    <h3 className="settings-section-title">
                        {t("Permission Rules ({count})", { count: rules.length })}
                    </h3>
                    <div className="settings-section-sub">
                        {t(
                            "Persistent allow and deny rules applied to tool calls in this project. Deny rules always take precedence.",
                        )}
                    </div>
                </div>
                <form className="settings-card settings-form" onSubmit={addRule}>
                    <FieldGrid
                        draft={rf}
                        patch={patchRf}
                        rowClass="permission-rule-form-grid"
                        rows={ruleRows}
                    />
                    <div className="settings-form-actions">
                        <span className="settings-muted">
                            {t("Supports glob wildcards (`*` and `?`) on tool name and pattern.")}
                        </span>
                        <Btn
                            variant="primary"
                            type="submit"
                            disabled={saving || !rf.toolName.trim()}
                            icon={<Ic.PlusIcon size={12} />}
                        >
                            {t("Add Rule")}
                        </Btn>
                    </div>
                </form>
                {rules.length === 0 ? (
                    <div className="settings-card settings-muted">
                        <div className="settings-card-left">
                            <Ic.ShieldIcon size={14} />
                            <span>{t("No project permission rules configured yet.")}</span>
                        </div>
                    </div>
                ) : (
                    <div className="permission-rules-table">
                        {rules.map((r) => (
                            <div key={r.id} className="permission-rule-row">
                                <Tag variant={r.action === "allow" ? "emerald" : "rose"}>
                                    {r.action === "allow" ? t("Allow") : t("Deny")}
                                </Tag>
                                <div className="permission-rule-main">
                                    <div className="permission-rule-tool">
                                        <code className="mono" dir="ltr">
                                            {r.toolName}
                                        </code>
                                        {r.pattern && (
                                            <code
                                                className="permission-rule-pattern mono"
                                                dir="ltr"
                                            >
                                                {r.pattern}
                                            </code>
                                        )}
                                    </div>
                                    <div className="permission-rule-sub">
                                        {r.label ?? t("Custom rule")}
                                        {r.createdAt
                                            ? ` · ${Fmt.formatRelativeTime(r.createdAt)}`
                                            : ""}
                                    </div>
                                </div>
                                <Btn
                                    disabled={saving}
                                    aria-label={`Revoke rule ${r.toolName}`}
                                    icon={<Ic.TrashIcon size={12} />}
                                    onClick={() => {
                                        const next = rules.filter((x) => x.id !== r.id);
                                        void saveList(
                                            rules,
                                            next,
                                            p.setRules,
                                            {
                                                projectId: project.id,
                                                approvalRules: next.length ? next : null,
                                            },
                                            t("Permission rule revoked"),
                                        );
                                    }}
                                >
                                    {t("Revoke")}
                                </Btn>
                            </div>
                        ))}
                    </div>
                )}
            </section>

            <section id="project-attached-envs" className="settings-group">
                <div className="settings-card-row">
                    <div>
                        <h3 className="settings-section-title">
                            {t("Attached Environments ({count})", { count: attached.length })}
                        </h3>
                        <div className="settings-section-sub">
                            {t(
                                "Attach remote DevShell worker instances and optional preset workspaces.",
                            )}
                        </div>
                    </div>
                    {attached.length > 0 && (
                        <Btn
                            disabled={saving}
                            onClick={() =>
                                void saveList(
                                    attached,
                                    [],
                                    p.setAttached,
                                    {
                                        projectId: project.id,
                                        attachedEnvironments: null,
                                        allowedInstances: null,
                                    },
                                    t("Attached environments cleared"),
                                )
                            }
                        >
                            {t("Clear all")}
                        </Btn>
                    )}
                </div>
                <div className="attached-env-list">
                    <div className="attached-env-row attached-env-row--primary">
                        <div className="attached-env-main">
                            <div className="attached-env-head">
                                <Dot status={primStatus} />
                                <span className="attached-env-instance mono" dir="ltr">
                                    {project.target.instance}
                                </span>
                                <Tag variant="blue">{t("Primary")}</Tag>
                            </div>
                            <div className="attached-env-path mono" dir="ltr">
                                {project.target.path}
                            </div>
                        </div>
                        <span className="settings-muted">{t("Immutable")}</span>
                    </div>
                    {attached.map((env, idx) => {
                        const info = instByName.get(env.instance);
                        return (
                            <div
                                key={`${env.instance}:${env.workspace ?? ""}:${idx}`}
                                className="attached-env-row"
                            >
                                <div className="attached-env-main">
                                    <div className="attached-env-head">
                                        <Dot
                                            status={
                                                !info ? "idle" : info.ready ? "completed" : "failed"
                                            }
                                        />
                                        <span className="attached-env-instance mono" dir="ltr">
                                            {env.instance}
                                        </span>
                                        {env.label && <Tag>{env.label}</Tag>}
                                        {!info ? (
                                            <Tag variant="amber">{t("offline")}</Tag>
                                        ) : !info.ready ? (
                                            <Tag variant="rose">{t("unavailable")}</Tag>
                                        ) : null}
                                    </div>
                                    <div
                                        className={`attached-env-path${env.workspace ? " mono" : ""}`}
                                        dir={env.workspace ? "ltr" : undefined}
                                    >
                                        {env.workspace || t("Default (remote home)")}
                                    </div>
                                </div>
                                <Btn
                                    disabled={saving}
                                    aria-label={`Remove attached environment ${env.instance}`}
                                    icon={<Ic.TrashIcon size={12} />}
                                    onClick={() => {
                                        const next = attached.filter((_, i) => i !== idx);
                                        const extra =
                                            !next.length && project.allowedInstances?.length
                                                ? { allowedInstances: null }
                                                : {};
                                        void saveList(
                                            attached,
                                            next,
                                            p.setAttached,
                                            {
                                                projectId: project.id,
                                                attachedEnvironments: next.length ? next : null,
                                                ...extra,
                                            },
                                            t("Environment removed"),
                                        );
                                    }}
                                >
                                    {t("Remove")}
                                </Btn>
                            </div>
                        );
                    })}
                </div>
                <form className="settings-card settings-form" onSubmit={attachEnv}>
                    <FieldGrid
                        draft={ef}
                        patch={patchEf}
                        rowClass="attached-env-form-grid"
                        rows={envRows}
                    />
                    {ef.browseOpen && (
                        <div className="attached-env-browser">
                            <div className="attached-env-browser-head">
                                <div className="attached-env-browser-path mono" dir="ltr">
                                    <Ic.ServerIcon size={12} />
                                    <span>
                                        {resolved}:{br?.path ?? (ef.workspace || "~")}
                                    </span>
                                </div>
                                <div className="settings-card-actions">
                                    {br?.parentPath && (
                                        <Btn
                                            icon={<Ic.ChevronUpIcon size={12} />}
                                            onClick={() => browseRemote(br.parentPath)}
                                        >
                                            {t("Up")}
                                        </Btn>
                                    )}
                                    {br?.path && (
                                        <Btn
                                            onClick={() =>
                                                patchEf({ workspace: br.path, browseOpen: false })
                                            }
                                        >
                                            {t("Use folder")}
                                        </Btn>
                                    )}
                                    <IconBtn
                                        label={t("Close directory browser")}
                                        onClick={() => patchEf({ browseOpen: false })}
                                    >
                                        <Ic.XIcon size={12} />
                                    </IconBtn>
                                </div>
                            </div>
                            {browseAction.error ? (
                                <div className="form-error">{browseAction.error}</div>
                            ) : browseAction.busy ? (
                                <div className="settings-muted">
                                    {t("Browsing remote directories…")}
                                </div>
                            ) : br ? (
                                <div className="attached-env-browser-list">
                                    {br.entries
                                        .filter((d) => d.kind === "directory")
                                        .slice(0, 40)
                                        .map((d) => (
                                            <button
                                                key={d.path}
                                                type="button"
                                                className="attached-env-browser-item"
                                                onClick={() => {
                                                    patchEf({ workspace: d.path });
                                                    browseRemote(d.path);
                                                }}
                                            >
                                                <Ic.FolderIcon size={12} />
                                                <span className="mono" dir="ltr">
                                                    {d.name}
                                                </span>
                                            </button>
                                        ))}
                                </div>
                            ) : null}
                        </div>
                    )}
                    <div className="settings-form-actions">
                        <span className="settings-muted">
                            {t(
                                "Leave workspace blank to use the remote instance's default home directory.",
                            )}
                        </span>
                        <Btn
                            variant="primary"
                            type="submit"
                            disabled={saving || !resolved}
                            icon={<Ic.PlusIcon size={12} />}
                        >
                            {t("Attach")}
                        </Btn>
                    </div>
                </form>
            </section>
        </div>
    );
}

export function ProjectSettingsEditor(p: ProjectSettingsEditorProps) {
    const { t } = useI18n();
    const {
        client,
        onSafe,
        project,
        activeSection = "general",
        drivers,
        instances,
        memories,
        onRunScript,
        onDeleted,
    } = p;
    const [gen, patchGen, resetGen] = useDraftState(() => makeGen(project));
    const [instructions, setInstructions] = useState(project.instructions ?? "");
    const [instrMode, setInstrMode] = useState<"structured" | "raw">(() => {
        const raw = project.instructions ?? "";
        return raw.trim() && parseStructuredInstructions(raw).supported ? "structured" : "raw";
    });
    const [structuredDraft, setStructuredDraft] = useState<StructuredInstructions>(
        () => parseStructuredInstructions(project.instructions ?? "").sections,
    );
    const [workspaceFiles, setWorkspaceFiles] = useState<
        readonly { readonly filename: string; readonly chars: number; readonly preview: string }[]
    >([]);
    const [attached, setAttached] = useState<C.ProjectAttachedEnvironment[]>(() =>
        deriveAttached(project),
    );
    const [rules, setRules] = useState<C.PermissionRule[]>(() => [
        ...(project.approvalRules ?? []),
    ]);
    const [scripts, setScripts] = useState<C.ProjectScriptRecord[]>(() => [
        ...(project.scripts ?? []),
    ]);
    const [scriptForm, patchScriptForm, resetScriptForm] = useDraftState({ name: "", command: "" });
    const action = useAsyncAction();
    const [generalDirty, setGeneralDirty] = useState(false);
    const [instrDirty, setInstrDirty] = useState(false);
    const refs = useRef({ id: project.id, genDirty: false, instrDirty: false, saving: false });
    refs.current.saving = action.busy;

    const editGen = (u: Partial<GenDraft>) => {
        refs.current.genDirty = true;
        setGeneralDirty(true);
        action.setHint(undefined);
        patchGen(u);
    };
    const syncGen = (pr: C.ProjectRecord) => {
        resetGen(makeGen(pr));
        refs.current.genDirty = false;
        setGeneralDirty(false);
    };
    const syncInstructionsDraft = (raw: string, resetMode = false) => {
        const parsed = parseStructuredInstructions(raw);
        setInstructions(raw);
        setStructuredDraft(parsed.sections);
        if (resetMode) {
            setInstrMode(raw.trim() && parsed.supported ? "structured" : "raw");
        } else if (raw.trim() && !parsed.supported) {
            setInstrMode("raw");
        }
        refs.current.instrDirty = false;
        setInstrDirty(false);
    };

    useEffect(() => {
        if (refs.current.id !== project.id) {
            refs.current.id = project.id;
            syncGen(project);
            syncInstructionsDraft(project.instructions ?? "", true);
            setAttached(deriveAttached(project));
            setRules([...(project.approvalRules ?? [])]);
            setScripts([...(project.scripts ?? [])]);
            resetScriptForm();
            action.clear();
            return;
        }
        if (!refs.current.genDirty) syncGen(project);
        if (!refs.current.instrDirty) syncInstructionsDraft(project.instructions ?? "");
        if (!refs.current.saving) {
            setAttached(deriveAttached(project));
            setRules([...(project.approvalRules ?? [])]);
            setScripts([...(project.scripts ?? [])]);
        }
    }, [project]);

    const previewDriverId =
        project.defaultDriverInstanceId ??
        drivers.find((d) => d.config.enabled)?.config.id ??
        drivers[0]?.config.id;
    useEffect(() => {
        if (activeSection !== "instructions" || !previewDriverId) return;
        let cancelled = false;
        void client
            .getPromptPreview(previewDriverId, project.id)
            .then((res) => {
                if (!cancelled && res && Array.isArray(res.workspaceFiles)) {
                    setWorkspaceFiles(res.workspaceFiles);
                } else if (!cancelled) {
                    setWorkspaceFiles([]);
                }
            })
            .catch(() => {
                if (!cancelled) setWorkspaceFiles([]);
            });
        return () => {
            cancelled = true;
        };
    }, [activeSection, client, previewDriverId, project.id]);

    const runAction = async (fn: () => Promise<unknown>, successHint?: string) =>
        (await action.run(
            async () => {
                await fn();
                return true;
            },
            { successHint },
        )) === true;

    const saveList: SaveListFn = async (prev, next, setter, payload, hint) => {
        setter(next);
        const ok = await runAction(() => client.updateProject(payload), hint);
        if (!ok) setter(prev);
        return ok;
    };

    const effDriver = useMemo(
        () =>
            (gen.defaultDriverId
                ? drivers.find((d) => d.config.id === gen.defaultDriverId)
                : undefined) ??
            drivers.find((d) => d.config.enabled) ??
            drivers[0],
        [gen.defaultDriverId, drivers],
    );
    const models = useMemo(() => collectDriverModels(effDriver), [effDriver]);
    const modelOpts = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: t("Inherit driver default") },
            ...models.map((m) => ({
                value: m.id,
                label: m.label ?? m.id,
                description:
                    [
                        m.contextWindow ? `${Fmt.formatCompactNumber(m.contextWindow)} ctx` : "",
                        m.supportsVision ? "Vision" : "",
                    ]
                        .filter(Boolean)
                        .join(" · ") || undefined,
            })),
        ],
        [models, t],
    );
    const instOpts = useMemo(
        () => buildInstanceMenuOptions(instances, { current: gen.instance }),
        [instances, gen.instance, t],
    );
    const driverOpts = useMemo(() => buildDriverMenuOptions(drivers), [drivers, t]);
    const projApprovalOpts = useMemo(() => translateOpts(PROJ_APPROVAL_OPTS, t), [t]);
    const projExecOpts = useMemo(() => translateOpts(PROJ_EXEC_OPTS, t), [t]);
    const projReasoningOpts = useMemo(() => translateOpts(PROJ_REASONING_OPTS, t), [t]);

    const saveGeneral = async (e: FormEvent) => {
        e.preventDefault();
        if (!gen.name.trim() || !gen.path.trim())
            return action.setError(t("Project name and workspace path are required."));
        const ok = await runAction(
            () =>
                client.updateProject({
                    projectId: project.id,
                    name: gen.name.trim(),
                    target: { instance: gen.instance.trim() || "local", path: gen.path.trim() },
                    defaultDriverInstanceId: gen.defaultDriverId || null,
                    defaultModel: gen.defaultModel.trim() || null,
                    defaultApprovalProfile: gen.defaultApprovalProfile || null,
                    defaultExecutionMode: gen.defaultExecutionMode || null,
                    defaultReasoningEffort: gen.defaultReasoningEffort || null,
                    gitWorktreeDefault: gen.gitWorktreeDefault,
                    worktreeBaseRef: gen.worktreeBaseRef.trim() || null,
                }),
            t("Project settings saved"),
        );
        if (ok) {
            refs.current.genDirty = false;
            setGeneralDirty(false);
        }
    };

    const saveInstructions = (e: FormEvent) => {
        e.preventDefault();
        void runAction(
            () =>
                client.updateProject({
                    projectId: project.id,
                    instructions: instructions.trim() ? instructions : null,
                }),
            t("Instructions saved"),
        ).then((ok) => {
            if (ok) {
                refs.current.instrDirty = false;
                setInstrDirty(false);
            }
        });
    };

    const addScript = (e: FormEvent) => {
        e.preventDefault();
        if (!scriptForm.name.trim() || !scriptForm.command.trim()) return;
        const next = [
            ...scripts,
            {
                id: `scr-${Date.now().toString(36)}`,
                name: scriptForm.name.trim(),
                command: scriptForm.command.trim(),
            },
        ];
        void saveList(
            scripts,
            next,
            setScripts,
            { projectId: project.id, scripts: next },
            t("Script added"),
        ).then((ok) => ok && resetScriptForm());
    };

    const modelPicker = (
        <FieldRow label={t("Default Model")} htmlFor="ps-model">
            <div className="model-input-combo">
                <Input
                    id="ps-model"
                    size="sm"
                    dir="ltr"
                    placeholder={
                        models[0]?.id ?? effDriver?.config.model ?? t("Inherit driver default")
                    }
                    value={gen.defaultModel}
                    onChange={(e) => editGen({ defaultModel: e.target.value })}
                />
                {models.length > 6 ? (
                    <PopoverMenu
                        ariaLabel="Pick model from driver"
                        value={gen.defaultModel}
                        options={modelOpts}
                        placeholder={t("Pick discovered model...")}
                        searchable
                        onChange={(v) => editGen({ defaultModel: v })}
                    />
                ) : models.length > 0 ? (
                    <div className="model-quick-chips">
                        {models.map((m) => (
                            <button
                                key={m.id}
                                type="button"
                                className={`model-quick-chip${gen.defaultModel === m.id ? " model-quick-chip--active" : ""}`}
                                onClick={() => editGen({ defaultModel: m.id })}
                            >
                                <span className="model-quick-chip-label">{m.label ?? m.id}</span>
                                {m.contextWindow !== undefined && (
                                    <span className="tabular-nums">
                                        {Fmt.formatCompactNumber(m.contextWindow)}
                                    </span>
                                )}
                            </button>
                        ))}
                    </div>
                ) : null}
            </div>
        </FieldRow>
    );

    const idRows: (FieldSpec<GenDraft> | readonly FieldSpec<GenDraft>[])[] = [
        [
            fld("name", t("Project Name"), "ps-name", undefined, { required: true }),
            menuFld("instance", t("Target DevShell Instance"), "ps-instance", instOpts),
        ],
        fld("path", t("Workspace Path"), "ps-path", undefined, { dir: "ltr", required: true }),
    ];
    const runtimeRows: (FieldSpec<GenDraft> | readonly FieldSpec<GenDraft>[])[] = [
        [
            menuFld("defaultDriverId", t("Default Driver"), "ps-driver", driverOpts),
            { key: "ps-model", render: modelPicker },
        ],
        [
            menuFld(
                "defaultApprovalProfile",
                t("Default Approval Profile"),
                "ps-approval",
                projApprovalOpts,
                { wrapperId: "project-approval-profile" },
            ),
            menuFld(
                "defaultExecutionMode",
                t("Default Execution Mode"),
                "ps-exec-mode",
                projExecOpts,
                { wrapperId: "project-execution-mode" },
            ),
        ],
        menuFld(
            "defaultReasoningEffort",
            t("Default Reasoning Effort"),
            "ps-reasoning-effort",
            projReasoningOpts,
            { wrapperId: "project-reasoning-effort" },
        ),
    ];

    const name = gen.name || project.name;
    return (
        <div className="project-settings-editor">
            <div className="project-settings-hero">
                <Monogram name={name} lg />
                <div className="project-settings-hero-copy">
                    <div className="project-settings-hero-name">{name}</div>
                    <div
                        className="project-settings-hero-sub mono"
                        dir="ltr"
                        title={`${gen.instance}:${gen.path}`}
                    >
                        {gen.instance}:{gen.path}
                    </div>
                </div>
                {action.hint && <Tag variant="emerald">{action.hint}</Tag>}
            </div>
            {action.error && (
                <div className="form-error" role="alert">
                    {action.error}
                </div>
            )}
            {activeSection === "general" && (
                <form className="settings-form" onSubmit={(e) => void saveGeneral(e)}>
                    <div id="project-identity" className="settings-card">
                        <FieldGrid draft={gen} patch={editGen} rows={idRows} />
                    </div>
                    <div id="project-default-model" className="settings-card">
                        <FieldGrid draft={gen} patch={editGen} rows={runtimeRows} />
                    </div>
                    <div id="project-worktree" className="settings-card">
                        <Switch
                            checked={gen.gitWorktreeDefault}
                            onChange={(v) => editGen({ gitWorktreeDefault: v })}
                            label={t("Default new sessions to isolated Git worktrees")}
                            description={t(
                                "Automatically create a dedicated worktree branch per session.",
                            )}
                        />
                        {gen.gitWorktreeDefault && (
                            <FieldRow
                                label={t("Base Branch / Ref")}
                                htmlFor="ps-base-ref"
                                className="mt-10"
                            >
                                <Input
                                    id="ps-base-ref"
                                    size="sm"
                                    dir="ltr"
                                    placeholder="main"
                                    value={gen.worktreeBaseRef}
                                    onChange={(e) => editGen({ worktreeBaseRef: e.target.value })}
                                />
                            </FieldRow>
                        )}
                    </div>
                    <div className="settings-form-actions">
                        <span className="settings-muted">
                            {gen.defaultApprovalProfile
                                ? Fmt.formatApprovalProfileLabel(gen.defaultApprovalProfile)
                                : t("Inherit")}
                            {" · "}
                            {gen.defaultExecutionMode
                                ? Fmt.formatExecutionModeLabel(gen.defaultExecutionMode, "long")
                                : t("Inherit")}
                            {gen.defaultReasoningEffort
                                ? ` · ${Fmt.formatReasoningEffortLabel(gen.defaultReasoningEffort)}`
                                : ""}
                        </span>
                        <div className="settings-card-actions">
                            {generalDirty && (
                                <Btn
                                    size="sm"
                                    disabled={action.busy}
                                    onClick={() => syncGen(project)}
                                >
                                    {t("Reset")}
                                </Btn>
                            )}
                            <Btn variant="primary" size="sm" type="submit" disabled={action.busy}>
                                {action.busy ? t("Saving...") : t("Save Project Settings")}
                            </Btn>
                        </div>
                    </div>
                </form>
            )}
            {activeSection === "instructions" &&
                (() => {
                    const parsedInstr = parseStructuredInstructions(instructions);
                    const updateRawInstructions = (next: string) => {
                        refs.current.instrDirty = true;
                        setInstrDirty(true);
                        action.setHint(undefined);
                        setInstructions(next);
                    };
                    const updateStructuredSection = (key: StructuredSectionKey, value: string) => {
                        const nextSections = { ...structuredDraft, [key]: value };
                        setStructuredDraft(nextSections);
                        updateRawInstructions(composeStructuredInstructions(nextSections));
                    };
                    return (
                        <form
                            id="project-instructions"
                            className="settings-form"
                            onSubmit={saveInstructions}
                        >
                            {workspaceFiles.length > 0 && (
                                <div
                                    className="prompt-workspace-files-banner"
                                    data-testid="project-workspace-files-banner"
                                >
                                    <div className="settings-card-left">
                                        <Ic.FileIcon size={13} />
                                        <span>
                                            {t(
                                                "Auto-discovered from repo — no need to duplicate here",
                                            )}
                                        </span>
                                    </div>
                                    <div className="prompt-workspace-file-chips">
                                        {workspaceFiles.map((f) => (
                                            <Tag key={f.filename} variant="emerald" mono>
                                                {`${f.filename} · ${Fmt.formatCompactNumber(f.chars)} chars`}
                                            </Tag>
                                        ))}
                                    </div>
                                </div>
                            )}
                            <div className="instructions-mode-bar">
                                <div className="instructions-starter-row">
                                    {STARTER_RULES.map(([label, snippet]) => (
                                        <button
                                            key={label}
                                            type="button"
                                            className="starter-rule-chip"
                                            onClick={() => {
                                                if (instrMode === "structured") {
                                                    const cur = structuredDraft.rules;
                                                    updateStructuredSection(
                                                        "rules",
                                                        cur.trim()
                                                            ? `${cur.trimEnd()}\n${snippet}`
                                                            : snippet,
                                                    );
                                                } else {
                                                    updateRawInstructions(
                                                        instructions.trim()
                                                            ? `${instructions.trimEnd()}\n${snippet}`
                                                            : snippet,
                                                    );
                                                }
                                            }}
                                        >
                                            <Ic.PlusIcon size={11} />
                                            <span>{t(label)}</span>
                                        </button>
                                    ))}
                                </div>
                                <div
                                    className="settings-segmented"
                                    role="group"
                                    aria-label={t("Instructions editor mode")}
                                >
                                    <button
                                        type="button"
                                        aria-pressed={instrMode === "structured"}
                                        disabled={!parsedInstr.supported}
                                        title={
                                            !parsedInstr.supported
                                                ? t(
                                                      "Custom freeform Markdown detected — edit in Raw Markdown mode",
                                                  )
                                                : undefined
                                        }
                                        className={`settings-segmented-btn${instrMode === "structured" ? " settings-segmented-btn--active" : ""}`}
                                        onClick={() => {
                                            const parsed =
                                                parseStructuredInstructions(instructions);
                                            if (parsed.supported) {
                                                setStructuredDraft(parsed.sections);
                                                setInstrMode("structured");
                                            }
                                        }}
                                    >
                                        {t("Structured")}
                                    </button>
                                    <button
                                        type="button"
                                        aria-pressed={instrMode === "raw"}
                                        className={`settings-segmented-btn${instrMode === "raw" ? " settings-segmented-btn--active" : ""}`}
                                        onClick={() => setInstrMode("raw")}
                                    >
                                        {t("Raw Markdown")}
                                    </button>
                                </div>
                            </div>
                            {instrMode === "structured" ? (
                                <div
                                    className="instructions-structured-grid"
                                    data-testid="project-instructions-structured"
                                >
                                    {STRUCTURED_SECTIONS.map((sec) => (
                                        <FieldRow
                                            key={sec.key}
                                            label={t(sec.label)}
                                            htmlFor={`ps-instr-${sec.key}`}
                                        >
                                            <Textarea
                                                id={`ps-instr-${sec.key}`}
                                                rows={4}
                                                placeholder={t(sec.placeholder)}
                                                value={structuredDraft[sec.key]}
                                                onChange={(e) =>
                                                    updateStructuredSection(sec.key, e.target.value)
                                                }
                                            />
                                        </FieldRow>
                                    ))}
                                </div>
                            ) : (
                                <FieldRow
                                    label={t("Project System Instructions (Markdown)")}
                                    htmlFor="ps-instructions"
                                >
                                    <Textarea
                                        id="ps-instructions"
                                        rows={11}
                                        placeholder={t(
                                            "Repository coding rules, architecture notes, test commands...",
                                        )}
                                        value={instructions}
                                        onChange={(e) => updateRawInstructions(e.target.value)}
                                    />
                                </FieldRow>
                            )}
                            <div className="settings-form-actions">
                                <span className="settings-muted mono tabular-nums">
                                    {t("{chars} chars · ~{tokens} tokens", {
                                        chars: instructions.length,
                                        tokens: Math.ceil(instructions.length / 4),
                                    })}
                                </span>
                                <div className="settings-card-actions">
                                    {instrDirty && (
                                        <Btn
                                            size="sm"
                                            disabled={action.busy}
                                            onClick={() =>
                                                syncInstructionsDraft(project.instructions ?? "")
                                            }
                                        >
                                            {t("Reset")}
                                        </Btn>
                                    )}
                                    <Btn
                                        variant="primary"
                                        size="sm"
                                        type="submit"
                                        disabled={action.busy}
                                    >
                                        {action.busy ? t("Saving...") : t("Save Instructions")}
                                    </Btn>
                                </div>
                            </div>
                        </form>
                    );
                })()}
            {activeSection === "memory" && (
                <MemoryManager
                    id="project-memory-section"
                    testId="project-memory-panel"
                    memories={memories}
                    fixedProject={project}
                    onUpsertMemory={async (i) => {
                        await client.upsertMemory(i);
                    }}
                    onDeleteMemory={(id) => onSafe(client.deleteMemory(id))}
                    onFeedback={(hint, err) => {
                        action.setHint(hint);
                        action.setError(err);
                    }}
                />
            )}
            {activeSection === "permissions" && (
                <PermissionsSection
                    key={project.id}
                    client={client}
                    project={project}
                    instances={instances}
                    rules={rules}
                    setRules={setRules}
                    attached={attached}
                    setAttached={setAttached}
                    saving={action.busy}
                    saveList={saveList}
                    setError={action.setError}
                />
            )}
            {activeSection === "automation" && (
                <div className="settings-stack" data-testid="project-automation-panel">
                    <section id="project-scripts" className="settings-group">
                        <h4 className="settings-subhead">
                            {t("Project Scripts ({count})", { count: scripts.length })}
                        </h4>
                        <form className="script-add-form" onSubmit={addScript}>
                            <Input
                                size="sm"
                                aria-label={t("Script name")}
                                placeholder="Test"
                                value={scriptForm.name}
                                onChange={(e) => patchScriptForm({ name: e.target.value })}
                            />
                            <Input
                                size="sm"
                                dir="ltr"
                                aria-label={t("Script command")}
                                placeholder="pnpm test"
                                value={scriptForm.command}
                                onChange={(e) => patchScriptForm({ command: e.target.value })}
                            />
                            <Btn
                                size="sm"
                                type="submit"
                                disabled={
                                    action.busy ||
                                    !scriptForm.name.trim() ||
                                    !scriptForm.command.trim()
                                }
                                icon={<Ic.PlusIcon size={12} />}
                            >
                                {t("Add")}
                            </Btn>
                        </form>
                        {scripts.length > 0 && (
                            <div className="settings-list">
                                {scripts.map((s) => (
                                    <div key={s.id} className="settings-card">
                                        <div className="settings-card-row">
                                            <div className="settings-card-left">
                                                <Ic.TerminalIcon size={13} />
                                                <span className="settings-card-name">{s.name}</span>
                                                <code className="mono settings-muted" dir="ltr">
                                                    {s.command}
                                                </code>
                                            </div>
                                            <div className="settings-card-actions">
                                                {onRunScript && (
                                                    <Btn
                                                        icon={<Ic.PlayIcon size={10} />}
                                                        onClick={() => onRunScript(s)}
                                                    >
                                                        {t("Run")}
                                                    </Btn>
                                                )}
                                                <IconBtn
                                                    label={`Delete script ${s.name}`}
                                                    onClick={() => {
                                                        const next = scripts.filter(
                                                            (x) => x.id !== s.id,
                                                        );
                                                        void saveList(
                                                            scripts,
                                                            next,
                                                            setScripts,
                                                            {
                                                                projectId: project.id,
                                                                scripts: next,
                                                            },
                                                            t("Script removed"),
                                                        );
                                                    }}
                                                >
                                                    <Ic.TrashIcon size={12} />
                                                </IconBtn>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>
                </div>
            )}
            {activeSection === "danger" && (
                <div
                    id="project-danger-zone"
                    className="danger-zone-card"
                    data-testid="project-danger-panel"
                >
                    <h3 className="danger-zone-card-title">{t("Remove Project")}</h3>
                    <div className="danger-zone-card-row">
                        <span className="settings-muted">
                            Remove <strong>{project.name}</strong> from DevShell Harness. Local
                            repository files and Git history on disk are never deleted.
                        </span>
                        <ConfirmButton
                            label={t("Delete Project")}
                            confirmLabel={
                                action.busy ? t("Deleting...") : t("Confirm Delete Project")
                            }
                            variant="danger"
                            disabled={action.busy}
                            icon={<Ic.TrashIcon size={12} />}
                            onConfirm={() =>
                                runAction(async () => {
                                    await onSafe(client.deleteProject(project.id));
                                    onDeleted?.();
                                })
                            }
                        />
                    </div>
                </div>
            )}
        </div>
    );
}
