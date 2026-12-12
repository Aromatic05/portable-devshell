import { useEffect, useRef, useState } from "react";
import {
    statelessMcpContextId,
    type ApprovalRequest,
    type ArtifactImageContent,
    type InstanceLogEntry,
    type ToolCallRecord,
} from "@portable-devshell/shared";

import { workspaceFolderName } from "../../../../Presentation.js";
import {
    formatRelativeTime,
    formatToolValue,
    resolveToolCallOutput,
    toolCallDuration,
} from "./Model.js";
import { toolCallResult } from "./Model.js";
import { ApprovalActions, ApprovalInput, type ApprovalReviewSelection } from "../approval/Review.js";
import { CheckIcon, CopyIcon } from "../../../../component/Icons.js";
import { copyToClipboard } from "../../../../../app/Clipboard.js";

export function ToolCallEntry({
    approval,
    approvalPending = false,
    call,
    disabled = false,
    initiallyOpen = false,
    logs,
    now = Date.now(),
    onLoadImage,
    onLoadDetail,
    onReviewApproval,
    onRefresh,
}: {
    approval?: ApprovalRequest;
    approvalPending?: boolean;
    call: ToolCallRecord;
    disabled?: boolean;
    initiallyOpen?: boolean;
    logs: readonly InstanceLogEntry[];
    now?: number;
    onLoadImage(imageRef: string): Promise<ArtifactImageContent>;
    onLoadDetail(): Promise<ToolCallRecord | undefined>;
    onReviewApproval(selection: ApprovalReviewSelection): void;
    onRefresh(): Promise<void>;
}) {
    const [open, setOpen] = useState(initiallyOpen);
    const [detail, setDetail] = useState<{ source: string; value: ToolCallRecord }>();
    // Previews are recreated by unrelated audit events. Compare their scalar
    // values, while payloads remain separate from this small cache identity.
    const detailKey = JSON.stringify({ ...call, input: undefined, output: undefined });
    const { instance, callId } = call;
    const hasPayload = call.input !== undefined || call.output !== undefined;
    const detailEpoch = useRef(0);
    const [loading, setLoading] = useState(false);
    const [loadFailure, setLoadFailure] = useState<string>();
    const [detailRetry, setDetailRetry] = useState(0);
    useEffect(() => {
        if (initiallyOpen) setOpen(true);
    }, [initiallyOpen]);
    const loadDetail = useRef(onLoadDetail);
    loadDetail.current = onLoadDetail;
    useEffect(() => {
        const epoch = ++detailEpoch.current;
        setDetail(undefined);
        setLoadFailure(undefined);
        setLoading(false);
        if (!open || hasPayload) return;
        setLoading(true);
        void loadDetail.current().then((next) => {
            if (epoch !== detailEpoch.current) return;
            if (next?.instance === instance && next.callId === callId) setDetail({ source: detailKey, value: next });
            setLoading(false);
        }, (error: unknown) => {
            if (epoch !== detailEpoch.current) return;
            setLoadFailure(errorMessage(error, "Tool Call detail could not be loaded."));
            setLoading(false);
        });
        return () => { detailEpoch.current += 1; };
    }, [detailKey, instance, callId, hasPayload, open, detailRetry]);
    const currentDetail = detail?.source === detailKey ? detail.value : undefined;
    const visibleCall = {
        ...call,
        input: call.input === undefined ? currentDetail?.input : call.input,
        output: call.output === undefined ? currentDetail?.output : call.output,
    };
    return (
        <li className="activity-record tool-call-record">
            <details open={open}>
                <summary
                    onClick={(event) => {
                        event.preventDefault();
                        const next = !open;
                        setOpen(next);
                    }}
                >
                    <div className="tool-call-summary-content">
                        <div className="tool-call-summary-top">
                            <strong>{call.toolName}</strong>
                            <span className="tool-call-summary-right">
                                <span className={`result ${toolCallResult(call)}`}>
                                    {call.status}
                                </span>
                                <time
                                    dateTime={call.startedAt}
                                    title={call.startedAt}
                                >
                                    {formatRelativeTime(call.startedAt, now)}
                                </time>
                            </span>
                        </div>
                        <div className="tool-call-summary-sub">
                            <span>
                                {workspaceFolderName(call.workspace)} ·{" "}
                                {call.instance}
                            </span>
                            <span className="tool-call-summary-sep" aria-hidden="true">
                                ·
                            </span>
                            <span>
                                {call.ctxId === undefined
                                    ? `${call.extensionId === undefined ? call.source : `extension ${call.extensionId}`} · no Context`
                                    : call.ctxId === statelessMcpContextId
                                      ? "stateless"
                                      : `ctx ${call.ctxId}`}
                            </span>
                        </div>
                    </div>
                    {approval === undefined ? null : (
                        <ApprovalActions
                            approval={approval}
                            disabled={disabled}
                            pending={approvalPending}
                            onReview={onReviewApproval}
                            showInput={false}
                        />
                    )}
                </summary>
                {open && approval !== undefined ? (
                    <div style={{ padding: "0.5rem 0.75rem 0" }}>
                        <ApprovalInput approval={approval} />
                    </div>
                ) : null}
                {open && loading ? <p>Loading details…</p> : null}
                {open && loadFailure !== undefined ? (
                    <p className="error" role="alert">
                        {loadFailure}
                    </p>
                ) : null}
                {open && !loading ? (
                    <ToolCallDetails
                        call={visibleCall}
                        disabled={disabled}
                        logs={logs}
                        onLoadImage={onLoadImage}
                        onRefresh={async () => {
                            const epoch = detailEpoch.current;
                            try {
                                await onRefresh();
                            } finally {
                                // Retained archived previews can keep the same object.
                                // Retry their own detail even if preview refresh fails.
                                if (epoch === detailEpoch.current)
                                    setDetailRetry((value) => value + 1);
                            }
                        }}
                    />
                ) : null}
            </details>

        </li>
    );
}

function ToolCallDetails({
    call,
    disabled,
    logs,
    onLoadImage,
    onRefresh,
}: {
    call: ToolCallRecord;
    disabled: boolean;
    logs: readonly InstanceLogEntry[];
    onLoadImage(imageRef: string): Promise<ArtifactImageContent>;
    onRefresh(): Promise<void>;
}) {
    const output = resolveToolCallOutput(call, logs);
    const imageItems = auditImageMetadataList(call);
    const imageRefsKey = imageItems.map((item) => item.imageRef).join("\n");
    const [images, setImages] = useState<
        Readonly<Record<string, ArtifactImageContent>>
    >({});
    const [imageFailure, setImageFailure] = useState<string>();
    const [imageLoading, setImageLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [refreshFailure, setRefreshFailure] = useState<string>();
    useEffect(() => {
        if (imageRefsKey.length === 0) {
            setImages({});
            setImageFailure(undefined);
            setImageLoading(false);
            return;
        }
        const refs = [...new Set(imageRefsKey.split("\n"))];
        let active = true;
        setImages({});
        setImageFailure(undefined);
        setImageLoading(true);
        void Promise.allSettled(
            refs.map(async (ref) => [ref, await onLoadImage(ref)] as const),
        ).then((settled) => {
            if (!active) return;
            const loaded: Array<readonly [string, ArtifactImageContent]> = [];
            let firstFailure: string | undefined;
            for (const entry of settled) {
                if (entry.status === "fulfilled") {
                    loaded.push(entry.value);
                } else if (firstFailure === undefined) {
                    firstFailure = errorMessage(
                        entry.reason,
                        "Image preview could not be loaded.",
                    );
                }
            }
            setImages(Object.fromEntries(loaded));
            setImageFailure(firstFailure);
            setImageLoading(false);
        });
        return () => {
            active = false;
        };
    }, [imageRefsKey, onLoadImage]);
    const refresh = async (): Promise<void> => {
        setRefreshing(true);
        setRefreshFailure(undefined);
        try {
            await onRefresh();
        } catch (error) {
            setRefreshFailure(
                errorMessage(error, "Tool Call could not be refreshed."),
            );
        } finally {
            setRefreshing(false);
        }
    };
    const inputText = formatToolValue(call.input, call.inputSummary);
    const outputText = formatToolValue(output);
    const hasInput = inputText !== "-";
    const hasOutput = outputText !== "-";
    return (
        <div className="tool-call-body">
            {call.error === undefined ? null : (
                <section className="tool-call-section tool-call-error-section">
                    <div className="payload-heading">
                        <h3>Error</h3>
                        <CopyPayloadButton
                            label="Copy error"
                            text={call.error}
                        />
                    </div>
                    <pre className="error">{call.error}</pre>
                </section>
            )}
            {call.purpose !== undefined || call.explanation !== undefined ? (
                <div className="tool-call-rationale">
                    {call.purpose === undefined ? null : (
                        <p>
                            <strong>Purpose</strong>{" "}
                            <span>{call.purpose}</span>
                        </p>
                    )}
                    {call.explanation === undefined ? null : (
                        <p>
                            <strong>Explanation</strong>{" "}
                            <span>{call.explanation}</span>
                        </p>
                    )}
                </div>
            ) : null}
            <section className="tool-call-section">
                <div className="payload-heading">
                    <h3>Input</h3>
                    {hasInput ? (
                        <CopyPayloadButton
                            label="Copy input"
                            text={inputText}
                        />
                    ) : (
                        <span className="payload-empty">Empty</span>
                    )}
                </div>
                {hasInput ? <pre>{inputText}</pre> : null}
            </section>
            <section className="tool-call-section">
                <div className="payload-heading">
                    <h3>Output</h3>
                    {hasOutput ? (
                        <CopyPayloadButton
                            label="Copy output"
                            text={outputText}
                        />
                    ) : (
                        <span className="payload-empty">Empty</span>
                    )}
                </div>
                {hasOutput ? <pre>{outputText}</pre> : null}
            </section>
            {imageItems.length === 0 ? null : (
                <section className="tool-call-section">
                    <h3>{imageItems.length === 1 ? "Image" : `Images (${imageItems.length})`}</h3>
                    {imageLoading ? <p>Loading image preview…</p> : null}
                    {imageFailure === undefined ? null : (
                        <p className="error" role="alert">
                            {imageFailure}
                        </p>
                    )}
                    {imageItems.map((item, index) => {
                        const loaded = images[item.imageRef];
                        if (loaded === undefined) return null;
                        return (
                            <figure key={`${item.imageRef}-${index}`}>
                                <img
                                    alt={item.name}
                                    className="artifact-image-preview"
                                    src={`data:${loaded.mediaType};base64,${loaded.content}`}
                                />
                                {imageItems.length > 1 ? (
                                    <figcaption>{item.name}</figcaption>
                                ) : null}
                            </figure>
                        );
                    })}
                </section>
            )}
            {refreshFailure === undefined ? null : (
                <p className="error" role="alert">
                    {refreshFailure}
                </p>
            )}
            <details className="tool-call-meta-disclosure">
                <summary className="tool-call-meta-summary">
                    <span className="tool-call-meta-label">
                        Details &amp; metadata
                    </span>
                    <span className="tool-call-meta-chips">
                        <span className="meta-chip">
                            {toolCallDuration(call)}
                        </span>
                        {call.exitCode === undefined ? null : (
                            <span
                                className={`meta-chip${call.exitCode === 0 ? "" : " tone-error"}`}
                            >
                                exit {call.exitCode}
                            </span>
                        )}
                        {call.termination === undefined ? null : (
                            <span className="meta-chip">
                                {call.termination}
                            </span>
                        )}
                        <span className="meta-chip">{call.source}</span>
                        {call.extensionId === undefined ? null : (
                            <span className="meta-chip">
                                ext {call.extensionId}
                            </span>
                        )}
                    </span>
                </summary>
                <div className="tool-call-meta-drawer">
                    <dl className="activity-detail">
                        <div>
                            <dt>Call</dt>
                            <dd>{call.callId}</dd>
                        </div>
                        <div>
                            <dt>Context</dt>
                            <dd>
                                {call.ctxId === undefined
                                    ? "Not bound"
                                    : call.ctxId === statelessMcpContextId
                                      ? "Stateless"
                                      : call.ctxId}
                            </dd>
                        </div>
                        <div>
                            <dt>Source</dt>
                            <dd>{call.source}</dd>
                        </div>
                        {call.extensionId === undefined ? null : (
                            <div>
                                <dt>Extension</dt>
                                <dd>{call.extensionId}</dd>
                            </div>
                        )}
                        <div>
                            <dt>Workspace</dt>
                            <dd>{call.workspace ?? "-"}</dd>
                        </div>
                        <div>
                            <dt>Started</dt>
                            <dd>{call.startedAt}</dd>
                        </div>
                        <div>
                            <dt>Completed</dt>
                            <dd>{call.completedAt ?? "-"}</dd>
                        </div>
                        <div>
                            <dt>Duration</dt>
                            <dd>{toolCallDuration(call)}</dd>
                        </div>
                        <div>
                            <dt>Request</dt>
                            <dd>{call.requestId ?? "-"}</dd>
                        </div>
                        <div>
                            <dt>Termination</dt>
                            <dd>{call.termination ?? "-"}</dd>
                        </div>
                        <div>
                            <dt>Exit code</dt>
                            <dd>{call.exitCode ?? "-"}</dd>
                        </div>
                    </dl>
                    <div className="tool-call-meta-footer">
                        <button
                            className="meta-refresh-btn"
                            disabled={disabled || refreshing}
                            onClick={() => void refresh()}
                            type="button"
                        >
                            {refreshing ? "Refreshing…" : "Refresh"}
                        </button>
                    </div>
                </div>
            </details>
        </div>
    );
}

function auditImageMetadataList(
    call: ToolCallRecord,
): Array<{ imageRef: string; name: string }> {
    if (!isRecord(call.output)) return [];
    if (call.toolName === "artifact_viewImage") {
        const imageRef = call.output.imageRef;
        const name = call.output.name;
        return typeof imageRef === "string" &&
            imageRef.length > 0 &&
            typeof name === "string" &&
            name.length > 0
            ? [{ imageRef, name }]
            : [];
    }
    if (call.toolName !== "file_read" || !Array.isArray(call.output.files)) {
        return [];
    }
    const items: Array<{ imageRef: string; name: string }> = [];
    for (const fileValue of call.output.files) {
        if (!isRecord(fileValue) || !Array.isArray(fileValue.images)) continue;
        const path =
            typeof fileValue.path === "string" && fileValue.path.length > 0
                ? fileValue.path
                : "Image";
        for (const imageValue of fileValue.images) {
            if (!isRecord(imageValue)) continue;
            const imageRef = imageValue.imageRef;
            if (typeof imageRef !== "string" || imageRef.length === 0) continue;
            const page =
                typeof imageValue.page === "number"
                    ? ` (page ${imageValue.page})`
                    : "";
            const label =
                typeof imageValue.label === "string" && imageValue.label.length > 0
                    ? ` (${imageValue.label})`
                    : "";
            items.push({ imageRef, name: `${path}${page}${label}` });
        }
    }
    return items;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function CopyPayloadButton({
    label,
    text,
}: {
    label: string;
    text: string;
}) {
    const [copied, setCopied] = useState(false);
    return (
        <button
            aria-label={label}
            className="payload-copy-btn"
            onClick={() => {
                void copyToClipboard(text).then((ok) => {
                    if (ok) {
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1_800);
                    }
                });
            }}
            type="button"
        >
            {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            <span>{copied ? "Copied" : "Copy"}</span>
        </button>
    );
}

function errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message.length > 0
        ? error.message
        : fallback;
}
