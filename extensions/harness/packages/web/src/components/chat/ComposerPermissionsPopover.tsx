import type { ApprovalProfile, ExecutionMode } from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/panels.css";
import * as Ic from "../ui/Icons.js";
import { useDismissible } from "../ui/Primitives.js";

export interface PermissionsControlsProps {
    approvalProfile: ApprovalProfile;
    executionMode: ExecutionMode;
    supportsStrictMode: boolean;
    isRemoteWorkspace?: boolean;
    onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
    compact?: boolean;
}

export interface ComposerPermissionsPopoverProps extends PermissionsControlsProps {
    open: boolean;
    onClose: () => void;
}

const APPROVAL_OPTS: readonly [ApprovalProfile, string, (sz: number) => ReactNode, string][] = [
    [
        "plan",
        "Plan",
        (sz) => <Ic.FileIcon size={sz} />,
        "Read-only exploration and planning. File writes and shell execution are blocked.",
    ],
    [
        "supervised",
        "Supervised",
        (sz) => <Ic.ShieldIcon size={sz} />,
        "Prompt for your confirmation before editing files or running shell commands.",
    ],
    [
        "workspace-auto",
        "Workspace",
        (sz) => <Ic.FolderIcon size={sz} />,
        "Auto-approve edits and commands inside this workspace; ask before external actions.",
    ],
    [
        "full-auto",
        "Full Auto",
        (sz) => <Ic.SparklesIcon size={sz} />,
        "Execute all tool calls and shell commands autonomously without approval prompts.",
    ],
];
const EXEC_OPTS: readonly [ExecutionMode, string, (sz: number) => ReactNode, string][] = [
    [
        "devshell-strict",
        "Full DevShell",
        (sz) => <Ic.LockIcon size={sz} />,
        "Route all file and shell tools strictly through the DevShell environment bridge.",
    ],
    [
        "local-hybrid",
        "Hybrid",
        (sz) => <Ic.TerminalIcon size={sz} />,
        "Combine DevShell environment tools with the driver's native built-in tools.",
    ],
    [
        "devshell-disabled",
        "Off",
        (sz) => <Ic.XIcon size={sz} />,
        "Disable the DevShell tool bridge and rely only on the driver's native tools.",
    ],
];

function navRadio(
    e: KeyboardEvent,
    idx: number,
    len: number,
    isDis: (i: number) => boolean,
): number | undefined {
    const step = (start: number, d: 1 | -1) => {
        for (let s = 1; s <= len; s += 1) {
            const c = (start + d * s + len) % len;
            if (!isDis(c)) return c;
        }
        return start;
    };
    const next =
        e.key === "ArrowRight"
            ? step(idx, 1)
            : e.key === "ArrowLeft"
              ? step(idx, -1)
              : e.key === "Home"
                ? isDis(0)
                    ? step(0, 1)
                    : 0
                : e.key === "End"
                  ? isDis(len - 1)
                      ? step(len - 1, -1)
                      : len - 1
                  : undefined;
    return next !== undefined && !isDis(next) ? next : undefined;
}

export function PermissionsControls({
    approvalProfile,
    executionMode,
    supportsStrictMode,
    isRemoteWorkspace = false,
    onChangeApprovalProfile,
    onChangeExecutionMode,
    compact = false,
}: PermissionsControlsProps) {
    const { t } = useI18n();
    const profRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const modeRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const [prevProf, setPrevProf] = useState<ApprovalProfile | undefined>();
    const [prevMode, setPrevMode] = useState<ExecutionMode | undefined>();
    const iconSz = compact ? 13 : 12;

    const shownProf = prevProf ?? approvalProfile;
    const shownMode = prevMode ?? executionMode;
    const profDesc = t(APPROVAL_OPTS.find(([v]) => v === shownProf)?.[3] ?? "");
    const modeDesc =
        shownMode === "devshell-strict" && !supportsStrictMode
            ? t("Unavailable for this driver — requires disabling built-in tools.")
            : t(EXEC_OPTS.find(([v]) => v === shownMode)?.[3] ?? "");
    const isModeDis = (i: number) => EXEC_OPTS[i]?.[0] === "devshell-strict" && !supportsStrictMode;

    const labelCls = compact ? "composer-mobile-sheet-label" : "composer-perm-section-label";
    const approvalGroup = (
        <>
            <div className={labelCls}>{t("Permissions")}</div>
            <div
                className="composer-perm-segmented composer-perm-segmented--4"
                role="radiogroup"
                aria-label={t("Approval profile")}
                onMouseLeave={compact ? undefined : () => setPrevProf(undefined)}
            >
                {APPROVAL_OPTS.map(([val, label, icon], idx) => {
                    const sel = approvalProfile === val;
                    return (
                        <button
                            key={val}
                            ref={(el) => {
                                profRefs.current[idx] = el;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={sel}
                            tabIndex={compact ? undefined : sel ? 0 : -1}
                            className={`composer-perm-seg-btn${sel ? " composer-perm-seg-btn--active" : ""}`}
                            onClick={() => onChangeApprovalProfile(val)}
                            onMouseEnter={compact ? undefined : () => setPrevProf(val)}
                            onFocus={compact ? undefined : () => setPrevProf(val)}
                            onBlur={compact ? undefined : () => setPrevProf(undefined)}
                            onKeyDown={(e) => {
                                const n = navRadio(e, idx, APPROVAL_OPTS.length, () => false);
                                if (n !== undefined) {
                                    e.preventDefault();
                                    const v = APPROVAL_OPTS[n]![0];
                                    onChangeApprovalProfile(v);
                                    if (!compact) setPrevProf(v);
                                    profRefs.current[n]?.focus();
                                }
                            }}
                        >
                            <span className="composer-perm-seg-icon">{icon(iconSz)}</span>
                            <span className="composer-perm-seg-label">{t(label)}</span>
                        </button>
                    );
                })}
            </div>
            {!compact && <p className="composer-perm-desc">{profDesc}</p>}
        </>
    );

    const execGroup = (
        <>
            <div className={labelCls}>{t("DevShell Tools")}</div>
            <div
                className="composer-perm-segmented composer-perm-segmented--3"
                role="radiogroup"
                aria-label={t("DevShell tools mode")}
                onMouseLeave={compact ? undefined : () => setPrevMode(undefined)}
            >
                {EXEC_OPTS.map(([val, label, icon], idx) => {
                    const sel = executionMode === val;
                    const dis = isModeDis(idx);
                    const btn = (
                        <button
                            key={compact ? val : undefined}
                            ref={(el) => {
                                modeRefs.current[idx] = el;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={sel}
                            disabled={dis}
                            tabIndex={compact ? undefined : sel && !dis ? 0 : -1}
                            className={`composer-perm-seg-btn${sel ? " composer-perm-seg-btn--active" : ""}${dis ? " composer-perm-seg-btn--disabled" : ""}`}
                            onClick={() => !dis && onChangeExecutionMode(val)}
                            onFocus={compact ? undefined : () => setPrevMode(val)}
                            onBlur={compact ? undefined : () => setPrevMode(undefined)}
                            onKeyDown={(e) => {
                                const n = navRadio(e, idx, EXEC_OPTS.length, isModeDis);
                                if (n !== undefined) {
                                    e.preventDefault();
                                    const v = EXEC_OPTS[n]![0];
                                    onChangeExecutionMode(v);
                                    if (!compact) setPrevMode(v);
                                    modeRefs.current[n]?.focus();
                                }
                            }}
                        >
                            <span className="composer-perm-seg-icon">{icon(iconSz)}</span>
                            <span className="composer-perm-seg-label">{t(label)}</span>
                        </button>
                    );
                    return compact ? (
                        btn
                    ) : (
                        <span
                            key={val}
                            className="composer-perm-seg-wrap"
                            onMouseEnter={() => setPrevMode(val)}
                        >
                            {btn}
                        </span>
                    );
                })}
            </div>
            {!compact && <p className="composer-perm-desc">{modeDesc}</p>}
            {isRemoteWorkspace && executionMode === "devshell-disabled" && (
                <div
                    className="composer-perm-warning"
                    role="status"
                    data-testid={compact ? undefined : "composer-perm-remote-warning"}
                >
                    <Ic.ShieldAlertIcon size={13} className="composer-perm-warning-icon" />
                    <span>
                        {t("Remote workspace: DevShell off disables remote file/shell access.")}
                    </span>
                </div>
            )}
        </>
    );

    if (compact) {
        return (
            <>
                {approvalGroup}
                {execGroup}
            </>
        );
    }
    return (
        <>
            <div className="composer-perm-section">{approvalGroup}</div>
            <div className="composer-perm-divider" />
            <div className="composer-perm-section">{execGroup}</div>
        </>
    );
}

export function ComposerPermissionsPopover({
    open,
    onClose,
    ...controls
}: ComposerPermissionsPopoverProps) {
    const { t } = useI18n();
    const popRef = useRef<HTMLDivElement | null>(null);

    useDismissible(open, onClose, {
        ref: popRef,
        ignoreSelector: '[data-perm-popover-trigger="true"]',
        escapeCapture: true,
    });
    useEffect(() => {
        /* reset preview state on close via conditional unmount */
    }, [open]);

    if (!open) return null;
    return (
        <div
            ref={popRef}
            className="composer-perm-popover"
            role="dialog"
            aria-label={t("Permissions and DevShell tools")}
            data-testid="composer-perm-popover"
        >
            <PermissionsControls {...controls} />
        </div>
    );
}
