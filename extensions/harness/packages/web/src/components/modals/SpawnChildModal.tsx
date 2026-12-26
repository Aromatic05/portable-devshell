import { pickPreferredDriverId } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, type FormEvent } from "react";
import { useI18n } from "../../lib/i18n.js";
import { Badge } from "../ui/Badge.js";
import { Dialog } from "../ui/Dialog.js";
import {
    Btn,
    buildDriverMenuOptions,
    field,
    FieldGrid,
    mkOpts,
    useAsyncAction,
    useDraftState,
} from "../ui/Primitives.js";

export interface SpawnChildModalProps {
    open: boolean;
    parentThread?: C.ThreadRecord;
    drivers: readonly C.DriverStatusEntry[];
    onClose: () => void;
    onSubmit: (input: {
        parentThread: C.ThreadRecord;
        name: string;
        driverInstanceId?: string;
        task: string;
        worktree: boolean;
        executionMode: C.ExecutionMode;
    }) => Promise<void>;
}

const VALID_CHILD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SPAWN_EXEC_OPTS = mkOpts([
    ["local-hybrid", "local-hybrid"],
    ["devshell-strict", "devshell-strict"],
]);
const resolveSpawnDriver = (p: C.ThreadRecord, drivers: readonly C.DriverStatusEntry[]) =>
    drivers.find((e) => e.config.id === p.driverInstanceId && e.config.enabled)?.config.id ??
    pickPreferredDriverId(drivers);

function SpawnChildForm({
    parentThread,
    drivers,
    onClose,
    onSubmit,
}: {
    parentThread: C.ThreadRecord;
    drivers: readonly C.DriverStatusEntry[];
    onClose: () => void;
    onSubmit: SpawnChildModalProps["onSubmit"];
}) {
    const { t } = useI18n();
    const [d, patch] = useDraftState(() => ({
        name: "",
        driverInstanceId: resolveSpawnDriver(parentThread, drivers),
        task: "",
        worktree: false,
        executionMode: parentThread.executionMode,
    }));
    const action = useAsyncAction();
    const touched = useRef(false);

    useEffect(() => {
        if (touched.current || !drivers.length) return;
        const cur = drivers.find((e) => e.config.id === d.driverInstanceId);
        if (!d.driverInstanceId || !cur?.config.enabled) {
            const pref = resolveSpawnDriver(parentThread, drivers);
            if (pref !== d.driverInstanceId) patch({ driverInstanceId: pref });
        }
    }, [drivers, d.driverInstanceId, parentThread, patch]);

    const drvOpts = useMemo(() => buildDriverMenuOptions(drivers, { rich: true }), [drivers, t]);

    const submit = (e: FormEvent) => {
        e.preventDefault();
        const name = d.name.trim();
        if (!VALID_CHILD.test(name)) {
            action.setError(
                t(
                    "Child name must start with a letter/digit and use only letters, digits, '.', '_', or '-'.",
                ),
            );
            return;
        }
        void action.run(async () => {
            await onSubmit({
                parentThread,
                name,
                driverInstanceId: d.driverInstanceId || undefined,
                task: d.task.trim(),
                worktree: d.worktree,
                executionMode: d.executionMode,
            });
            onClose();
        });
    };

    return (
        <form
            id="spawn-child-form"
            onSubmit={submit}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="form-label">{t("Parent Path")}</span>
                <Badge variant="neutral" size="sm" mono dir="ltr">
                    {parentThread.path}
                </Badge>
            </div>
            {action.error && <div className="form-error">{action.error}</div>}
            <FieldGrid
                draft={d}
                patch={(p) => {
                    if ("name" in p) action.setError(undefined);
                    patch(p);
                }}
                size="md"
                rows={[
                    field("name", t("Subagent Name"), {
                        id: "child-name",
                        dir: "ltr",
                        placeholder: "codex-review",
                        required: true,
                        hint: (
                            <span className="mono" dir="ltr">
                                {t("Target path:")} {parentThread.path}/{d.name.trim() || "<name>"}
                            </span>
                        ),
                    }),
                    [
                        field("driverInstanceId", t("Engine Driver"), {
                            id: "child-driver",
                            options: drvOpts,
                            onValue: (v) => {
                                touched.current = true;
                                patch({ driverInstanceId: v });
                            },
                        }),
                        field("executionMode", t("Execution Mode"), {
                            id: "child-mode",
                            options: SPAWN_EXEC_OPTS,
                        }),
                    ],
                    field("task", t("Task Instructions (optional)"), {
                        id: "child-task",
                        type: "textarea",
                        placeholder: t(
                            "Audit diff in packages/web and report edge cases back to parent...",
                        ),
                    }),
                    field("worktree", t("Isolate subagent in dedicated Git worktree"), {
                        type: "switch",
                    }),
                ]}
            />
            <div className="modal-inline-footer">
                <Btn variant="ghost" size="sm" onClick={onClose} disabled={action.busy}>
                    {t("Cancel")}
                </Btn>
                <Btn variant="primary" size="sm" type="submit" disabled={action.busy}>
                    {action.busy ? t("Spawning...") : t("Spawn Subagent")}
                </Btn>
            </div>
        </form>
    );
}

export function SpawnChildModal({
    open,
    parentThread,
    drivers,
    onClose,
    onSubmit,
}: SpawnChildModalProps) {
    const { t } = useI18n();
    if (!parentThread) return null;
    return (
        <Dialog open={open} title={t("Spawn Subagent")} onClose={onClose}>
            {open && (
                <SpawnChildForm
                    parentThread={parentThread}
                    drivers={drivers}
                    onClose={onClose}
                    onSubmit={onSubmit}
                />
            )}
        </Dialog>
    );
}
