export type InputSender = (payload: Record<string, unknown>) => Promise<void>;
export type PasteSender = (text: string) => Promise<void>;

const BUTTONS = ["left", "middle", "right"] as const;
const REPEATABLE_KEYS = new Set([
    "Backspace",
    "Delete",
    "Enter",
    "Tab",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "PageUp",
    "PageDown",
    "Home",
    "End",
    " ",
]);

export class DesktopInput {
    private readonly pending: Record<string, unknown>[] = [];
    private draining?: Promise<void>;
    private readonly pressedPointers = new Set<number>();

    constructor(
        private readonly canvas: HTMLCanvasElement,
        private readonly dimensions: () => { width: number; height: number },
        private readonly send: InputSender,
        private readonly onPasteText?: PasteSender,
    ) {
        this.canvas.tabIndex = 0;
        this.canvas.addEventListener("pointermove", (e) => {
            if (e.buttons === 0 && !this.canvas.matches(":focus")) return;
            void this.enqueue({ type: "move", ...this.coords(e) });
        });
        this.canvas.addEventListener("pointerdown", (e) => {
            this.canvas.focus();
            this.canvas.setPointerCapture(e.pointerId);
            this.pressedPointers.add(e.pointerId);
            e.preventDefault();
            void this.enqueue({
                button: BUTTONS[e.button] ?? "left",
                type: "down",
                ...this.coords(e),
            });
        });
        this.canvas.addEventListener("pointerup", (e) => {
            this.pressedPointers.delete(e.pointerId);
            e.preventDefault();
            void this.enqueue({
                button: BUTTONS[e.button] ?? "left",
                type: "up",
                ...this.coords(e),
            });
        });
        this.canvas.addEventListener("contextmenu", (e) => {
            e.preventDefault();
        });
        this.canvas.addEventListener("pointercancel", () => {
            void this.release();
        });
        this.canvas.addEventListener("lostpointercapture", (e) => {
            // Normal pointerup also releases capture. Keep held keyboard modifiers.
            if (this.pressedPointers.has(e.pointerId)) void this.release();
        });
        this.canvas.addEventListener("blur", () => {
            void this.release();
        });
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) void this.release();
        });
        this.canvas.addEventListener(
            "wheel",
            (e) => {
                e.preventDefault();
                void this.enqueue({ dx: e.deltaX, dy: e.deltaY, type: "wheel", ...this.coords(e) });
            },
            { passive: false },
        );
        this.canvas.addEventListener("keydown", (e) => {
            if (e.isComposing || e.key === "Process" || e.key === "Dead") return;
            if (e.shiftKey && e.key === "Escape") {
                e.preventDefault();
                this.canvas.blur();
                return;
            }
            e.preventDefault();
            if (!e.repeat || REPEATABLE_KEYS.has(e.key)) {
                void this.enqueue({ code: e.code, key: e.key, type: "keyDown" });
            }
        });
        this.canvas.addEventListener("keyup", (e) => {
            if (e.isComposing || e.key === "Process" || e.key === "Dead") return;
            e.preventDefault();
            void this.enqueue({ code: e.code, key: e.key, type: "keyUp" });
        });
        this.canvas.addEventListener("paste", (e) => {
            if (this.onPasteText === undefined) return;
            const text = e.clipboardData?.getData("text");
            if (!text) return;
            e.preventDefault();
            void this.onPasteText(text);
        });
    }

    release(): Promise<void> {
        this.pressedPointers.clear();
        return this.enqueue({ type: "releaseAll" });
    }

    private coords(e: MouseEvent): { x: number; y: number } {
        const rect = this.canvas.getBoundingClientRect();
        const { width, height } = this.dimensions();
        const x = rect.width > 0 ? Math.round(((e.clientX - rect.left) / rect.width) * width) : 0;
        const y = rect.height > 0 ? Math.round(((e.clientY - rect.top) / rect.height) * height) : 0;
        return {
            x: Math.max(0, Math.min(Math.max(0, width - 1), x)),
            y: Math.max(0, Math.min(Math.max(0, height - 1), y)),
        };
    }

    private enqueue(payload: Record<string, unknown>): Promise<void> {
        // Coalesce only consecutive moves; never overtake down/up or key events.
        if (payload.type === "move" && this.pending.at(-1)?.type === "move") {
            this.pending[this.pending.length - 1] = payload;
        } else {
            this.pending.push(payload);
        }
        this.draining ??= Promise.resolve().then(async () => {
            try {
                while (this.pending.length > 0) {
                    await this.send(this.pending.shift()!);
                }
            } finally {
                this.draining = undefined;
            }
        });
        return this.draining;
    }
}
