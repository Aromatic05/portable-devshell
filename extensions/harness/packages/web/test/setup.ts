import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

const jsdomWindow = (
    globalThis as typeof globalThis & {
        jsdom?: { window: Window };
    }
).jsdom?.window;
if (jsdomWindow !== undefined) {
    for (const name of ["localStorage", "sessionStorage"] as const) {
        Object.defineProperty(globalThis, name, {
            configurable: true,
            get: () => jsdomWindow[name],
        });
    }
}

afterEach(() => {
    cleanup();
    globalThis.localStorage?.clear();
    globalThis.sessionStorage?.clear();
});
