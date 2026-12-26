import type * as C from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ButtonHTMLAttributes,
    type DependencyList,
    type ReactNode,
} from "react";
import * as Fmt from "../../lib/format.js";
import { t, useI18n } from "../../lib/i18n.js";
import { Badge, type BadgeVariant } from "./Badge.js";
import { Button, type ButtonSize, type ButtonVariant } from "./Button.js";
import * as Ic from "./Icons.js";
import { Input, Textarea } from "./Input.js";
import { PopoverMenu, type PopoverMenuOption } from "./PopoverMenu.js";
import { Switch } from "./Switch.js";

export function useDraftState<T extends object>(
    initial: T | (() => T),
): [T, (patch: Partial<T> | ((prev: T) => T)) => void, (next?: T) => void] {
    const [draft, setDraft] = useState<T>(initial);
    const ref = useRef(initial);
    ref.current = initial;
    const patch = useCallback(
        (u: Partial<T> | ((p: T) => T)) =>
            setDraft((p) => (typeof u === "function" ? u(p) : { ...p, ...u })),
        [],
    );
    const reset = useCallback(
        (next?: T) =>
            setDraft(
                next ??
                    (typeof ref.current === "function" ? (ref.current as () => T)() : ref.current),
            ),
        [],
    );
    return [draft, patch, reset];
}

export function useAsyncAction() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | undefined>();
    const [hint, setHint] = useState<string | undefined>();
    const clear = useCallback(() => {
        setError(undefined);
        setHint(undefined);
    }, []);
    const run = useCallback(
        async <R,>(
            fn: () => Promise<R>,
            opts?: { successHint?: string; onError?: (msg: string) => void; rethrow?: boolean },
        ): Promise<R | undefined> => {
            setBusy(true);
            setError(undefined);
            setHint(undefined);
            try {
                const res = await fn();
                if (opts?.successHint) setHint(opts.successHint);
                return res;
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                setError(msg);
                opts?.onError?.(msg);
                if (opts?.rethrow) throw err;
                return undefined;
            } finally {
                setBusy(false);
            }
        },
        [],
    );
    return { busy, error, hint, setError, setHint, clear, run };
}

export function useDebouncedQuery<T>(
    enabled: boolean,
    deps: DependencyList,
    loader: () => Promise<T>,
    delayMs = 150,
) {
    const [data, setData] = useState<T | undefined>();
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | undefined>();
    const [nonce, setNonce] = useState(0);
    const loaderRef = useRef(loader);
    loaderRef.current = loader;
    const reqRef = useRef(0);
    const reload = useCallback(() => setNonce((n) => n + 1), []);

    useEffect(() => {
        if (!enabled) {
            setLoading(false);
            return undefined;
        }
        let dead = false;
        const id = ++reqRef.current;
        const ok = () => !dead && reqRef.current === id;
        const exec = () => {
            setLoading(true);
            setError(undefined);
            void loaderRef
                .current()
                .then((res) => ok() && setData(res))
                .catch((e: unknown) => ok() && setError(e instanceof Error ? e.message : String(e)))
                .finally(() => ok() && setLoading(false));
        };
        if (delayMs <= 0) {
            exec();
            return () => {
                dead = true;
            };
        }
        const timer = window.setTimeout(exec, delayMs);
        return () => {
            dead = true;
            window.clearTimeout(timer);
        };
    }, [enabled, delayMs, nonce, ...deps]);

    return { data, loading, error, reload };
}

export function useCopyFeedback(resetMs = 1600) {
    const [copied, setCopied] = useState(false);
    const timer = useRef<number | null>(null);
    useEffect(
        () => () => {
            if (timer.current !== null) window.clearTimeout(timer.current);
        },
        [],
    );
    const copy = useCallback(
        (text: string) => {
            if (typeof navigator !== "undefined" && navigator.clipboard)
                void navigator.clipboard.writeText(text).catch(() => {});
            setCopied(true);
            if (timer.current !== null) window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), resetMs);
        },
        [resetMs],
    );
    return { copied, copy };
}

export function useQuotaCooldown(ul?: C.DriverUsageLimits, active = true) {
    const [nowMs, setNowMs] = useState(() => Date.now());
    const until = useMemo(() => {
        const ts = [ul?.nextAllowedAt, ul?.backoffUntil]
            .map((v) => (v ? Date.parse(v) : Number.NaN))
            .filter((n) => !Number.isNaN(n));
        return ts.length ? Math.max(...ts) : undefined;
    }, [ul?.nextAllowedAt, ul?.backoffUntil]);
    const cooldownSec = until && until > nowMs ? Math.ceil((until - nowMs) / 1000) : 0;

    useEffect(() => {
        if (!active || !ul) return undefined;
        const cur = Date.now();
        setNowMs(cur);
        const id = window.setInterval(
            () => setNowMs(Date.now()),
            until && until > cur ? 1_000 : 30_000,
        );
        return () => window.clearInterval(id);
    }, [active, ul, until]);

    const refreshNow = useCallback(() => setNowMs(Date.now()), []);
    return { cooldownSec, nowMs, refreshNow };
}

export const formatCooldown = (s: number): string =>
    s < 60 ? `${s}s` : s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 60)}m`;

export const formatCheckedAgo = (iso?: string, nowMs = Date.now()): string | undefined => {
    const r = Fmt.formatRelativeTime(iso, nowMs);
    return r
        ? r === "now"
            ? t("Checked just now")
            : t("Checked {rel} ago", { rel: r })
        : undefined;
};

export const parseCommaList = (raw: string): string[] =>
    raw
        .split(/[\n,]+/u)
        .map((s) => s.trim())
        .filter(Boolean);

export const parseTable = (raw: string): string[][] =>
    raw
        .trim()
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => l.split("|").map((s) => s.trim()));

export const mkOpts = (
    pairs: ReadonlyArray<readonly [string, string, string?]>,
): readonly PopoverMenuOption[] =>
    pairs.map(([value, label, description]) => ({ value, label, description }));

export const translateOpts = (
    opts: readonly PopoverMenuOption[],
    tr: (k: string) => string = t,
): readonly PopoverMenuOption[] =>
    opts.map((o) => ({
        ...o,
        label: tr(o.label),
        ...(o.description ? { description: tr(o.description) } : {}),
    }));

export const APPROVAL_OPTS: readonly PopoverMenuOption[] = mkOpts([
    ["plan", "Plan", "Read-only planning"],
    ["supervised", "Supervised", "Approve writes & commands"],
    ["workspace-auto", "Workspace Auto", "Auto-allow workspace edits"],
    ["full-auto", "Full Access", "Unattended full access"],
]);

export const EXEC_OPTS: readonly PopoverMenuOption[] = mkOpts([
    ["local-hybrid", "Hybrid", "DevShell + driver native tools"],
    ["devshell-strict", "Full DevShell", "All file & shell calls via DevShell"],
    ["devshell-disabled", "DevShell Off", "Disable DevShell tool bridge"],
]);

export const REASONING_OPTS: readonly PopoverMenuOption[] = mkOpts([
    ["none", "None"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra High"],
    ["max", "Max"],
]);

export function collectDriverModels(entry?: C.DriverStatusEntry): readonly C.ModelDescriptor[] {
    if (!entry) return [];
    const seen = new Set<string>();
    const out: C.ModelDescriptor[] = [];
    const add = (m: C.ModelDescriptor) => {
        if (m.id && !seen.has(m.id)) {
            seen.add(m.id);
            out.push(m);
        }
    };
    entry.models?.forEach(add);
    entry.config.models?.forEach((id) => add({ id: id.trim(), isCustom: true }));
    if (entry.config.model?.trim()) add({ id: entry.config.model.trim(), isDefault: true });
    return out;
}

export const Dot = (p: { status: string; className?: string; title?: string }) => (
    <span
        className={`status-dot status-dot--${p.status}${p.className ? ` ${p.className}` : ""}`}
        title={p.title}
        aria-hidden={p.title ? undefined : true}
    />
);

export const Monogram = (p: { name: string; lg?: boolean }) => (
    <span
        className={`project-monogram${p.lg ? " project-monogram--lg" : ""} project-monogram--${Fmt.getMonogramTone(p.name)}`}
        aria-hidden="true"
    >
        {Fmt.getProjectMonogram(p.name)}
    </span>
);

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: ButtonVariant;
    size?: ButtonSize;
    icon?: ReactNode;
    testId?: string;
};

export const Btn = ({
    variant = "secondary",
    size = "xs",
    icon,
    testId,
    children,
    ...rest
}: BtnProps) => (
    <Button variant={variant} size={size} data-testid={testId} {...rest}>
        {icon}
        {children !== undefined && <span>{children}</span>}
    </Button>
);

type IconBtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    label: string;
    title?: string;
    variant?: ButtonVariant;
    testId?: string;
};

export const IconBtn = ({
    label,
    title,
    variant = "ghost",
    testId,
    children,
    ...rest
}: IconBtnProps) => (
    <Button
        variant={variant}
        size="icon"
        aria-label={label}
        title={title ?? label}
        data-testid={testId}
        {...rest}
    >
        {children}
    </Button>
);

export const Tag = (p: { variant?: BadgeVariant; mono?: boolean; children: ReactNode }) => (
    <Badge variant={p.variant ?? "neutral"} size="xs" mono={p.mono}>
        {p.children}
    </Badge>
);

interface ConfirmButtonProps {
    label?: string;
    confirmLabel?: string;
    onConfirm: () => unknown;
    disabled?: boolean;
    variant?: ButtonVariant;
    size?: ButtonSize;
    icon?: ReactNode;
    iconOnly?: boolean;
    ariaLabel?: string;
    title?: string;
    testId?: string;
    confirmTestId?: string;
}

export function ConfirmButton(p: ConfirmButtonProps) {
    const { t } = useI18n();
    const [armed, setArmed] = useState(false);
    const sz = p.size ?? "xs";
    if (armed) {
        return (
            <span className="settings-inline-confirm">
                <Btn
                    variant="ghost"
                    size={sz}
                    disabled={p.disabled}
                    onClick={() => setArmed(false)}
                >
                    {t("Cancel")}
                </Btn>
                <Btn
                    variant="danger"
                    size={sz}
                    disabled={p.disabled}
                    testId={p.confirmTestId}
                    onClick={() => {
                        setArmed(false);
                        void p.onConfirm();
                    }}
                >
                    {p.confirmLabel ?? t("Confirm")}
                </Btn>
            </span>
        );
    }
    if (p.iconOnly) {
        return (
            <IconBtn
                label={p.ariaLabel ?? p.label ?? t("Delete")}
                title={p.title ?? p.ariaLabel ?? p.label}
                variant={p.variant ?? "ghost"}
                disabled={p.disabled}
                testId={p.testId}
                onClick={() => setArmed(true)}
            >
                {p.icon ?? <Ic.TrashIcon size={13} />}
            </IconBtn>
        );
    }
    return (
        <Btn
            variant={p.variant ?? "ghost"}
            size={sz}
            icon={p.icon}
            disabled={p.disabled}
            aria-label={p.ariaLabel}
            title={p.title}
            testId={p.testId}
            onClick={() => setArmed(true)}
        >
            {p.label}
        </Btn>
    );
}

interface FieldRowProps {
    label?: ReactNode;
    htmlFor?: string;
    hint?: ReactNode;
    error?: ReactNode;
    optional?: boolean;
    inline?: boolean;
    id?: string;
    className?: string;
    children: ReactNode;
}

export function FieldRow(p: FieldRowProps) {
    const { t } = useI18n();
    const cls = `ui-field${p.inline ? " ui-field--inline" : ""}${p.className ? ` ${p.className}` : ""}`;
    return (
        <div id={p.id} className={cls}>
            {p.label !== undefined && (
                <label className="ui-field-label" htmlFor={p.htmlFor}>
                    <span>{p.label}</span>
                    {p.optional && <span className="ui-field-optional">{t("optional")}</span>}
                </label>
            )}
            <div className="ui-field-control">{p.children}</div>
            {p.hint !== undefined && <div className="ui-field-hint">{p.hint}</div>}
            {p.error !== undefined && (
                <div className="ui-field-error" role="alert">
                    {p.error}
                </div>
            )}
        </div>
    );
}

interface CopyButtonProps {
    text: string;
    label?: string;
    copiedLabel?: string;
    title?: string;
    variant?: ButtonVariant;
    size?: ButtonSize;
    iconOnly?: boolean;
    className?: string;
    testId?: string;
}

export function CopyButton(p: CopyButtonProps) {
    const { t } = useI18n();
    const { copied, copy } = useCopyFeedback();
    const lbl = p.label ?? t("Copy");
    return (
        <Button
            variant={p.variant ?? "ghost"}
            size={p.iconOnly ? "icon" : (p.size ?? "xs")}
            title={p.title ?? lbl}
            aria-label={p.iconOnly ? (p.title ?? lbl) : undefined}
            className={p.className}
            data-testid={p.testId}
            onClick={() => copy(p.text)}
        >
            {copied ? <Ic.CheckIcon size={13} /> : <Ic.CopyIcon size={13} />}
            {!p.iconOnly && <span>{copied ? (p.copiedLabel ?? t("Copied")) : lbl}</span>}
        </Button>
    );
}

interface EndpointCopyBoxProps {
    label: string;
    url: string;
    curl?: string;
    hint?: string;
    preview?: boolean;
    compact?: boolean;
    testId?: string;
    urlTestId?: string;
}

export function EndpointCopyBox(p: EndpointCopyBoxProps) {
    const { t } = useI18n();
    return (
        <div
            className={`bots-endpoint-box${p.compact ? " bots-endpoint-box--compact" : ""}`}
            data-testid={p.testId}
        >
            <div className="bots-endpoint-head">
                <div className="bots-endpoint-label-wrap">
                    <span className="bots-endpoint-label">{p.label}</span>
                    {p.preview && <Tag>{t("Preview")}</Tag>}
                </div>
                <div className="bots-endpoint-actions">
                    <CopyButton
                        text={p.url}
                        label={t("Copy URL")}
                        copiedLabel={t("Copied!")}
                        variant="secondary"
                    />
                    {p.curl && (
                        <CopyButton
                            text={p.curl}
                            label={t("Copy curl")}
                            copiedLabel={t("Copied!")}
                            variant="ghost"
                        />
                    )}
                </div>
            </div>
            <code className="bots-endpoint-url mono" dir="ltr" data-testid={p.urlTestId}>
                {p.url}
            </code>
            {p.curl && (
                <details className="bots-curl-details">
                    <summary className="bots-curl-summary">{t("curl snippet")}</summary>
                    <pre className="bots-curl-code mono">{p.curl}</pre>
                </details>
            )}
            {p.hint && <p className="bots-endpoint-hint">{p.hint}</p>}
        </div>
    );
}

export interface FieldDef<T extends object> {
    key: keyof T & string;
    label: string;
    id?: string;
    wrapperId?: string;
    type?: "text" | "password" | "number" | "textarea" | "menu" | "switch";
    placeholder?: string;
    dir?: "ltr" | "rtl" | "auto";
    required?: boolean;
    disabled?: boolean;
    maxLength?: number;
    rows?: number;
    size?: "sm" | "md";
    ariaLabel?: string;
    testId?: string;
    options?: readonly PopoverMenuOption[];
    hint?: ReactNode;
    description?: string;
    onValue?: (val: string) => void;
}

export type FieldSpec<T extends object> =
    false | null | undefined | { render: ReactNode; key: string } | FieldDef<T>;

export const field = <T extends object>(
    key: keyof T & string,
    label: string,
    opts?: Omit<FieldDef<T>, "key" | "label">,
): FieldDef<T> => ({ key, label, ...opts });

export const fld = <T extends object>(
    key: keyof T & string,
    label: string,
    id?: string,
    placeholder?: string,
    opts?: Omit<FieldDef<T>, "key" | "label" | "id" | "placeholder">,
): FieldDef<T> => ({ key, label, id, placeholder, ...opts });

export const menuFld = <T extends object>(
    key: keyof T & string,
    label: string,
    id: string,
    options: readonly PopoverMenuOption[],
    opts?: Omit<FieldDef<T>, "key" | "label" | "id" | "options" | "type">,
): FieldDef<T> => ({ key, label, id, type: "menu", options, ...opts });

export const swFld = <T extends object>(
    key: keyof T & string,
    label: string,
    opts?: Omit<FieldDef<T>, "key" | "label" | "type">,
): FieldDef<T> => ({ key, label, type: "switch", ...opts });

export function FieldGrid<T extends object>(p: {
    draft: T;
    patch: (u: Partial<T>) => void;
    rows: readonly (FieldSpec<T> | readonly FieldSpec<T>[])[];
    rowClass?: string;
    size?: "sm" | "md";
}) {
    const defSize = p.size ?? "sm";
    const one = (raw: FieldSpec<T>, idx: number): ReactNode => {
        if (!raw) return null;
        if ("render" in raw)
            return (
                <div key={raw.key} className="ui-field">
                    {raw.render}
                </div>
            );
        const val = p.draft[raw.key];
        const kind = raw.type ?? (raw.options ? "menu" : "text");
        if (kind === "switch") {
            return (
                <Switch
                    key={raw.key}
                    id={raw.id}
                    checked={Boolean(val)}
                    disabled={raw.disabled}
                    label={raw.label}
                    description={raw.description}
                    onChange={(v) => p.patch({ [raw.key]: v } as Partial<T>)}
                />
            );
        }
        const setStr = (v: string) =>
            raw.onValue ? raw.onValue(v) : p.patch({ [raw.key]: v } as Partial<T>);
        const str = String(val ?? "");
        const common = {
            id: raw.id,
            placeholder: raw.placeholder,
            dir: raw.dir,
            required: raw.required,
            disabled: raw.disabled,
            "aria-label": raw.ariaLabel,
            "data-testid": raw.testId,
            value: str,
        };
        const ctl =
            kind === "textarea" ? (
                <Textarea
                    {...common}
                    rows={raw.rows ?? 3}
                    onChange={(e) => setStr(e.target.value)}
                />
            ) : kind === "menu" ? (
                <PopoverMenu
                    id={raw.id}
                    ariaLabel={raw.ariaLabel ?? raw.label}
                    size={raw.size ?? defSize}
                    disabled={raw.disabled}
                    value={str}
                    options={raw.options ?? []}
                    onChange={setStr}
                />
            ) : (
                <Input
                    {...common}
                    type={kind}
                    size={raw.size ?? defSize}
                    maxLength={raw.maxLength}
                    onChange={(e) => setStr(e.target.value)}
                />
            );
        return (
            <FieldRow
                key={raw.key || idx}
                id={raw.wrapperId}
                label={raw.label}
                htmlFor={raw.id}
                hint={raw.hint}
            >
                {ctl}
            </FieldRow>
        );
    };
    return (
        <>
            {p.rows.map((row, i) =>
                Array.isArray(row) ? (
                    <div key={i} className={p.rowClass ?? "form-row"}>
                        {row.map((c, ci) => one(c, ci))}
                    </div>
                ) : (
                    one(row as FieldSpec<T>, i)
                ),
            )}
        </>
    );
}

export function buildInstanceMenuOptions(
    instances: readonly C.InstanceStatusEntry[],
    opts?: { current?: string; primaryName?: string; includeCustom?: string },
): PopoverMenuOption[] {
    const list: PopoverMenuOption[] = instances.map((i) => ({
        value: i.name,
        label: i.name,
        description: [
            i.ready ? t("Ready") : t("Offline"),
            opts?.primaryName === i.name ? t("Primary") : "",
            i.homeDirectory ?? "",
        ]
            .filter(Boolean)
            .join(" · "),
        icon: <Dot status={i.ready ? "completed" : "failed"} />,
    }));
    if (opts?.current && !list.some((o) => o.value === opts.current))
        list.unshift({ value: opts.current, label: opts.current, description: t("Custom") });
    if (opts?.includeCustom)
        list.push({
            value: opts.includeCustom,
            label: t("Custom instance…"),
            description: t("Type any DevShell instance name"),
        });
    return list;
}

export function buildDriverMenuOptions(
    drivers: readonly C.DriverStatusEntry[],
    opts?: string | { autoLabel?: string; rich?: boolean },
): PopoverMenuOption[] {
    const rich = typeof opts === "object" && opts.rich === true;
    const autoLabel =
        typeof opts === "string"
            ? t(opts)
            : t(opts?.autoLabel ?? (rich ? "Auto" : "Auto (Workspace default)"));
    const list = rich
        ? drivers
        : [...drivers].sort((a, b) => Number(b.config.enabled) - Number(a.config.enabled));
    const first = drivers.find((d) => d.config.enabled) ?? drivers[0];
    return [
        {
            value: "",
            label: autoLabel,
            description: rich
                ? t("Best available enabled driver")
                : first
                  ? t("Defaults to {name}", { name: first.config.name })
                  : undefined,
        },
        ...list.map((d) => {
            const glyph = (
                <Ic.ProviderGlyph
                    driver={d.config.driver}
                    hint={`${d.config.name} ${d.config.command ?? ""}`}
                    size={13}
                />
            );
            const dot = !d.config.enabled ? "idle" : d.available ? "completed" : "failed";
            const status = !d.config.enabled
                ? t("Disabled")
                : d.available
                  ? t("Ready")
                  : t("Unavailable");
            return {
                value: d.config.id,
                label: d.config.name,
                description: rich
                    ? `${Fmt.formatDriverLabel(d.config.driver)} · ${status}`
                    : `${Fmt.formatDriverLabel(d.config.driver)}${d.config.enabled ? "" : ` · ${t("Disabled")}`}`,
                disabled: rich ? !d.config.enabled : undefined,
                icon: rich ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        <Dot status={dot} />
                        {glyph}
                    </span>
                ) : (
                    glyph
                ),
            };
        }),
    ];
}

const MEM_VARIANT: Record<C.MemoryScope, BadgeVariant> = {
    global: "violet",
    project: "blue",
    thread: "emerald",
};

type UpsertMemInput = {
    scope: C.MemoryScope;
    projectId?: string;
    threadId?: string;
    key: string;
    title: string;
    content: string;
    tags: string[];
    sourceThreadPath?: string;
};

interface MemoryManagerProps {
    memories: readonly C.MemoryRecord[];
    fixedProject?: C.ProjectRecord;
    projects?: readonly C.ProjectRecord[];
    activeThread?: C.ThreadRecord;
    onUpsertMemory: (input: UpsertMemInput) => Promise<void>;
    onDeleteMemory: (memoryId: string) => Promise<void>;
    onFeedback?: (hint?: string, err?: string) => void;
    testId?: string;
    id?: string;
}

function MemoryCard(p: {
    item: C.MemoryRecord;
    pfx: string;
    lblScope: string;
    editing: boolean;
    busy: boolean;
    draft: { editTitle: string; editContent: string; editTags: string };
    patch: (
        u: Partial<{ editTitle: string; editContent: string; editTags: string; editingId: string }>,
    ) => void;
    onStartEdit: () => void;
    onSaveEdit: () => void;
    onDelete: () => void;
}) {
    const { t } = useI18n();
    const { item, pfx } = p;
    if (p.editing) {
        const rows = [
            fld("editTitle", t("Title"), `${pfx}-edit-title-${item.id}`, undefined, {
                required: true,
            }),
            fld("editContent", t("Content"), `${pfx}-edit-content-${item.id}`, undefined, {
                type: "textarea",
                required: true,
            }),
            fld("editTags", t("Tags (comma separated)"), `${pfx}-edit-tags-${item.id}`),
        ];
        return (
            <div className="settings-card memory-card">
                <form
                    className="settings-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        p.onSaveEdit();
                    }}
                >
                    <div className="memory-card-key mono" dir="ltr">
                        {item.key}
                    </div>
                    <FieldGrid draft={p.draft} patch={p.patch} rows={rows} />
                    <div className="settings-form-actions">
                        <Btn variant="ghost" onClick={() => p.patch({ editingId: "" })}>
                            {t("Cancel")}
                        </Btn>
                        <Btn variant="primary" type="submit" disabled={p.busy}>
                            {p.busy ? t("Saving...") : t("Save Changes")}
                        </Btn>
                    </div>
                </form>
            </div>
        );
    }
    return (
        <div className="settings-card memory-card">
            <div className="memory-card-top">
                <div className="memory-card-title-row">
                    <span className="memory-card-title">{item.title}</span>
                    <Tag variant={MEM_VARIANT[item.scope]}>
                        {t(item.scope[0]!.toUpperCase() + item.scope.slice(1))}
                    </Tag>
                </div>
                <div className="settings-card-actions">
                    <IconBtn
                        label={`Edit ${p.lblScope}memory ${item.key}`}
                        title={t("Edit memory")}
                        onClick={p.onStartEdit}
                    >
                        <Ic.PencilIcon size={12} />
                    </IconBtn>
                    <IconBtn
                        label={`Delete ${p.lblScope}memory ${item.key}`}
                        title={t("Delete memory")}
                        onClick={p.onDelete}
                    >
                        <Ic.TrashIcon size={13} />
                    </IconBtn>
                </div>
            </div>
            <div className="memory-card-key mono" dir="ltr">
                {item.key}
            </div>
            <div className="memory-card-body">{item.content}</div>
            {(item.tags.length > 0 || item.sourceThreadPath) && (
                <div className="memory-card-footer">
                    <div className="memory-tag-row">
                        {item.tags.map((t) => (
                            <Tag key={t}>#{t}</Tag>
                        ))}
                    </div>
                    {item.sourceThreadPath && (
                        <span className="mono memory-source-path" dir="ltr">
                            {item.sourceThreadPath}
                        </span>
                    )}
                </div>
            )}
        </div>
    );
}

export function MemoryManager(p: MemoryManagerProps) {
    const { t } = useI18n();
    const projects = p.projects ?? [];
    const defPid = p.fixedProject?.id ?? p.activeThread?.projectId ?? projects[0]?.id ?? "";
    const [m, patch] = useDraftState(() => ({
        filter: "all" as "all" | C.MemoryScope,
        query: "",
        showAdd: false,
        scope: "project" as C.MemoryScope,
        projectId: defPid,
        key: "",
        title: "",
        content: "",
        tags: "",
        editingId: "",
        editTitle: "",
        editContent: "",
        editTags: "",
    }));
    const action = useAsyncAction();

    useEffect(() => {
        if (!p.fixedProject) return;
        patch({ editingId: "", projectId: p.fixedProject.id, scope: "project" });
        action.clear();
    }, [p.fixedProject?.id, patch, action.clear]);
    useEffect(() => {
        if (
            !p.fixedProject &&
            (!m.projectId || (projects.length && !projects.some((x) => x.id === m.projectId))) &&
            defPid !== m.projectId
        )
            patch({ projectId: defPid });
    }, [p.fixedProject, defPid, projects, m.projectId, patch]);
    useEffect(() => {
        if (!p.fixedProject && m.scope === "thread" && !p.activeThread)
            patch({ scope: projects.length ? "project" : "global" });
    }, [p.fixedProject, m.scope, p.activeThread, projects.length, patch]);

    const filtered = useMemo(() => {
        const q = m.query.trim().toLowerCase();
        return p.memories
            .filter((i) =>
                p.fixedProject
                    ? i.projectId === p.fixedProject.id
                    : m.filter === "all" || i.scope === m.filter,
            )
            .filter(
                (i) =>
                    !q ||
                    `${i.key} ${i.title} ${i.content} ${i.tags.join(" ")} ${i.sourceThreadPath ?? ""}`
                        .toLowerCase()
                        .includes(q),
            )
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }, [p.memories, p.fixedProject, m.filter, m.query]);

    const scopeOpts = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "global", label: t("Global"), description: t("Shared across all projects") },
            {
                value: "project",
                label: t("Project"),
                disabled: !projects.length,
                description: projects.length
                    ? t("Scoped to selected project")
                    : t("Add a project first"),
            },
            {
                value: "thread",
                label: t("Thread"),
                disabled: !p.activeThread,
                description: p.activeThread
                    ? p.activeThread.title
                    : t("Requires an active session"),
            },
        ],
        [projects.length, p.activeThread, t],
    );
    const projOpts = useMemo(
        () => projects.map((x) => ({ value: x.id, label: x.name, description: x.target.instance })),
        [projects],
    );

    const runMem = (fn: () => Promise<void>, okHint?: string) => {
        p.onFeedback?.(undefined, undefined);
        void action.run(
            async () => {
                await fn();
                if (okHint) p.onFeedback?.(okHint, undefined);
            },
            {
                onError: (msg) => p.onFeedback?.(undefined, msg),
            },
        );
    };

    const fp = p.fixedProject;
    const pfx = fp ? "pm" : "mem";
    const lblScope = fp ? "project " : "";
    const addRows: (FieldSpec<typeof m> | readonly FieldSpec<typeof m>[])[] = [
        !fp && [
            menuFld("scope", t("Scope"), "mem-scope", scopeOpts, { ariaLabel: t("Scope") }),
            m.scope === "project" &&
                projects.length > 0 &&
                menuFld("projectId", t("Project"), "mem-project", projOpts, {
                    ariaLabel: t("Project"),
                }),
        ],
        [
            fld("key", t("Key"), `${pfx}-key`, "repo.conventions", { required: true }),
            fld("title", t("Title"), `${pfx}-title`, t("Workspace conventions"), {
                required: true,
            }),
        ],
        fld("content", t("Content"), `${pfx}-content`, t("Details persisted for agents..."), {
            type: "textarea",
            required: true,
        }),
        fld("tags", t("Tags (comma separated)"), `${pfx}-tags`, "style, architecture"),
    ];

    const submitAdd = () => {
        if (!m.key.trim() || !m.title.trim() || !m.content.trim()) return;
        if (!fp && m.scope === "thread" && !p.activeThread)
            return action.setError(t("Thread-scoped memories require an active session."));
        runMem(
            async () => {
                await p.onUpsertMemory({
                    scope: fp ? "project" : m.scope,
                    projectId: fp
                        ? fp.id
                        : m.scope === "global"
                          ? undefined
                          : m.projectId || p.activeThread?.projectId,
                    threadId: !fp && m.scope === "thread" ? p.activeThread?.id : undefined,
                    key: m.key.trim(),
                    title: m.title.trim(),
                    content: m.content.trim(),
                    tags: parseCommaList(m.tags),
                    sourceThreadPath: fp ? undefined : p.activeThread?.path,
                });
                patch({ key: "", title: "", content: "", tags: "", showAdd: false });
            },
            fp ? t("Project memory saved") : undefined,
        );
    };

    return (
        <div id={p.id} className="settings-stack" data-testid={p.testId}>
            <div className="memory-toolbar">
                {fp ? (
                    <Input
                        type="search"
                        size="sm"
                        aria-label={t("Filter project memories...")}
                        placeholder={t("Filter project memories...")}
                        value={m.query}
                        onChange={(e) => patch({ query: e.target.value })}
                    />
                ) : (
                    <div
                        className="segmented-control"
                        role="group"
                        aria-label="Memory scope filter"
                    >
                        {(["all", "global", "project", "thread"] as const).map((item) => (
                            <button
                                key={item}
                                type="button"
                                className={`segmented-btn${m.filter === item ? " segmented-btn--active" : ""}`}
                                onClick={() => patch({ filter: item })}
                            >
                                {t(item === "all" ? "All" : item[0]!.toUpperCase() + item.slice(1))}
                            </button>
                        ))}
                    </div>
                )}
                <Btn
                    icon={<Ic.PlusIcon size={12} />}
                    onClick={() => patch({ showAdd: !m.showAdd })}
                >
                    {m.showAdd ? t("Close") : t("Add Memory")}
                </Btn>
            </div>
            {!fp && (
                <Input
                    type="search"
                    size="sm"
                    aria-label={t("Search memories")}
                    placeholder={t("Search memory keys, content, tags...")}
                    value={m.query}
                    onChange={(e) => patch({ query: e.target.value })}
                />
            )}
            {m.showAdd && (
                <form
                    className="settings-card settings-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        submitAdd();
                    }}
                >
                    {action.error && !fp && <div className="form-error">{action.error}</div>}
                    <FieldGrid draft={m} patch={patch} rows={addRows} />
                    <div className="settings-form-actions">
                        <span className="settings-muted">
                            {fp ? t("Bound to project: {name}", { name: fp.name }) : ""}
                        </span>
                        <Btn variant="primary" type="submit" disabled={action.busy}>
                            {action.busy
                                ? t("Saving...")
                                : fp
                                  ? t("Save Project Memory")
                                  : t("Save Memory")}
                        </Btn>
                    </div>
                </form>
            )}
            {filtered.length === 0 ? (
                <div className="empty-panel-state">
                    <Ic.BrainIcon size={16} />
                    <span>
                        {fp
                            ? t("No project-scoped memories yet.")
                            : t("No saved memories match this filter.")}
                    </span>
                </div>
            ) : (
                <div className="memory-card-list">
                    {filtered.map((item) => (
                        <MemoryCard
                            key={item.id}
                            item={item}
                            pfx={pfx}
                            lblScope={lblScope}
                            editing={m.editingId === item.id}
                            busy={action.busy}
                            draft={m}
                            patch={patch}
                            onStartEdit={() => {
                                patch({
                                    editingId: item.id,
                                    editTitle: item.title,
                                    editContent: item.content,
                                    editTags: item.tags.join(", "),
                                });
                                action.clear();
                            }}
                            onSaveEdit={() => {
                                if (!m.editTitle.trim() || !m.editContent.trim()) {
                                    action.setError(t("Memory title and content are required."));
                                    p.onFeedback?.(
                                        undefined,
                                        t("Memory title and content are required."),
                                    );
                                    return;
                                }
                                runMem(async () => {
                                    await p.onUpsertMemory({
                                        scope: item.scope,
                                        projectId: fp?.id ?? item.projectId,
                                        threadId: fp ? undefined : item.threadId,
                                        key: item.key,
                                        title: m.editTitle.trim(),
                                        content: m.editContent.trim(),
                                        tags: parseCommaList(m.editTags),
                                        sourceThreadPath: fp ? undefined : item.sourceThreadPath,
                                    });
                                    patch({ editingId: "" });
                                }, t("Memory updated"));
                            }}
                            onDelete={() =>
                                runMem(async () => {
                                    await p.onDeleteMemory(item.id);
                                    if (m.editingId === item.id) patch({ editingId: "" });
                                })
                            }
                        />
                    ))}
                </div>
            )}
        </div>
    );
}
