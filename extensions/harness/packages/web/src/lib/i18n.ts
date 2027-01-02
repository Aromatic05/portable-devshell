import { useSyncExternalStore } from "react";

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
let zhDict: Readonly<Record<string, string>> = {};
let zhLoaded = false;
let zhLoadPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
    for (const fn of listeners) fn();
}

export function translate(locale: Locale, key: I18nKey, params?: I18nParams): string {
    const raw = locale === "zh" ? (zhDict[key] ?? key) : key;
    if (!params) return raw;
    return raw.replace(/\{(\w+)\}/gu, (_, k: string) =>
        Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : `{${k}}`,
    );
}

const EN_T: Translator = (key, params) => translate("en", key, params);
let zhT: Translator = (key, params) => translate("zh", key, params);

function ensureZhLoaded(): void {
    if (zhLoaded || zhLoadPromise) return;
    zhLoadPromise = import("./i18n/zh.js")
        .then((mod) => {
            zhDict = mod.ZH;
            zhLoaded = true;
            zhT = (key, params) => translate("zh", key, params);
            notifyListeners();
        })
        .catch(() => {
            zhLoadPromise = null;
        });
}

if (currentLocale === "zh") ensureZhLoaded();

export const getLocale = (): Locale => currentLocale;

export function setModuleLocale(next: Locale | "zh-CN"): void {
    const normalized = normalizeLocale(next);
    if (normalized === "zh") ensureZhLoaded();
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
    notifyListeners();
}

export const setLocale = setModuleLocale;

const subscribeLocale = (fn: () => void) => {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
};

const getLocaleSnapshot = (): string => `${currentLocale}:${zhLoaded ? 1 : 0}`;

export const t: Translator = (key, params) => (currentLocale === "zh" ? zhT : EN_T)(key, params);

export function useI18n(): {
    readonly locale: Locale;
    readonly t: Translator;
    readonly setLocale: (next: Locale | "zh-CN") => void;
} {
    useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot);
    const locale = currentLocale;
    return { locale, t: locale === "zh" ? zhT : EN_T, setLocale: setModuleLocale };
}
