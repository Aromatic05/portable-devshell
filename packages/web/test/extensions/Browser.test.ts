import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const request = vi.hoisted(() =>
    vi.fn(
        async (op: string) =>
            ({
                runtimes: [{ instance: "local-pc", installed: true }],
                profiles: ["other"],
                credentials: [],
                bundles: [],
                "profile-source": { kind: "managed" },
                state: { active: 0, tabs: [] },
            })[op],
    ),
);
vi.mock("../../../../extensions/browser/web/RemoteBrowser.js", () => ({
    RemoteBrowser: class {
        request = request;
        onLinkChange() {}
        stop() {}
        watch() {
            return new Promise(() => {});
        }
    },
}));

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    document.body.innerHTML = readFileSync(
        resolve(import.meta.dirname, "../../../../extensions/browser/web/index.html"),
        "utf8",
    );
    await import("../../../../extensions/browser/web/index.js");
    await vi.advanceTimersByTimeAsync(0);
    document.getElementById("open")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.dataset.connection).toBe("connected");
    request.mockClear();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

it("requires a fresh close confirmation after switching profiles", async () => {
    const close = document.getElementById("close")!;
    close.click();
    await vi.advanceTimersByTimeAsync(0);
    fireEvent.change(document.getElementById("profile")!, { target: { value: "other" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(close).not.toHaveClass("confirming");
    close.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.filter(([op]) => op === "command")).toEqual([]);
    close.click();
    expect(request).toHaveBeenCalledWith("command", { instance: "local-pc", profile: "other" }, [
        "close",
    ]);
});

it.each([
    ["localhost:3000/demo", "http://localhost:3000/demo"],
    ["example.com:8080?q=1", "https://example.com:8080?q=1"],
    ["[::1]:3000#start", "http://[::1]:3000#start"],
    ["https://localhost:3000", "https://localhost:3000"],
    ["about:blank", "about:blank"],
])("navigates to the intended URL for %s", (input, expected) => {
    document.querySelector<HTMLInputElement>("#url")!.value = input;
    fireEvent.submit(document.getElementById("navigate")!);
    expect(request).toHaveBeenCalledWith("command", { instance: "local-pc", profile: "default" }, [
        "goto",
        expected,
    ]);
});

it.each(["clear", "import"])(
    "cancels credential %s when creating another profile",
    async (operation) => {
        const get = (id: string) => document.getElementById(id)!;
        fireEvent.change(get("credential-file"), {
            target: { files: [new File(["KEY=value"], "test.env")] },
        });
        get(`credential-${operation}`).click();
        expect(get("management-confirm").hidden).toBe(false);
        fireEvent.change(get("new-profile"), { target: { value: "other" } });
        get("create").click();
        await vi.advanceTimersByTimeAsync(0);
        expect(get("profile")).toHaveValue("other");
        expect(get("management-confirm").hidden).toBe(true);
        get("management-confirm-ok").click();
        await vi.advanceTimersByTimeAsync(0);
        expect(request.mock.calls.filter(([op]) => op === `credentials-${operation}`)).toEqual([]);
        expect(get("management-status")).toBeEmptyDOMElement();
    },
);
