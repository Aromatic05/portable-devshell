import type { ApprovalProfile, ExecutionMode } from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/panels.css";
import * as Ic from "../ui/Icons.js";

export interface ComposerPermissionsPopoverProps {
    open: boolean;
    approvalProfile: ApprovalProfile;
    executionMode: ExecutionMode;
    supportsStrictMode: boolean;
    isRemoteWorkspace?: boolean;
    onClose: () => void;
    onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
}

const APPROVAL_OPTS: readonly [ApprovalProfile, string, ReactNode, string][] = [
    [
        "plan",
        "Plan",
        <Ic.FileIcon key="p" size={12} />,
        "Read-only exploration and planning. File writes and shell execution are blocked.",
    ],
    [
        "supervised",
        "Supervised",
        <Ic.ShieldIcon key="s" size={12} />,
        "Prompt for your confirmation before editing files or running shell commands.",
    ],
    [
        "workspace-auto",
        "Workspace",
        <Ic.FolderIcon key="w" size={12} />,
        "Auto-approve edits and commands inside this workspace; ask before external actions.",
    ],
    [
        "full-auto",
        "Full Auto",
        <Ic.SparklesIcon key="f" size={12} />,
        "Execute all tool calls and shell commands autonomously without approval prompts.",
    ],
];
const EXEC_OPTS: readonly [ExecutionMode, string, ReactNode, string][] = [
    [
        "devshell-strict",
        "Full DevShell",
        <Ic.LockIcon key="s" size={12} />,
        "Route all file and shell tools strictly through the DevShell environment bridge.",
    ],
    [
        "local-hybrid",
        "Hybrid",
        <Ic.TerminalIcon key="h" size={12} />,
        "Combine DevShell environment tools with the driver's native built-in tools.",
    ],
    [
        "devshell-disabled",
        "Off",
        <Ic.XIcon key="o" size={12} />,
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

export function ComposerPermissionsPopover({
    open,
    approvalProfile,
    executionMode,
    supportsStrictMode,
    isRemoteWorkspace = false,
    onClose,
    onChangeApprovalProfile,
    onChangeExecutionMode,
}: ComposerPermissionsPopoverProps) {
    const { t } = useI18n();
    const popRef = useRef<HTMLDivElement | null>(null);
    const profRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const modeRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const [prevProf, setPrevProf] = useState<ApprovalProfile | undefined>();
    const [prevMode, setPrevMode] = useState<ExecutionMode | undefined>();

    useEffect(() => {
        if (!open) {
            setPrevProf(undefined);
            setPrevMode(undefined);
            return undefined;
        }
        const onDown = (e: MouseEvent) => {
            const t = e.target as HTMLElement | null;
            if (
                t &&
                !popRef.current?.contains(t) &&
                !t.closest('[data-perm-popover-trigger="true"]')
            )
                onClose();
        };
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (!e.isComposing && e.keyCode !== 229 && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("mousedown", onDown);
        window.addEventListener("keydown", onKey, true);
        return () => {
            window.removeEventListener("mousedown", onDown);
            window.removeEventListener("keydown", onKey, true);
        };
    }, [open, onClose]);

    if (!open) return null;
    const shownProf = prevProf ?? approvalProfile;
    const shownMode = prevMode ?? executionMode;
    const profDesc = t(APPROVAL_OPTS.find(([v]) => v === shownProf)?.[3] ?? "");
    const modeDesc =
        shownMode === "devshell-strict" && !supportsStrictMode
            ? t("Unavailable for this driver — requires disabling built-in tools.")
            : t(EXEC_OPTS.find(([v]) => v === shownMode)?.[3] ?? "");
    const isModeDis = (i: number) => EXEC_OPTS[i]?.[0] === "devshell-strict" && !supportsStrictMode;

    return (
        <div
            ref={popRef}
            className="composer-perm-popover"
            role="dialog"
            aria-label={t("Permissions and DevShell tools")}
            data-testid="composer-perm-popover"
        >
            <div className="composer-perm-section">
                <div className="composer-perm-section-label">{t("Permissions")}</div>
                <div
                    className="composer-perm-segmented composer-perm-segmented--4"
                    role="radiogroup"
                    aria-label={t("Approval profile")}
                    onMouseLeave={() => setPrevProf(undefined)}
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
                                tabIndex={sel ? 0 : -1}
                                className={`composer-perm-seg-btn${sel ? " composer-perm-seg-btn--active" : ""}`}
                                onClick={() => onChangeApprovalProfile(val)}
                                onMouseEnter={() => setPrevProf(val)}
                                onFocus={() => setPrevProf(val)}
                                onBlur={() => setPrevProf(undefined)}
                                onKeyDown={(e) => {
                                    const n = navRadio(e, idx, APPROVAL_OPTS.length, () => false);
                                    if (n !== undefined) {
                                        e.preventDefault();
                                        const v = APPROVAL_OPTS[n]![0];
                                        onChangeApprovalProfile(v);
                                        setPrevProf(v);
                                        profRefs.current[n]?.focus();
                                    }
                                }}
                            >
                                <span className="composer-perm-seg-icon">{icon}</span>
                                <span className="composer-perm-seg-label">{t(label)}</span>
                            </button>
                        );
                    })}
                </div>
                <p className="composer-perm-desc">{profDesc}</p>
            </div>
            <div className="composer-perm-divider" />
            <div className="composer-perm-section">
                <div className="composer-perm-section-label">{t("DevShell Tools")}</div>
                <div
                    className="composer-perm-segmented composer-perm-segmented--3"
                    role="radiogroup"
                    aria-label={t("DevShell tools mode")}
                    onMouseLeave={() => setPrevMode(undefined)}
                >
                    {EXEC_OPTS.map(([val, label, icon], idx) => {
                        const sel = executionMode === val,
                            dis = isModeDis(idx);
                        return (
                            <span
                                key={val}
                                className="composer-perm-seg-wrap"
                                onMouseEnter={() => setPrevMode(val)}
                            >
                                <button
                                    ref={(el) => {
                                        modeRefs.current[idx] = el;
                                    }}
                                    type="button"
                                    role="radio"
                                    aria-checked={sel}
                                    disabled={dis}
                                    tabIndex={sel && !dis ? 0 : -1}
                                    className={`composer-perm-seg-btn${sel ? " composer-perm-seg-btn--active" : ""}${dis ? " composer-perm-seg-btn--disabled" : ""}`}
                                    onClick={() => !dis && onChangeExecutionMode(val)}
                                    onFocus={() => setPrevMode(val)}
                                    onBlur={() => setPrevMode(undefined)}
                                    onKeyDown={(e) => {
                                        const n = navRadio(e, idx, EXEC_OPTS.length, isModeDis);
                                        if (n !== undefined) {
                                            e.preventDefault();
                                            const v = EXEC_OPTS[n]![0];
                                            onChangeExecutionMode(v);
                                            setPrevMode(v);
                                            modeRefs.current[n]?.focus();
                                        }
                                    }}
                                >
                                    <span className="composer-perm-seg-icon">{icon}</span>
                                    <span className="composer-perm-seg-label">{t(label)}</span>
                                </button>
                            </span>
                        );
                    })}
                </div>
                <p className="composer-perm-desc">{modeDesc}</p>
                {isRemoteWorkspace && executionMode === "devshell-disabled" && (
                    <div
                        className="composer-perm-warning"
                        role="status"
                        data-testid="composer-perm-remote-warning"
                    >
                        <Ic.ShieldAlertIcon size={13} className="composer-perm-warning-icon" />
                        <span>
                            {t("Remote workspace: DevShell off disables remote file/shell access.")}
                        </span>
                    </div>
                )}
            </div>
        </div>
    );
}
