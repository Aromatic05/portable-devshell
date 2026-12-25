import { useEffect, useState } from "react";
import { mcpAppReadErrorMessage, readMcpAppApprovalInput } from "./Connection.js";
import type { McpAppSession } from "./Session.js";

export function ApprovalInput({
    session,
    approvalId,
}: {
    session: McpAppSession;
    approvalId: string;
}) {
    const [expanded, setExpanded] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [input, setInput] = useState<string>();
    const [failure, setFailure] = useState<string>();
    useEffect(() => {
        if (!expanded) return;
        const controller = new AbortController();
        setInput(undefined);
        setFailure(undefined);
        void readMcpAppApprovalInput(session, approvalId, controller.signal).then(
            (value) => {
                if (!controller.signal.aborted) setInput(value);
            },
            (error: unknown) => {
                if (!controller.signal.aborted)
                    setFailure(mcpAppReadErrorMessage(error, "Approval input"));
            },
        );
        return () => controller.abort();
    }, [expanded, session, approvalId, attempt]);
    return (
        <div>
            <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded ? "Hide full input" : "Show full input"}
            </button>
            {expanded &&
                (failure ? (
                    <div className="approval-input-error">
                        <p role="alert">{failure}</p>
                        <button type="button" onClick={() => setAttempt((count) => count + 1)}>
                            Retry
                        </button>
                    </div>
                ) : input === undefined ? (
                    <p role="status">Loading input…</p>
                ) : (
                    <pre
                        tabIndex={0}
                        aria-label="Original approval input"
                        style={{
                            whiteSpace: "pre-wrap",
                            overflowWrap: "anywhere",
                            maxHeight: "24rem",
                            overflow: "auto",
                        }}
                    >
                        {input}
                    </pre>
                ))}
        </div>
    );
}
