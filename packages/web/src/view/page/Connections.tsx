import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { generateOAuth2ApprovalToken } from "@portable-devshell/shared";
import type {
    ConfigDraft,
    ConfigInstancePatch,
    ConfigMcpPatch,
    ConfigView,
    ConfigWebPatch,
    JsonValue,
    AuthStatus,
    OAuthApprovalRequest,
} from "@portable-devshell/shared";

import { useDomainSnapshot, useWebDomains } from "../../app/domain/Context.js";
import { copyToClipboard } from "../../app/Clipboard.js";
import { useUnsavedChangesGuard } from "../../app/UnsavedChanges.js";
import type { WebStore } from "../../state/Store.js";
import { ListInput } from "../component/ListInput.js";
import { ConfirmationDialog } from "../component/Confirm.js";
import { ReverseMigrationPanel } from "../component/ReverseMigrationPanel.js";
import { useNow } from "../Clock.js";
import { formatDuration } from "../Presentation.js";
import {
    normalizeMcpModelOutput,
    stripViewOnlyInstanceFields,
    updateMcpModelOutput,
} from "./ConfigDraft.js";

interface ConnectionDrafts {
    instanceMcp: ConfigInstancePatch["mcp"];
    mcp: ConfigMcpPatch;
    web: ConfigWebPatch;
}

export function Connections({
    disabled,
    instance,
    store,
}: {
    disabled: boolean;
    instance?: string;
    store: WebStore;
}) {
    const now = useNow(10_000);
    const domains = useWebDomains();
    const config = useDomainSnapshot(domains.config);
    const instancesState = useDomainSnapshot(domains.instances);
    const overviewState = useDomainSnapshot(domains.overview);
    const mcp = useDomainSnapshot(domains.mcp);
    const server = useDomainSnapshot(domains.server);
    const configView = config.view;
    const instances = useMemo(() => configInstances(configView), [configView]);
    const selectedName =
        instance !== undefined &&
        instances.some((entry) => entry.name === instance)
            ? instance
            : undefined;
    const missingInstance =
        instance !== undefined && selectedName === undefined;
    const selectedSecurity = asRecord(instances.find((entry) => entry.name === selectedName)?.security);
    const statelessBlocked = (selectedSecurity?.effectiveMode ?? selectedSecurity?.mode) === "workspace";
    const base = useMemo(
        () => connectionDrafts(configView, selectedName),
        [configView, selectedName],
    );
    const baseText = JSON.stringify(base);
    const [editor, setEditor] = useState({ baseline: baseText, drafts: base });
    const drafts = editor.drafts;
    function setDrafts(value: ConnectionDrafts | ((current: ConnectionDrafts) => ConnectionDrafts)): void {
        setEditor((current) => ({ ...current, drafts: typeof value === "function" ? value(current.drafts) : value }));
    }
    const [saving, setSaving] = useState(false);
    const working = useRef(false);
    const operations = useSyncExternalStore(store.subscribe, () => store.state.operations, () => store.state.operations);
    const [feedback, setFeedback] = useState<{
        kind: "error" | "success";
        text: string;
    }>();
    const [enrollment, setEnrollment] = useState<string>();
    const [copyFeedback, setCopyFeedback] = useState<string>();
    const [copiedEndpoint, setCopiedEndpoint] = useState<"local" | "public">();
    const [approvalToken, setApprovalToken] = useState<string>();
    const [confirm, setConfirm] = useState<"revoke">();
    const [restartingControl, setRestartingControl] = useState(false);
    const [globalMcpOpen, setGlobalMcpOpen] = useState(selectedName === undefined);
    const [globalWebOpen, setGlobalWebOpen] = useState(selectedName === undefined);
    const [additionalBaseUrlsText, setAdditionalBaseUrlsText] = useState(() =>
        Array.isArray(base.mcp.additionalBaseUrls)
            ? base.mcp.additionalBaseUrls.join(", ")
            : "",
    );

    useEffect(() => {
        setEditor({ baseline: baseText, drafts: base });
        setAdditionalBaseUrlsText(
            Array.isArray(base.mcp.additionalBaseUrls)
                ? base.mcp.additionalBaseUrls.join(", ")
                : "",
        );
        setFeedback(undefined);
        setEnrollment(undefined);
        setCopyFeedback(undefined);
    }, [selectedName]);
    useEffect(() => {
        setEditor((current) => {
            if (JSON.stringify(current.drafts) !== current.baseline) {
                return current;
            }
            setAdditionalBaseUrlsText(
                Array.isArray(base.mcp.additionalBaseUrls)
                    ? base.mcp.additionalBaseUrls.join(", ")
                    : "",
            );
            return { baseline: baseText, drafts: base };
        });
    }, [baseText]);

    const selectedEntry = instances.find(
        (entry) => entry.name === selectedName,
    );
    const snapshot =
        selectedName === undefined
            ? undefined
            : (overviewState.overview?.instances.find(
                  (entry) => entry.name === selectedName,
              )?.snapshot ??
              instancesState.instances.find(
                  (entry) => entry.name === selectedName,
              )?.snapshot);
    const dirty = JSON.stringify(drafts) !== editor.baseline;
    useUnsavedChangesGuard(dirty);
    const conflict = dirty && editor.baseline !== baseText;
    const pending = saving || operations["config:update"] !== undefined || operations["config:validate"] !== undefined;
    const interactive = server.status === "online" && !disabled && !pending;
    const mcpStatus = mcp.status;
    const oauthApproval = globalOAuthApproval(configView);
    const controlRestartRequired = configView?.restartControlRequired === true;
    const expiresText = enrollment?.split("\n").find((line) =>
        line.startsWith("Code expires: "))?.slice("Code expires: ".length);
    const expiration = expiresText === undefined ? NaN : Date.parse(expiresText);
    const expiresIn = Number.isFinite(expiration)
        ? Math.max(0, Math.ceil((expiration - now) / 1_000)) : undefined;

    if (missingInstance) {
        return (
            <section className="connections-page instance-subview">
                <h3>Connections</h3>
                <p className="empty">
                    No connection configuration is available for {instance}.
                </p>
            </section>
        );
    }

    async function updateOAuthApproval(
        mode: "token" | "tui",
        rotate = false,
    ): Promise<void> {
        const token =
            mode === "token" && (rotate || !oauthApproval.tokenConfigured)
                ? generateOAuth2ApprovalToken()
                : undefined;
        const succeeded = await store.updateConfig({
            mcp: {
                oauth2:
                    mode === "tui"
                        ? { approval: "tui" }
                        : {
                              approval: "token",
                              ...(token === undefined ? {} : { token }),
                          },
            },
        });
        if (!succeeded) {
            setFeedback({
                kind: "error",
                text:
                    store.state.error ??
                    "OAuth2 approval configuration could not be saved.",
            });
            return;
        }
        setApprovalToken(token);
        setFeedback({
            kind: "success",
            text:
                mode === "tui"
                    ? "OAuth2 approval mode changed to TUI."
                    : token === undefined
                      ? "OAuth2 token approval is already configured."
                      : rotate
                        ? "OAuth2 approval token rotated."
                        : "OAuth2 token approval enabled.",
        });
    }

    async function validate(): Promise<boolean> {
        const draft = fullValidationDraft(configView, selectedName, drafts);
        const succeeded = await store.validateConfig(draft);
        setFeedback(
            succeeded
                ? {
                      kind: "success",
                      text: "Connection configuration is valid.",
                  }
                : {
                      kind: "error",
                      text:
                          store.state.error ?? "Connection validation failed.",
                  },
        );
        return succeeded;
    }

    async function save(): Promise<void> {
        if (!interactive || working.current || conflict) return;
        working.current = true;
        setSaving(true);
        try {
            if (!(await validate())) return;
            if (JSON.stringify(connectionDrafts(domains.config.state.view, selectedName)) !== baseText) {
                setFeedback({ kind: "error", text: "Connection settings changed during validation. Your draft was not saved. Cancel to load the latest settings." });
                return;
            }
            // Control merges these fields into its current config under runExclusive.
            // A locally cached view (including its revision) is not an atomic CAS.
            const baseline = JSON.parse(editor.baseline) as ConnectionDrafts;
            const instanceMcp = changedConnectionFields(baseline.instanceMcp ?? {}, drafts.instanceMcp ?? {});
            const mcp = changedConnectionFields(baseline.mcp, drafts.mcp);
            if (
                baseline.mcp.modelOutput !== undefined &&
                drafts.mcp.modelOutput === undefined
            ) {
                mcp.modelOutput = null;
            }
            if (
                baseline.mcp.additionalBaseUrls !== undefined &&
                drafts.mcp.additionalBaseUrls === undefined
            ) {
                mcp.additionalBaseUrls = null;
            }
            const web = changedConnectionFields(baseline.web, drafts.web);
            const succeeded = await store.updateConfig({
                ...(selectedName === undefined || Object.keys(instanceMcp).length === 0
                    ? {}
                    : {
                          instance: {
                              instanceName: selectedName,
                              patch: { mcp: instanceMcp },
                          },
                      }),
                ...(Object.keys(mcp).length === 0 ? {} : { mcp }),
                ...(Object.keys(web).length === 0 ? {} : { web }),
            });
            if (!succeeded) {
                setFeedback({
                    kind: "error",
                    text:
                        store.state.error ??
                        "Connection configuration could not be saved.",
                });
                return;
            }
            const savedView = domains.config.state.view;
            const savedDrafts = connectionDrafts(savedView, selectedName);
            setEditor({ baseline: JSON.stringify(savedDrafts), drafts: savedDrafts });
            setFeedback({
                kind: "success",
                text:
                    savedView?.restartControlRequired === true
                        ? "Saved. Restart Control to apply endpoint changes."
                        : "Connection configuration saved.",
            });
        } finally {
            working.current = false;
            setSaving(false);
        }
    }

    return (
        <section className="connections-page instance-subview">
            <div className="instance-subview-heading">
                <div>
                    <h3>Connections</h3>
                    <p className="hint">
                        {selectedName === undefined
                            ? "Global Control server MCP/Web endpoints, authentication, OAuth and migration settings."
                            : `Instance MCP settings for ${selectedName}, plus global Control server settings below (marked [Global]).`}
                    </p>
                </div>
            </div>

            <fieldset disabled={!interactive} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <div className="control-grid">
                <article className="card connection-status-card">
                    <h3>Saved connection configuration</h3>
                    <p className="hint">Configured addresses; runtime reachability is not verified here.</p>
                    {selectedName === undefined ? null : (
                        <p className="hint">
                            Recommended for Gemini Web and most MCP clients: append <code>/stateless</code> (absolute Worker paths without a Context).
                            OpenAI: use the bare MCP URL or append <code>/openai-session</code>.
                        </p>
                    )}
                    <dl>
                        <dt>Local MCP</dt>
                        <dd>
                            {selectedName === undefined
                                ? "Select an instance"
                                : (
                                    <>
                                        <span>{localMcpEndpoint(selectedName, base)}</span>{" "}
                                        <button
                                            onClick={() => {
                                                void copyToClipboard(localMcpEndpoint(selectedName, base)).then((ok) => {
                                                    if (ok) {
                                                        setCopiedEndpoint("local");
                                                        window.setTimeout(() => setCopiedEndpoint((current) => current === "local" ? undefined : current), 1_800);
                                                    }
                                                });
                                            }}
                                            type="button"
                                        >
                                            {copiedEndpoint === "local" ? "Copied" : "Copy"}
                                        </button>
                                    </>
                                )}
                        </dd>
                        <dt>Public MCP</dt>
                        <dd>
                            {selectedName === undefined
                                ? "Select an instance"
                                : (
                                    <>
                                        <span>{publicMcpEndpoint(base)}</span>{" "}
                                        {publicMcpEndpoint(base) === "not configured" ? null : (
                                            <button
                                                onClick={() => {
                                                    void copyToClipboard(publicMcpEndpoint(base)).then((ok) => {
                                                        if (ok) {
                                                            setCopiedEndpoint("public");
                                                            window.setTimeout(() => setCopiedEndpoint((current) => current === "public" ? undefined : current), 1_800);
                                                        }
                                                    });
                                                }}
                                                type="button"
                                            >
                                                {copiedEndpoint === "public" ? "Copied" : "Copy"}
                                            </button>
                                        )}
                                    </>
                                )}
                        </dd>
                        {Array.isArray(base.mcp.additionalBaseUrls) &&
                        base.mcp.additionalBaseUrls.length > 0 ? (
                            <>
                                <dt>Additional OAuth origins</dt>
                                <dd>{base.mcp.additionalBaseUrls.join(", ")}</dd>
                            </>
                        ) : null}
                        <dt>Web UI</dt>
                        <dd>{configView === undefined ? "unknown" : webEndpoint(base)}</dd>
                        <dt>MCP runtime</dt>
                        <dd>
                            {mcpStatus?.running === true
                                ? "running"
                                : mcpStatus === undefined ? "unknown" : "stopped"}
                        </dd>
                        <dt>Instance auth</dt>
                        <dd>
                            {selectedName === undefined
                                ? "not selected"
                                : configView === undefined ? "unknown" : String(base.instanceMcp?.auth ?? "none")}
                        </dd>
                    </dl>
                    {selectedName === undefined ? null : (
                        <details className="connection-alt-endpoints">
                            <summary>
                                Alternative client endpoints (Explicit, AGY, Stateless)
                            </summary>
                            <dl>
                                {([
                                    ["Explicit", "/explicit"],
                                    ["AGY", "/agy-session"],
                                    ["Stateless", "/stateless"],
                                ] as const).map(([label, suffix]) => (
                                    <ConnectionModeAddresses
                                        key={suffix}
                                        label={label}
                                        suffix={suffix}
                                        local={localMcpEndpoint(
                                            selectedName,
                                            base,
                                        )}
                                        publicUrl={publicMcpEndpoint(base)}
                                    />
                                ))}
                            </dl>
                        </details>
                    )}
                    {statelessBlocked ? <p className="notice">Stateless requires absolute paths, which workspace security denies.</p> : null}
                    {controlRestartRequired ? (
                        <p className="notice">
                            Saved endpoint configuration is pending a Control
                            restart.
                        </p>
                    ) : null}
                </article>

                {dirty ? (
                    <article className="card">
                        <h3>Unsaved endpoint preview</h3>
                        <p className="hint">Save and apply these settings before using these addresses.</p>
                        <dl>
                            <dt>Local MCP</dt><dd>{selectedName === undefined ? "Select an instance" : localMcpEndpoint(selectedName, drafts)}</dd>
                            <dt>Public MCP</dt><dd>{selectedName === undefined ? "Select an instance" : publicMcpEndpoint(drafts)}</dd>
                            <dt>Web UI</dt><dd>{webEndpoint(drafts)}</dd>
                        </dl>
                    </article>
                ) : null}
                {selectedName === undefined ? null : (
                    <article className="card">
                        <h3>[Instance] MCP</h3>
                        <div className="form-grid">
                            <Check
                                checked={drafts.instanceMcp?.enabled !== false}
                                label="Enabled"
                                onChange={(enabled) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        instanceMcp: {
                                            ...current.instanceMcp,
                                            enabled,
                                        },
                                    }))
                                }
                            />
                            <Field label="Path">
                                <input
                                    onChange={(event) =>
                                        setDrafts((current) => ({
                                            ...current,
                                            instanceMcp: {
                                                ...current.instanceMcp,
                                                path: event.target.value,
                                            },
                                        }))
                                    }
                                    value={String(
                                        drafts.instanceMcp?.path ??
                                            `/${selectedName}/mcp`,
                                    )}
                                />
                            </Field>
                            <AuthFields
                                auth={drafts.instanceMcp?.auth ?? "none"}
                                oauth2={drafts.instanceMcp?.oauth2}
                                onChange={(patch) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        instanceMcp: {
                                            ...current.instanceMcp,
                                            ...patch,
                                        },
                                    }))
                                }
                                token={drafts.instanceMcp?.token}
                            />
                        </div>
                    </article>
                )}

                <article
                    className={`card collapsible-card${globalMcpOpen ? "" : " is-collapsed"}`}
                >
                    <h3>[Global] MCP listener</h3>
                    <p className="hint">
                        Shared across all instances on this Control server.
                    </p>
                    <button
                        aria-expanded={globalMcpOpen}
                        className="card-collapse-toggle"
                        onClick={() => setGlobalMcpOpen((open) => !open)}
                        type="button"
                    >
                        {globalMcpOpen ? "Hide" : "Configure"}
                    </button>
                    <div className="card-collapsible-body">
                    <div className="form-grid">
                        <Check
                            checked={drafts.mcp.enabled !== false}
                            label="Enabled"
                            onChange={(enabled) =>
                                setDrafts((current) => ({
                                    ...current,
                                    mcp: { ...current.mcp, enabled },
                                }))
                            }
                        />
                        <Field label="Listen host">
                            <input
                                onChange={(event) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        mcp: {
                                            ...current.mcp,
                                            listenHost: event.target.value,
                                        },
                                    }))
                                }
                                value={String(
                                    drafts.mcp.listenHost ?? "127.0.0.1",
                                )}
                            />
                        </Field>
                        <Field label="Listen port">
                            <input
                                inputMode="numeric"
                                onChange={(event) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        mcp: {
                                            ...current.mcp,
                                            listenPort: parsePort(
                                                event.target.value,
                                            ),
                                        },
                                    }))
                                }
                                value={String(drafts.mcp.listenPort ?? 0)}
                            />
                        </Field>
                        <Field label="Public base URL">
                            <input
                                onChange={(event) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        mcp: {
                                            ...current.mcp,
                                            publicBaseUrl: event.target.value,
                                        },
                                    }))
                                }
                                value={String(drafts.mcp.publicBaseUrl ?? "")}
                            />
                        </Field>
                        <Field label="Additional base URLs (comma-separated)">
                            <input
                                onChange={(event) => {
                                    const raw = event.target.value;
                                    setAdditionalBaseUrlsText(raw);
                                    const urls = parseBaseUrlList(raw);
                                    setDrafts((current) => {
                                        const {
                                            additionalBaseUrls: _prev,
                                            ...rest
                                        } = current.mcp;
                                        return {
                                            ...current,
                                            mcp:
                                                urls === undefined
                                                    ? rest
                                                    : {
                                                          ...rest,
                                                          additionalBaseUrls:
                                                              urls,
                                                      },
                                        };
                                    });
                                }}
                                placeholder="https://devshell.tailnet.ts.net, http://10.0.0.5:17890"
                                value={additionalBaseUrlsText}
                            />
                        </Field>
                        <Field label="Model output default tokens">
                            <input
                                min={1}
                                onChange={(event) => {
                                    const parsed = parseOptionalInteger(
                                        event.target.value,
                                    );
                                    setDrafts((current) => {
                                        const next = updateMcpModelOutput(
                                            current.mcp.modelOutput ?? undefined,
                                            { defaultTokens: parsed },
                                        );
                                        const { modelOutput: _prev, ...rest } =
                                            current.mcp;
                                        return {
                                            ...current,
                                            mcp:
                                                next === undefined
                                                    ? rest
                                                    : {
                                                          ...rest,
                                                          modelOutput: next,
                                                      },
                                        };
                                    });
                                }}
                                step={1}
                                type="number"
                                value={
                                    drafts.mcp.modelOutput?.defaultTokens ?? ""
                                }
                            />
                        </Field>
                        <Field label="Model output max tokens">
                            <input
                                min={1}
                                onChange={(event) => {
                                    const parsed = parseOptionalInteger(
                                        event.target.value,
                                    );
                                    setDrafts((current) => {
                                        const next = updateMcpModelOutput(
                                            current.mcp.modelOutput ?? undefined,
                                            { maxTokens: parsed },
                                        );
                                        const { modelOutput: _prev, ...rest } =
                                            current.mcp;
                                        return {
                                            ...current,
                                            mcp:
                                                next === undefined
                                                    ? rest
                                                    : {
                                                          ...rest,
                                                          modelOutput: next,
                                                      },
                                        };
                                    });
                                }}
                                step={1}
                                type="number"
                                value={drafts.mcp.modelOutput?.maxTokens ?? ""}
                            />
                        </Field>
                    </div>
                    </div>
                </article>

                <article
                    className={`card collapsible-card${globalWebOpen ? "" : " is-collapsed"}`}
                >
                    <h3>[Global] Web UI</h3>
                    <p className="hint">
                        Shared across all instances on this Control server.
                    </p>
                    <button
                        aria-expanded={globalWebOpen}
                        className="card-collapse-toggle"
                        onClick={() => setGlobalWebOpen((open) => !open)}
                        type="button"
                    >
                        {globalWebOpen ? "Hide" : "Configure"}
                    </button>
                    <div className="card-collapsible-body">
                    <div className="form-grid">
                        <Check
                            checked={drafts.web.enabled !== false}
                            label="Enabled"
                            onChange={(enabled) =>
                                setDrafts((current) => ({
                                    ...current,
                                    web: { ...current.web, enabled },
                                }))
                            }
                        />
                        <AuthFields
                            auth={drafts.web.auth ?? "none"}
                            oauth2={drafts.web.oauth2}
                            onChange={(patch) =>
                                setDrafts((current) => ({
                                    ...current,
                                    web: { ...current.web, ...patch },
                                }))
                            }
                            token={drafts.web.token}
                        />
                        <Field label="Listen host">
                            <input
                                onChange={(event) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        web: {
                                            ...current.web,
                                            listenHost: event.target.value,
                                        },
                                    }))
                                }
                                value={String(
                                    drafts.web.listenHost ?? "127.0.0.1",
                                )}
                            />
                        </Field>
                        <Field label="Listen port">
                            <input
                                inputMode="numeric"
                                onChange={(event) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        web: {
                                            ...current.web,
                                            listenPort: parsePort(
                                                event.target.value,
                                            ),
                                        },
                                    }))
                                }
                                value={String(drafts.web.listenPort ?? 0)}
                            />
                        </Field>
                        <Field label="Public base URL">
                            <input
                                onChange={(event) =>
                                    setDrafts((current) => ({
                                        ...current,
                                        web: {
                                            ...current.web,
                                            publicBaseUrl: event.target.value,
                                        },
                                    }))
                                }
                                value={String(drafts.web.publicBaseUrl ?? "")}
                            />
                        </Field>
                    </div>
                    </div>
                </article>
            </div>

            </fieldset>

            <article
                className={`detail connection-actions sticky-save-bar${dirty ? " is-dirty" : ""}`}
            >
                <h3>Configuration actions</h3>
                {conflict ? <p role="alert">Connection settings changed on the server. Your unsaved draft is preserved. Cancel to load the latest settings before editing again.</p> : null}
                {feedback === undefined ? null : (
                    <p
                        className={
                            feedback.kind === "error" ? "error" : "notice"
                        }
                        role={feedback.kind === "error" ? "alert" : "status"}
                    >
                        {feedback.text}
                    </p>
                )}
                <div className="actions">
                    <button
                        disabled={!interactive || !dirty}
                        onClick={() => { setEditor({ baseline: baseText, drafts: base }); setFeedback(undefined); }}
                        type="button"
                    >
                        Cancel
                    </button>
                    <button
                        disabled={!interactive}
                        onClick={() => void validate()}
                        type="button"
                    >
                        Validate
                    </button>
                    <button
                        className="primary"
                        disabled={!interactive || !dirty || conflict}
                        onClick={() => void save()}
                        type="button"
                    >
                        Save
                    </button>
                    <button
                        disabled={
                            !interactive ||
                            !controlRestartRequired ||
                            restartingControl
                        }
                        onClick={() => {
                            setRestartingControl(true);
                            void store.restartControl().then((succeeded) => {
                                setFeedback(
                                    succeeded
                                        ? {
                                              kind: "success",
                                              text: "Control restarted; connection settings are live.",
                                          }
                                        : {
                                              kind: "error",
                                              text:
                                                  store.state.error ??
                                                  "Control restart failed.",
                                          },
                                );
                                setRestartingControl(false);
                            });
                        }}
                        type="button"
                    >
                        {restartingControl ? "Restarting…" : "Restart Control"}
                    </button>
                </div>
            </article>

            <OAuthSection
                approval={oauthApproval}
                approvals={mcp.approvals}
                interactive={interactive}
                newToken={approvalToken}
                onRotate={() => void updateOAuthApproval("token", true)}
                onUseToken={() => void updateOAuthApproval("token")}
                onUseTui={() => void updateOAuthApproval("tui")}
                status={mcpStatus}
            />

            {selectedName === undefined ? <ReverseMigrationPanel disabled={!interactive} store={store} /> : null}

            {selectedEntry?.provider === "reverse" ? (
                <article className="detail reverse-connection-panel">
                    <h3>Reverse connection · {selectedEntry.name}</h3>
                    <dl>
                        <dt>Connection</dt>
                        <dd>{snapshot?.connectionState ?? "unknown"}</dd>
                        <dt>Daemon</dt>
                        <dd>{snapshot?.daemonState ?? "unknown"}</dd>
                        <dt>Status</dt>
                        <dd>{snapshot?.status ?? "unknown"}</dd>
                    </dl>
                    <p className="hint">
                        If enrollment fails or the code expires, create a new
                        code here. The instance does not need to be recreated.
                        Existing worker credentials stay active until the new
                        code is used.
                    </p>
                    {enrollment === undefined ? null : <pre>{enrollment}</pre>}
                    {enrollment !== undefined && (
                        <p className="hint" role="status">
                            Code generated. Run the enrollment command on the remote worker.
                            {expiresIn === undefined ? null : expiresIn === 0
                                ? " This code has expired; generate a new one to enroll."
                                : ` Expires in ${formatDuration(expiresIn)}.`}
                        </p>
                    )}
                    {copyFeedback === undefined ? null : <p role="status">{copyFeedback}</p>}
                    <div className="actions">
                        <button
                            disabled={!interactive}
                            onClick={() =>
                                void store
                                    .createReverseCode(selectedEntry.name)
                                    .then((value) => {
                                        if (value !== undefined) {
                                            setEnrollment(value);
                                            setCopyFeedback(undefined);
                                        }
                                    })
                            }
                            type="button"
                        >
                            Generate enrollment code
                        </button>
                        {enrollment !== undefined && (
                            <button type="button" onClick={() => {
                                const command = enrollment.split("\n", 1)[0]!;
                                void (async () => {
                                    const ok = await copyToClipboard(command);
                                    if (ok) {
                                        setCopyFeedback("Enrollment command copied.");
                                    } else {
                                        setCopyFeedback("Clipboard is unavailable; select the command above to copy it.");
                                    }
                                })();
                            }}>
                                Copy enrollment command
                            </button>
                        )}
                        <button
                            className="danger"
                            disabled={!interactive}
                            onClick={() => setConfirm("revoke")}
                            type="button"
                        >
                            Revoke device token
                        </button>
                    </div>
                </article>
            ) : null}

            {confirm === undefined ||
            selectedEntry?.provider !== "reverse" ? null : (
                <ConfirmationDialog
                    actionLabel="Revoke"
                    busy={
                        store.state.operations[
                            `reverse:revoke:${selectedEntry.name}`
                        ] !== undefined
                    }
                    description={`Revoke the device token for ${selectedEntry.name}? The remote worker must enroll again.`}
                    variant="destructive"
                    onCancel={() => setConfirm(undefined)}
                    onConfirm={() => {
                        void store
                            .revokeReverseToken(selectedEntry.name)
                            .then((succeeded) => {
                                if (succeeded) setConfirm(undefined);
                            });
                    }}
                />
            )}
        </section>
    );
}

function OAuthSection({
    approval,
    approvals,
    interactive,
    newToken,
    onRotate,
    onUseToken,
    onUseTui,
    status,
}: {
    approval: { mode: "token" | "tui"; tokenConfigured: boolean };
    approvals: OAuthApprovalRequest[];
    interactive: boolean;
    newToken?: string;
    onRotate(): void;
    onUseToken(): void;
    onUseTui(): void;
    status: AuthStatus | undefined;
}) {
    const pending = approvals.filter(
        (approval) => approval.status === "pending",
    );
    const [copiedToken, setCopiedToken] = useState(false);
    useEffect(() => {
        setCopiedToken(false);
    }, [newToken]);
    return (
        <article className="detail oauth-panel">
            <h3>OAuth runtime</h3>
            <p className="hint">
                provider={status?.authMode ?? "unknown"} · runtime=
                {status === undefined ? "unknown" : status.running ? "running" : "stopped"} · pending=
                {status === undefined ? "unknown" : pending.length}
            </p>
            <dl>
                <dt>Approval mode</dt>
                <dd>{approval.mode}</dd>
                <dt>Approval token</dt>
                <dd>
                    {approval.tokenConfigured ? "configured" : "not configured"}
                </dd>
            </dl>
            <div className="actions">
                {approval.mode === "token" ? (
                    <>
                        <button
                            disabled={!interactive}
                            onClick={onUseTui}
                            type="button"
                        >
                            Use TUI approval
                        </button>
                        <button
                            disabled={!interactive}
                            onClick={onRotate}
                            type="button"
                        >
                            Rotate approval token
                        </button>
                    </>
                ) : (
                    <button
                        className="primary"
                        disabled={!interactive}
                        onClick={onUseToken}
                        type="button"
                    >
                        Use token approval
                    </button>
                )}
            </div>
            {newToken === undefined ? null : (
                <div className="oauth-token-once" role="status">
                    <p>
                        Save this token now. It will be masked in later
                        configuration reads.
                    </p>
                    <pre>{newToken}</pre>
                    <div className="actions">
                        <button
                            onClick={() => {
                                void copyToClipboard(newToken).then((ok) => {
                                    if (ok) setCopiedToken(true);
                                });
                            }}
                            type="button"
                        >
                            {copiedToken ? "Copied token" : "Copy token"}
                        </button>
                    </div>
                </div>
            )}
        </article>
    );
}

function AuthFields({
    auth,
    oauth2,
    onChange,
    token,
}: {
    auth: "none" | "oauth2" | "token";
    oauth2?: {
        documentationUrl?: string;
        requiredScopes?: string[];
        resourceName: string;
    };
    onChange(patch: {
        auth?: "none" | "oauth2" | "token";
        oauth2?: {
            documentationUrl?: string;
            requiredScopes?: string[];
            resourceName: string;
        };
        token?: string;
    }): void;
    token?: string;
}) {
    return (
        <>
            <Field label="Auth">
                <select
                    onChange={(event) =>
                        onChange({ auth: event.target.value as typeof auth })
                    }
                    value={auth}
                >
                    <option value="none">none</option>
                    <option value="token">token</option>
                    <option value="oauth2">oauth2</option>
                </select>
            </Field>
            {auth === "token" ? (
                <Field label="Token">
                    <input
                        onChange={(event) =>
                            onChange({ token: event.target.value })
                        }
                        type="password"
                        value={token ?? ""}
                    />
                </Field>
            ) : null}
            {auth === "oauth2" ? (
                <>
                    <Field label="OAuth resource">
                        <input
                            onChange={(event) =>
                                onChange({
                                    oauth2: {
                                        documentationUrl:
                                            oauth2?.documentationUrl,
                                        requiredScopes:
                                            oauth2?.requiredScopes ?? [],
                                        resourceName: event.target.value,
                                    },
                                })
                            }
                            value={oauth2?.resourceName ?? ""}
                        />
                    </Field>
                    <Field label="OAuth scopes">
                        <ListInput
                            onChange={(raw) =>
                                onChange({
                                    oauth2: {
                                        documentationUrl:
                                            oauth2?.documentationUrl,
                                        requiredScopes: splitList(raw),
                                        resourceName:
                                            oauth2?.resourceName ?? "",
                                    },
                                })
                            }
                            value={(oauth2?.requiredScopes ?? []).join(", ")}
                        />
                    </Field>
                </>
            ) : null}
        </>
    );
}

function Field({
    children,
    label,
}: {
    children: React.ReactNode;
    label: string;
}) {
    return (
        <label className="form-field">
            <span>{label}</span>
            {children}
        </label>
    );
}

function Check({
    checked,
    label,
    onChange,
}: {
    checked: boolean;
    label: string;
    onChange(value: boolean): void;
}) {
    return (
        <label className="check-field">
            <input
                checked={checked}
                onChange={(event) => onChange(event.target.checked)}
                type="checkbox"
            />
            <span>{label}</span>
        </label>
    );
}

function connectionDrafts(
    configView: ConfigView | undefined,
    instance: string | undefined,
): ConnectionDrafts {
    const entry = configInstances(configView).find(
        (candidate) => candidate.name === instance,
    );
    const mcp = asRecord(entry?.mcp);
    return {
        instanceMcp: {
            auth: authMode(mcp?.auth),
            enabled: mcp?.enabled !== false,
            oauth2: oauthDraft(mcp?.oauth2),
            path:
                typeof mcp?.path === "string"
                    ? mcp.path
                    : instance === undefined
                      ? "/mcp"
                      : `/${instance}/mcp`,
            token: typeof mcp?.token === "string" ? mcp.token : undefined,
        },
        mcp: configMcpPatch(configView?.mcp),
        web: configWebPatch(configView?.web),
    };
}

function changedConnectionFields<T extends object>(baseline: T, draft: T): Partial<T> {
    const patch: Partial<T> = {};
    for (const key of Object.keys(draft) as (keyof T)[]) {
        if (JSON.stringify(draft[key]) !== JSON.stringify(baseline[key]))
            patch[key] = draft[key];
    }
    // The existing API replaces auth as a unit and ignores token/oauth2 without
    // auth. Include that unit only when an auth field was actually edited.
    const authKeys = ["auth", "token", "oauth2"] as (keyof T)[];
    if ("auth" in draft && authKeys.some((key) => Object.hasOwn(patch, key))) {
        for (const key of authKeys) patch[key] = draft[key];
    }
    return patch;
}

function globalOAuthApproval(configView: ConfigView | undefined): {
    mode: "token" | "tui";
    tokenConfigured: boolean;
} {
    const mcp = asRecord(configView?.mcp);
    const oauth2 = asRecord(mcp?.oauth2);
    const mode = oauth2?.approval === "token" ? "token" : "tui";
    return {
        mode,
        tokenConfigured: mode === "token" && typeof oauth2?.token === "string",
    };
}

function configMcpPatch(value: unknown): ConfigMcpPatch {
    const record = asRecord(value);
    const modelOutput = normalizeMcpModelOutput(record?.modelOutput);
    const additionalBaseUrls = Array.isArray(record?.additionalBaseUrls)
        ? record.additionalBaseUrls.filter(
              (entry): entry is string =>
                  typeof entry === "string" && entry.trim().length > 0,
          )
        : undefined;
    return {
        ...(additionalBaseUrls !== undefined && additionalBaseUrls.length > 0
            ? { additionalBaseUrls }
            : {}),
        enabled: record?.enabled !== false,
        listenHost:
            typeof record?.listenHost === "string"
                ? record.listenHost
                : "127.0.0.1",
        listenPort:
            typeof record?.listenPort === "number" ? record.listenPort : 0,
        ...(modelOutput === undefined ? {} : { modelOutput }),
        publicBaseUrl:
            typeof record?.publicBaseUrl === "string"
                ? record.publicBaseUrl
                : "",
    };
}

function parseBaseUrlList(value: string): string[] | undefined {
    const items = Array.from(
        new Set(
            value
                .split(/[,\n]/u)
                .map((entry) => entry.trim())
                .filter((entry) => entry.length > 0),
        ),
    );
    return items.length === 0 ? undefined : items;
}

function configWebPatch(value: unknown): ConfigWebPatch {
    const record = asRecord(value);
    return {
        auth: authMode(record?.auth),
        enabled: record?.enabled !== false,
        listenHost:
            typeof record?.listenHost === "string"
                ? record.listenHost
                : "127.0.0.1",
        listenPort:
            typeof record?.listenPort === "number" ? record.listenPort : 0,
        oauth2: oauthDraft(record?.oauth2),
        publicBaseUrl:
            typeof record?.publicBaseUrl === "string"
                ? record.publicBaseUrl
                : "",
        token: typeof record?.token === "string" ? record.token : undefined,
    };
}

function fullValidationDraft(
    configView: ConfigView | undefined,
    selected: string | undefined,
    drafts: ConnectionDrafts,
): ConfigDraft {
    const instances = Array.isArray(configView?.instances)
        ? configView.instances.flatMap((entry) => {
              const record = asRecord(entry);
              if (record === undefined || typeof record.name !== "string")
                  return [];
              const clone = stripViewOnlyInstanceFields(record);
              if (record.name === selected)
                  clone.mcp = drafts.instanceMcp as unknown as JsonValue;
              return [clone as never];
          })
        : [];
    const { modelOutput, ...mcpRest } = drafts.mcp;
    return {
        control: asRecord(configView?.control) as ConfigDraft["control"],
        instances,
        mcp: {
            ...mcpRest,
            ...(modelOutput === undefined || modelOutput === null
                ? {}
                : { modelOutput }),
        } as ConfigDraft["mcp"],
        web: drafts.web as ConfigDraft["web"],
    };
}

function configInstances(
    view: ConfigView | undefined,
): Array<Record<string, JsonValue> & { name: string }> {
    const values = view?.instances;
    if (!Array.isArray(values)) return [];
    return values.flatMap((value) => {
        const record = asRecord(value);
        return record !== undefined && typeof record.name === "string"
            ? [{ ...record, name: record.name }]
            : [];
    });
}

function asRecord(value: unknown): Record<string, JsonValue> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, JsonValue>)
        : undefined;
}

function authMode(value: unknown): "none" | "oauth2" | "token" {
    return value === "token" || value === "oauth2" ? value : "none";
}

function oauthDraft(value: unknown):
    | {
          documentationUrl?: string;
          requiredScopes?: string[];
          resourceName: string;
      }
    | undefined {
    const record = asRecord(value);
    if (record === undefined) return undefined;
    return {
        ...(typeof record.documentationUrl === "string"
            ? { documentationUrl: record.documentationUrl }
            : {}),
        requiredScopes: Array.isArray(record.requiredScopes)
            ? record.requiredScopes.filter(
                  (scope): scope is string => typeof scope === "string",
              )
            : [],
        resourceName:
            typeof record.resourceName === "string" ? record.resourceName : "",
    };
}

function ConnectionModeAddresses({ label, suffix, local, publicUrl }: {
    label: string; suffix: string; local: string; publicUrl: string;
}) {
    return <>
        <dt>Local {label}</dt><dd>{local === "unavailable" ? local : local + suffix}</dd>
        <dt>Public {label}</dt><dd>{publicUrl === "unavailable" ? publicUrl : publicUrl + suffix}</dd>
    </>;
}

function localMcpEndpoint(instance: string, drafts: ConnectionDrafts): string {
    if (drafts.mcp.enabled === false || drafts.instanceMcp?.enabled === false)
        return "unavailable";
    return `http://${drafts.mcp.listenHost ?? "127.0.0.1"}:${drafts.mcp.listenPort ?? 0}${drafts.instanceMcp?.path ?? `/${instance}/mcp`}`;
}

function publicMcpEndpoint(drafts: ConnectionDrafts): string {
    if (drafts.mcp.enabled === false || drafts.instanceMcp?.enabled === false)
        return "unavailable";
    const base = String(drafts.mcp.publicBaseUrl ?? "").replace(/\/$/u, "");
    return base.length === 0
        ? "unavailable"
        : `${base}${drafts.instanceMcp?.path ?? "/mcp"}`;
}

function webEndpoint(drafts: ConnectionDrafts): string {
    if (drafts.web.enabled === false) return "disabled";
    const base = String(drafts.web.publicBaseUrl ?? "");
    return base.length > 0
        ? base
        : `http://${drafts.web.listenHost ?? "127.0.0.1"}:${drafts.web.listenPort ?? 0}`;
}

function parsePort(raw: string): number {
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : 0;
}

function parseOptionalInteger(raw: string): number | undefined {
    if (raw.trim().length === 0) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
}

function splitList(raw: string): string[] {
    return raw
        .split(/[\n,]/u)
        .map((value) => value.trim())
        .filter(Boolean);
}
