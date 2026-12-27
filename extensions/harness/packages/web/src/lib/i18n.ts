import { useSyncExternalStore } from "react";
import { ZH } from "./i18n/zh.js";

export type Locale = "en" | "zh-CN";
export const LOCALE_STORAGE_KEY = "devshell.harness.locale";

function detectLocale(): Locale {
    try {
        const stored = globalThis.localStorage?.getItem(LOCALE_STORAGE_KEY);
        if (stored === "zh-CN" || stored === "en") return stored;
    } catch {
        // Ignore storage errors
    }
    return typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("zh")
        ? "zh-CN"
        : "en";
}

let currentLocale: Locale = detectLocale();
const listeners = new Set<() => void>();

export const getLocale = (): Locale => currentLocale;

export function setLocale(next: Locale): void {
    if (next === currentLocale) return;
    currentLocale = next;
    try {
        globalThis.localStorage?.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
        // Ignore storage errors
    }
    if (typeof document !== "undefined") document.documentElement.lang = next;
    for (const fn of listeners) fn();
}

export function initLocale(): Locale {
    if (typeof document !== "undefined") document.documentElement.lang = currentLocale;
    return currentLocale;
}

const subscribeLocale = (fn: () => void) => {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
};

type Translator = (key: string, params?: Record<string, string | number>) => string;
const makeT =
    (loc: Locale): Translator =>
    (key, params) => {
        const raw = loc === "zh-CN" ? (ZH[key] ?? key) : key;
        return params
            ? raw.replace(/\{(\w+)\}/gu, (_, k: string) => String(params[k] ?? `{${k}}`))
            : raw;
    };

const T_BY_LOCALE: Record<Locale, Translator> = { en: makeT("en"), "zh-CN": makeT("zh-CN") };

export const t: Translator = (key, params) => T_BY_LOCALE[currentLocale](key, params);

export function useI18n() {
    const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale);
    return { locale, t: T_BY_LOCALE[locale], setLocale };
}
