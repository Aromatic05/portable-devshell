import { useSyncExternalStore } from "react";

import { ZH } from "./i18n/zh.js";

export type Locale = "zh" | "en";
export type I18nKey = string;
export type I18nParams = Readonly<Record<string, string | number>>;
export type Translator = (key: I18nKey, params?: I18nParams) => string;

export const LOCALE_STORAGE_KEY = "devshell.harness.locale";

export function normalizeLocale(raw: string | undefined): Locale {
    if (!raw) return "zh";
    return raw.toLowerCase().startsWith("en") ? "en" : "zh";
}

function detectLocale(): Locale {
    try {
        const stored = globalThis.localStorage?.getItem(LOCALE_STORAGE_KEY);
        if (stored) return normalizeLocale(stored);
    } catch {
        // Ignore storage errors
    }
    return typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("en")
        ? "en"
        : "zh";
}

let currentLocale: Locale = detectLocale();
const listeners = new Set<() => void>();

export const getLocale = (): Locale => currentLocale;

export function setModuleLocale(next: Locale | "zh-CN"): void {
    const normalized = normalizeLocale(next);
    if (normalized === currentLocale) return;
    currentLocale = normalized;
    try {
        globalThis.localStorage?.setItem(LOCALE_STORAGE_KEY, normalized);
    } catch {
        // Ignore storage errors
    }
    if (typeof document !== "undefined") {
        document.documentElement.lang = normalized === "zh" ? "zh-CN" : "en";
    }
    for (const fn of listeners) fn();
}

export const setLocale = setModuleLocale;

export function initLocale(): Locale {
    if (typeof document !== "undefined") {
        document.documentElement.lang = currentLocale === "zh" ? "zh-CN" : "en";
    }
    return currentLocale;
}

const subscribeLocale = (fn: () => void) => {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
};

export function translate(locale: Locale, key: I18nKey, params?: I18nParams): string {
    const raw = locale === "zh" ? (ZH[key] ?? key) : key;
    if (!params) return raw;
    return raw.replace(/\{(\w+)\}/gu, (_, k: string) =>
        Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : `{${k}}`,
    );
}

const T_BY_LOCALE: Record<Locale, Translator> = {
    zh: (key, params) => translate("zh", key, params),
    en: (key, params) => translate("en", key, params),
};

export const t: Translator = (key, params) => T_BY_LOCALE[currentLocale](key, params);

export function useI18n(): {
    readonly locale: Locale;
    readonly t: Translator;
    readonly setLocale: (next: Locale | "zh-CN") => void;
} {
    const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale);
    return { locale, t: T_BY_LOCALE[locale], setLocale: setModuleLocale };
}
