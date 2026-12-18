import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../support/BetaMatrixHarness.js";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../../../extensions/computer/web/RemoteComputer.js", () => ({
    RemoteComputer: class {
        async request(op: string, params: unknown) {
            if (op === "runtimes") return [{ instance: "pc", installed: true }];
            if (op === "type") return send(params);
            return { controlMode: "shared", revision: 1 };
        }
        watch() {
            return new Promise(() => {});
        }
        stop() {}
    },
}));

const get = (id: string) => document.getElementById(id)!;
function submit(text: string) {
    get("type-input").focus();
    fireEvent.input(get("type-input"), { target: { value: text } });
    fireEvent.submit(get("type-form"));
}

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    document.body.innerHTML = readFileSync(
        resolve(import.meta.dirname, "../../../../extensions/computer/web/index.html"),
        "utf8",
    );
    await import("../../../../extensions/computer/web/index.js");
    await vi.advanceTimersByTimeAsync(0);
    get("connect-btn").click();
});

afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

it("keeps the next draft and keyboard focus when an earlier send finishes", async () => {
    const first = deferred<void>();
    send.mockReturnValueOnce(first.promise);
    submit("first");
    fireEvent.input(get("type-input"), { target: { value: "second" } });
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(get("type-input")).toHaveValue("second");
    expect(get("type-input")).toHaveFocus();
    expect(get("type-btn")).toBeEnabled();
});

it("ignores a send from a detached viewer after reconnecting to the same desktop", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    submit("first");
    get("disconnect-btn").click();
    await vi.advanceTimersByTimeAsync(0);
    get("connect-btn").click();
    submit("second");
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(get("type-btn")).toBeDisabled();
    expect(get("type-input")).toHaveValue("second");
    second.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(get("type-input")).toHaveValue("");
    expect(get("type-btn")).toBeEnabled();
});
