import { fireEvent, render } from "@testing-library/react";
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";
import { XtermView } from "../../../src/view/page/terminal/XtermView.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it("passes multiline clipboard text through xterm bracketed paste exactly once", async () => {
    const text = "first\nsecond\n";
    const readText = vi.fn().mockResolvedValue(text);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { readText } });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {} }));
    const open = vi.spyOn(Terminal.prototype, "open");
    const onInput = vi.fn();
    const { container } = render(<XtermView onInput={onInput} onResize={vi.fn()} writable />);
    const term = open.mock.contexts[0]!;
    const textarea = container.querySelector("textarea")!;
    await new Promise<void>((resolve) => term.write("\x1b[?2004h", resolve));
    expect(fireEvent.keyDown(textarea, { ctrlKey: true, key: "v", keyCode: 86 })).toBe(true);
    fireEvent.paste(textarea, { clipboardData: { getData: () => text } });
    await Promise.resolve();
    expect(readText).not.toHaveBeenCalled();
    expect(onInput.mock.calls).toEqual([["\x1b[200~first\rsecond\r\x1b[201~"]]);
});
