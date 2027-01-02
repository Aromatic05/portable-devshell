import type {
    GitConflictOperation,
    PrCheckItem,
    StackedGitActionKind,
} from "@portable-devshell/harness-contracts";
import { memo, useMemo } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import s from "../../styles/Inspector.module.css";
import * as I from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    SelectMenu,
    Tag,
    type BadgeVariant,
    type SelectMenuOption,
} from "../ui/Primitives.js";
import { isSafeHttpUrl } from "./DiffUtils.js";

const CHECK_VARIANT: Readonly<Record<PrCheckItem["status"], BadgeVariant>> = {
    pass: "emerald",
    fail: "rose",
    pending: "amber",
};

const CHECK_SYMBOL: Readonly<Record<PrCheckItem["status"], string>> = {
    pass: "✓",
    fail: "✕",
    pending: "●",
};

const CONFLICT_LABEL: Readonly<Record<GitConflictOperation, string>> = {
    merge: "Merge conflict in progress",
    rebase: "Rebase conflict in progress",
    "cherry-pick": "Cherry-pick conflict in progress",
};

export const GitConflictBanner = memo(function GitConflictBanner({
    operation,
    conflictedPaths,
    canAskAgent,
    busy,
    onAskAgent,
    onContinue,
    onAbort,
}: {
    readonly operation?: GitConflictOperation;
    readonly conflictedPaths: readonly string[];
    readonly canAskAgent: boolean;
    readonly busy?: string;
    readonly onAskAgent: () => void;
    readonly onContinue: () => void;
    readonly onAbort: () => void;
}) {
    const { t } = useI18n();
    if (!operation && conflictedPaths.length === 0) return null;

    const headline = operation ? t(CONFLICT_LABEL[operation]) : t("Unresolved git conflicts");
    return (
        <div className={s.conflictBanner} role="alert" data-testid="git-conflict-banner">
            <div className={s.rowLeft}>
                <I.ShieldAlertIcon size={14} />
                <span className={s.title12}>{headline}</span>
                {conflictedPaths.length > 0 && (
                    <Tag variant="rose" mono>
                        {t("{count} conflicted", { count: conflictedPaths.length })}
                    </Tag>
                )}
            </div>
            <div className={s.inlineActions}>
                {canAskAgent && (
                    <Btn
                        size="xs"
                        variant="warning"
                        icon={<I.SparklesIcon size={11} />}
                        disabled={Boolean(busy)}
                        onClick={onAskAgent}
                    >
                        {t("Ask Agent to Resolve")}
                    </Btn>
                )}
                {operation && (
                    <>
                        <Btn
                            size="xs"
                            variant="secondary"
                            disabled={Boolean(busy)}
                            onClick={onContinue}
                        >
                            {t("Continue")}
                        </Btn>
                        <ConfirmButton
                            size="xs"
                            variant="ghost"
                            label={t("Abort")}
                            confirmLabel={t("Confirm Abort")}
                            disabled={Boolean(busy)}
                            onConfirm={onAbort}
                        />
                    </>
                )}
            </div>
        </div>
    );
});

export const PrChecksBar = memo(function PrChecksBar({
    checks,
    canAskAgent,
    busy,
    onFixFailed,
}: {
    readonly checks: readonly PrCheckItem[];
    readonly canAskAgent: boolean;
    readonly busy?: boolean;
    readonly onFixFailed: (failed: readonly PrCheckItem[]) => void;
}) {
    const { t } = useI18n();
    const failed = useMemo(() => checks.filter((c) => c.status === "fail"), [checks]);
    if (checks.length === 0) return null;

    return (
        <div className={s.prChecksBar} data-testid="pr-checks-bar">
            <div className={s.prCheckPills}>
                {checks.map((c, idx) => {
                    const key = `${c.name}:${c.detailsUrl ?? idx}`;
                    const pill = (
                        <Tag key={key} variant={CHECK_VARIANT[c.status]}>
                            {CHECK_SYMBOL[c.status]} {c.name}
                        </Tag>
                    );
                    return isSafeHttpUrl(c.detailsUrl) ? (
                        <a
                            key={key}
                            href={c.detailsUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={s.prCheckLink}
                            title={c.conclusion ? `${c.name}: ${c.conclusion}` : c.name}
                        >
                            {pill}
                        </a>
                    ) : (
                        pill
                    );
                })}
            </div>
            {failed.length > 0 && canAskAgent && (
                <Btn
                    size="xs"
                    variant="danger"
                    icon={<I.WrenchIcon size={11} />}
                    disabled={busy}
                    onClick={() => onFixFailed(failed)}
                >
                    {t(busy ? "Fetching CI log..." : "Fix Failed CI with Agent")}
                </Btn>
            )}
        </div>
    );
});

const STACKED_LABELS: Readonly<Record<StackedGitActionKind, readonly [string, string]>> = {
    commit: ["Commit", "Committing..."],
    commit_push: ["Commit & Push", "Pushing..."],
    commit_push_pr: ["Commit, Push & PR", "Creating PR..."],
};

export const StackedCommitControls = memo(function StackedCommitControls({
    action,
    onActionChange,
    busy,
    canCommit,
    canPush,
    onRunStacked,
    onPush,
}: {
    readonly action: StackedGitActionKind;
    readonly onActionChange: (action: StackedGitActionKind) => void;
    readonly busy?: string;
    readonly canCommit: boolean;
    readonly canPush: boolean;
    readonly onRunStacked: () => void;
    readonly onPush: () => void;
}) {
    const { t } = useI18n();
    const actionOpts = useMemo<readonly SelectMenuOption<StackedGitActionKind>[]>(
        () =>
            (["commit", "commit_push", "commit_push_pr"] as const).map((value) => ({
                value,
                label: t(STACKED_LABELS[value][0]),
            })),
        [t],
    );
    const runLabel = t(STACKED_LABELS[action][busy === "cm" ? 1 : 0]);

    return (
        <div className={s.inlineActions}>
            <SelectMenu<StackedGitActionKind>
                value={action}
                options={actionOpts}
                ariaLabel={t("Commit pipeline action")}
                align="right"
                onChange={onActionChange}
            />
            <Btn
                size="xs"
                variant="primary"
                icon={<I.SendIcon size={11} />}
                disabled={!canCommit || Boolean(busy)}
                onClick={onRunStacked}
            >
                {runLabel}
            </Btn>
            {action === "commit" && (
                <Btn
                    size="xs"
                    variant="secondary"
                    disabled={!canPush || Boolean(busy)}
                    onClick={onPush}
                >
                    {t(busy === "ps" ? "Pushing..." : "Push")}
                </Btn>
            )}
        </div>
    );
});
