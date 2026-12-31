import type { ApprovalProfile, ExecutionMode } from "@portable-devshell/harness-contracts";
import { useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";

import { useHarness, useI18n } from "../../context/HarnessContext.js";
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
import { Popover } from "../ui/Popover.js";
import styles from "../../styles/Chat.module.css";

export interface PermissionsControlsProps {
    readonly approvalProfile: ApprovalProfile;
    readonly executionMode: ExecutionMode;
    readonly supportsStrictMode: boolean;
    readonly isRemoteWorkspace?: boolean;
    readonly onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    readonly onChangeExecutionMode: (mode: ExecutionMode) => void;
    readonly compact?: boolean;
}

export interface ComposerPermissionsPopoverProps extends PermissionsControlsProps {
    readonly open: boolean;
    readonly anchorRef: RefObject<HTMLElement | null>;
    readonly extraRefs?: readonly RefObject<HTMLElement | null>[];
    readonly onClose: () => void;
    readonly projectId?: string;
}

type RadioOpt<T extends string> = readonly [T, string, (sz: number) => ReactNode, string];

const APPROVAL_OPTS: readonly RadioOpt<ApprovalProfile>[] = [
    [
        "plan",
        "Plan",
        (sz) => <FileIcon size={sz} />,
        "Read-only exploration and planning. File writes and shell execution are blocked.",
    ],
    [
        "ask",
        "Supervised",
        (sz) => <ShieldIcon size={sz} />,
        "Prompt for your confirmation before editing files or running shell commands.",
    ],
    [
        "workspace-auto",
        "Workspace",
        (sz) => <FolderIcon size={sz} />,
        "Auto-approve edits and commands inside this workspace; ask before external actions.",
    ],
    [
        "auto",
        "Full Auto",
        (sz) => <SparklesIcon size={sz} />,
        "Execute all tool calls and shell commands autonomously without approval prompts.",
    ],
];

const EXEC_OPTS: readonly RadioOpt<ExecutionMode>[] = [
    [
        "devshell-strict",
        "Full DevShell",
        (sz) => <LockIcon size={sz} />,
        "Route all file and shell tools strictly through the DevShell environment bridge.",
    ],
    [
        "local-hybrid",
        "Hybrid",
        (sz) => <TerminalIcon size={sz} />,
        "Combine DevShell environment tools with the driver's native built-in tools.",
    ],
    [
        "local-only",
        "Off",
        (sz) => <XIcon size={sz} />,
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

function PermRadioGroup<T extends string>(p: {
    readonly title: string;
    readonly ariaLabel: string;
    readonly cols: 3 | 4;
    readonly options: readonly RadioOpt<T>[];
    readonly value: T;
    readonly compact: boolean;
    readonly wrapItems?: boolean;
    readonly isDisabled?: (i: number) => boolean;
    readonly descOverride?: (shown: T) => string | undefined;
    readonly onChange: (val: T) => void;
    readonly footer?: ReactNode;
}) {
    const { t } = useI18n();
    const refs = useRef<Array<HTMLButtonElement | null>>([]);
    const [preview, setPreview] = useState<T | undefined>();
    const iconSz = p.compact ? 13 : 12;
    const isDis = p.isDisabled ?? (() => false);
    const shown = preview ?? p.value;
    const desc = p.descOverride?.(shown) ?? t(p.options.find(([v]) => v === shown)?.[3] ?? "");
    const colsClass = p.cols === 4 ? styles.composerPermSegmented4 : styles.composerPermSegmented3;

    const inner = (
        <>
            <div
                className={
                    p.compact ? styles.composerMobileSheetLabel : styles.composerPermSectionLabel
                }
            >
                {t(p.title)}
            </div>
            <div
                className={`${styles.composerPermSegmented} ${colsClass}`}
                role="radiogroup"
                aria-label={t(p.ariaLabel)}
                onMouseLeave={p.compact ? undefined : () => setPreview(undefined)}
            >
                {p.options.map(([val, label, icon], idx) => {
                    const sel = p.value === val;
                    const dis = isDis(idx);
                    const btn = (
                        <button
                            key={p.wrapItems && !p.compact ? undefined : val}
                            ref={(el) => {
                                refs.current[idx] = el;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={sel}
                            disabled={dis}
                            tabIndex={p.compact ? undefined : sel && !dis ? 0 : -1}
                            className={`${styles.composerPermSegBtn}${sel ? ` ${styles.composerPermSegBtnActive}` : ""}${dis ? ` ${styles.composerPermSegBtnDisabled}` : ""}`}
                            onClick={() => {
                                if (!dis) p.onChange(val);
                            }}
                            onMouseEnter={
                                p.compact || p.wrapItems ? undefined : () => setPreview(val)
                            }
                            onFocus={p.compact ? undefined : () => setPreview(val)}
                            onBlur={p.compact ? undefined : () => setPreview(undefined)}
                            onKeyDown={(e) => {
                                const n = navRadio(e, idx, p.options.length, isDis);
                                if (n === undefined) return;
                                e.preventDefault();
                                const v = p.options[n]![0];
                                p.onChange(v);
                                if (!p.compact) setPreview(v);
                                refs.current[n]?.focus();
                            }}
                        >
                            <span className={styles.composerPermSegIcon}>{icon(iconSz)}</span>
                            <span className={styles.composerPermSegLabel}>{t(label)}</span>
                        </button>
                    );
                    return p.wrapItems && !p.compact ? (
                        <span
                            key={val}
                            className={styles.composerPermSegWrap}
                            onMouseEnter={() => setPreview(val)}
                        >
                            {btn}
                        </span>
                    ) : (
                        btn
                    );
                })}
            </div>
            {!p.compact && <p className={styles.composerPermDesc}>{desc}</p>}
            {p.footer}
        </>
    );

    return p.compact ? inner : <div className={styles.composerPermSection}>{inner}</div>;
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
    return (
        <>
            <PermRadioGroup
                title="Permissions"
                ariaLabel="Approval profile"
                cols={4}
                options={APPROVAL_OPTS}
                value={approvalProfile}
                compact={compact}
                onChange={onChangeApprovalProfile}
            />
            {!compact && <div className={styles.composerPermDivider} />}
            <PermRadioGroup
                title="DevShell Tools"
                ariaLabel="DevShell tools mode"
                cols={3}
                options={EXEC_OPTS}
                value={executionMode}
                compact={compact}
                wrapItems
                isDisabled={(i) => EXEC_OPTS[i]?.[0] === "devshell-strict" && !supportsStrictMode}
                descOverride={(shown) =>
                    shown === "devshell-strict" && !supportsStrictMode
                        ? t("Unavailable for this driver — requires disabling built-in tools.")
                        : undefined
                }
                onChange={onChangeExecutionMode}
                footer={
                    isRemoteWorkspace &&
                    executionMode === "local-only" && (
                        <div
                            className={styles.composerPermWarning}
                            role="status"
                            data-testid={compact ? undefined : "composer-perm-remote-warning"}
                        >
                            <ShieldAlertIcon size={13} className={styles.composerPermWarningIcon} />
                            <span>
                                {t(
                                    "Remote workspace: DevShell off disables remote file/shell access.",
                                )}
                            </span>
                        </div>
                    )
                }
            />
        </>
    );
}

export function ComposerPermissionsPopover({
    open,
    anchorRef,
    extraRefs,
    onClose,
    projectId,
    ...controls
}: ComposerPermissionsPopoverProps) {
    const { openSettings } = useHarness();
    const { t } = useI18n();
    return (
        <Popover
            open={open}
            anchorRef={anchorRef}
            extraRefs={extraRefs}
            onClose={onClose}
            placement="top"
            align="right"
            gap={8}
            width={316}
            estHeight={300}
            minFlipHeight={200}
            role="dialog"
            ariaLabel={t("Permissions and DevShell tools")}
            testId="composer-perm-popover"
            className={styles.composerPermPopover}
        >
            <PermissionsControls {...controls} />
            <div className={styles.composerPermDivider} />
            <div className="h-between" style={{ padding: "2px 4px" }}>
                <button
                    type="button"
                    className="h-btn h-btn-ghost h-btn-xs"
                    onClick={() => {
                        onClose();
                        openSettings(projectId ? "projects" : "general", projectId);
                    }}
                >
                    {t("Manage permission rules →")}
                </button>
            </div>
        </Popover>
    );
}
