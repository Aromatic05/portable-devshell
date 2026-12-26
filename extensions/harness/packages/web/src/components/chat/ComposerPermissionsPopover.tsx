import type { ApprovalProfile, ExecutionMode } from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import "../../styles/panels.css";
import {
    FileIcon,
    FolderIcon,
    LockIcon,
    ShieldAlertIcon,
    ShieldIcon,
    SparklesIcon,
    TerminalIcon,
    XIcon,
} from "../ui/Icons.js";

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

interface ProfileOption {
    readonly value: ApprovalProfile;
    readonly label: string;
    readonly icon: ReactNode;
    readonly description: string;
}

interface ModeOption {
    readonly value: ExecutionMode;
    readonly label: string;
    readonly icon: ReactNode;
    readonly description: string;
}

const APPROVAL_OPTIONS: readonly ProfileOption[] = [
    {
        value: "plan",
        label: "Plan",
        icon: <FileIcon size={12} />,
        description:
            "Read-only exploration and planning. File writes and shell execution are blocked.",
    },
    {
        value: "supervised",
        label: "Supervised",
        icon: <ShieldIcon size={12} />,
        description: "Prompt for your confirmation before editing files or running shell commands.",
    },
    {
        value: "workspace-auto",
        label: "Workspace",
        icon: <FolderIcon size={12} />,
        description:
            "Auto-approve edits and commands inside this workspace; ask before external actions.",
    },
    {
        value: "full-auto",
        label: "Full Auto",
        icon: <SparklesIcon size={12} />,
        description:
            "Execute all tool calls and shell commands autonomously without approval prompts.",
    },
];

const EXECUTION_MODE_OPTIONS: readonly ModeOption[] = [
    {
        value: "devshell-strict",
        label: "Full DevShell",
        icon: <LockIcon size={12} />,
        description:
            "Route all file and shell tools strictly through the DevShell environment bridge.",
    },
    {
        value: "local-hybrid",
        label: "Hybrid",
        icon: <TerminalIcon size={12} />,
        description: "Combine DevShell environment tools with the driver's native built-in tools.",
    },
    {
        value: "devshell-disabled",
        label: "Off",
        icon: <XIcon size={12} />,
        description: "Disable the DevShell tool bridge and rely only on the driver's native tools.",
    },
];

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
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const profileBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const modeBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);

    const [previewProfile, setPreviewProfile] = useState<ApprovalProfile | undefined>(undefined);
    const [previewMode, setPreviewMode] = useState<ExecutionMode | undefined>(undefined);

    useEffect(() => {
        if (!open) {
            setPreviewProfile(undefined);
            setPreviewMode(undefined);
            return undefined;
        }

        const handleMouseDown = (event: MouseEvent): void => {
            const target = event.target as HTMLElement | null;
            if (target === null) {
                return;
            }
            if (popoverRef.current?.contains(target)) {
                return;
            }
            if (target.closest('[data-perm-popover-trigger="true"]') !== null) {
                return;
            }
            onClose();
        };

        const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };

        window.addEventListener("mousedown", handleMouseDown);
        window.addEventListener("keydown", handleKeyDown, true);
        return () => {
            window.removeEventListener("mousedown", handleMouseDown);
            window.removeEventListener("keydown", handleKeyDown, true);
        };
    }, [open, onClose]);

    if (!open) {
        return null;
    }

    const activeProfileDesc =
        APPROVAL_OPTIONS.find((opt) => opt.value === (previewProfile ?? approvalProfile))
            ?.description ?? "";

    const shownMode = previewMode ?? executionMode;
    const activeModeDesc =
        shownMode === "devshell-strict" && !supportsStrictMode
            ? "Unavailable for this driver — requires disabling built-in tools."
            : (EXECUTION_MODE_OPTIONS.find((opt) => opt.value === shownMode)?.description ?? "");

    const handleProfileKeyDown = (
        event: KeyboardEvent<HTMLButtonElement>,
        currentIndex: number,
    ): void => {
        let nextIndex: number | undefined;
        if (event.key === "ArrowRight") {
            nextIndex = (currentIndex + 1) % APPROVAL_OPTIONS.length;
        } else if (event.key === "ArrowLeft") {
            nextIndex = (currentIndex - 1 + APPROVAL_OPTIONS.length) % APPROVAL_OPTIONS.length;
        } else if (event.key === "Home") {
            nextIndex = 0;
        } else if (event.key === "End") {
            nextIndex = APPROVAL_OPTIONS.length - 1;
        }
        if (nextIndex !== undefined) {
            event.preventDefault();
            const nextOpt = APPROVAL_OPTIONS[nextIndex];
            if (nextOpt !== undefined) {
                onChangeApprovalProfile(nextOpt.value);
                setPreviewProfile(nextOpt.value);
                profileBtnRefs.current[nextIndex]?.focus();
            }
        }
    };

    const handleModeKeyDown = (
        event: KeyboardEvent<HTMLButtonElement>,
        currentIndex: number,
    ): void => {
        const isDisabledAt = (idx: number): boolean =>
            EXECUTION_MODE_OPTIONS[idx]?.value === "devshell-strict" && !supportsStrictMode;

        const findNextEnabled = (start: number, delta: 1 | -1): number => {
            for (let step = 1; step <= EXECUTION_MODE_OPTIONS.length; step += 1) {
                const candidate =
                    (start + delta * step + EXECUTION_MODE_OPTIONS.length) %
                    EXECUTION_MODE_OPTIONS.length;
                if (!isDisabledAt(candidate)) {
                    return candidate;
                }
            }
            return start;
        };

        let nextIndex: number | undefined;
        if (event.key === "ArrowRight") {
            nextIndex = findNextEnabled(currentIndex, 1);
        } else if (event.key === "ArrowLeft") {
            nextIndex = findNextEnabled(currentIndex, -1);
        } else if (event.key === "Home") {
            nextIndex = isDisabledAt(0) ? findNextEnabled(0, 1) : 0;
        } else if (event.key === "End") {
            const last = EXECUTION_MODE_OPTIONS.length - 1;
            nextIndex = isDisabledAt(last) ? findNextEnabled(last, -1) : last;
        }

        if (nextIndex !== undefined && !isDisabledAt(nextIndex)) {
            event.preventDefault();
            const nextOpt = EXECUTION_MODE_OPTIONS[nextIndex];
            if (nextOpt !== undefined) {
                onChangeExecutionMode(nextOpt.value);
                setPreviewMode(nextOpt.value);
                modeBtnRefs.current[nextIndex]?.focus();
            }
        }
    };

    return (
        <div
            ref={popoverRef}
            className="composer-perm-popover"
            role="dialog"
            aria-label="Permissions and DevShell tools"
            data-testid="composer-perm-popover"
        >
            {/* Permissions Section */}
            <div className="composer-perm-section">
                <div className="composer-perm-section-label">Permissions</div>
                <div
                    className="composer-perm-segmented composer-perm-segmented--4"
                    role="radiogroup"
                    aria-label="Approval profile"
                    onMouseLeave={() => setPreviewProfile(undefined)}
                >
                    {APPROVAL_OPTIONS.map((opt, idx) => {
                        const selected = approvalProfile === opt.value;
                        return (
                            <button
                                key={opt.value}
                                ref={(el) => {
                                    profileBtnRefs.current[idx] = el;
                                }}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                tabIndex={selected ? 0 : -1}
                                className={`composer-perm-seg-btn${selected ? " composer-perm-seg-btn--active" : ""}`}
                                onClick={() => onChangeApprovalProfile(opt.value)}
                                onMouseEnter={() => setPreviewProfile(opt.value)}
                                onFocus={() => setPreviewProfile(opt.value)}
                                onBlur={() => setPreviewProfile(undefined)}
                                onKeyDown={(e) => handleProfileKeyDown(e, idx)}
                            >
                                <span className="composer-perm-seg-icon">{opt.icon}</span>
                                <span className="composer-perm-seg-label">{opt.label}</span>
                            </button>
                        );
                    })}
                </div>
                <p className="composer-perm-desc">{activeProfileDesc}</p>
            </div>

            <div className="composer-perm-divider" />

            {/* DevShell Tools Section */}
            <div className="composer-perm-section">
                <div className="composer-perm-section-label">DevShell Tools</div>
                <div
                    className="composer-perm-segmented composer-perm-segmented--3"
                    role="radiogroup"
                    aria-label="DevShell tools mode"
                    onMouseLeave={() => setPreviewMode(undefined)}
                >
                    {EXECUTION_MODE_OPTIONS.map((opt, idx) => {
                        const selected = executionMode === opt.value;
                        const disabled = opt.value === "devshell-strict" && !supportsStrictMode;
                        return (
                            <span
                                key={opt.value}
                                className="composer-perm-seg-wrap"
                                onMouseEnter={() => setPreviewMode(opt.value)}
                            >
                                <button
                                    ref={(el) => {
                                        modeBtnRefs.current[idx] = el;
                                    }}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    disabled={disabled}
                                    tabIndex={selected && !disabled ? 0 : -1}
                                    className={`composer-perm-seg-btn${selected ? " composer-perm-seg-btn--active" : ""}${disabled ? " composer-perm-seg-btn--disabled" : ""}`}
                                    onClick={() => {
                                        if (!disabled) {
                                            onChangeExecutionMode(opt.value);
                                        }
                                    }}
                                    onFocus={() => setPreviewMode(opt.value)}
                                    onBlur={() => setPreviewMode(undefined)}
                                    onKeyDown={(e) => handleModeKeyDown(e, idx)}
                                >
                                    <span className="composer-perm-seg-icon">{opt.icon}</span>
                                    <span className="composer-perm-seg-label">{opt.label}</span>
                                </button>
                            </span>
                        );
                    })}
                </div>
                <p className="composer-perm-desc">{activeModeDesc}</p>

                {isRemoteWorkspace && executionMode === "devshell-disabled" ? (
                    <div
                        className="composer-perm-warning"
                        role="status"
                        data-testid="composer-perm-remote-warning"
                    >
                        <ShieldAlertIcon size={13} className="composer-perm-warning-icon" />
                        <span>
                            Remote workspace: DevShell off disables remote file/shell access.
                        </span>
                    </div>
                ) : null}
            </div>
        </div>
    );
}
