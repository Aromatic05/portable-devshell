export type InputSender = (payload: Record<string, unknown>) => Promise<void>;

const BUTTONS = ["left", "middle", "right"] as const;

export class DesktopInput {
    private movePending?: { x: number; y: number };
    private moving = false;

    constructor(
        private readonly canvas: HTMLCanvasElement,
        private readonly dimensions: () => { width: number; height: number },
        private readonly send: InputSender,
    ) {
        this.canvas.tabIndex = 0;
        this.canvas.addEventListener("pointermove", (e) => {
            if (e.buttons === 0 && !this.canvas.matches(":focus")) return;
            this.queueMove(this.coords(e));
        });
        this.canvas.addEventListener("pointerdown", (e) => {
            this.canvas.focus();
            e.preventDefault();
            const pos = this.coords(e);
            void this.send({ button: BUTTONS[e.button] ?? "left", type: "down", ...pos });
        });
        this.canvas.addEventListener("pointerup", (e) => {
            e.preventDefault();
            const pos = this.coords(e);
            void this.send({ button: BUTTONS[e.button] ?? "left", type: "up", ...pos });
        });
        this.canvas.addEventListener(
            "wheel",
            (e) => {
                e.preventDefault();
                const pos = this.coords(e);
                void this.send({ dx: e.deltaX, dy: e.deltaY, type: "wheel", ...pos });
            },
            { passive: false },
        );
        this.canvas.addEventListener("keydown", (e) => {
            if (e.shiftKey && e.key === "Escape") {
                e.preventDefault();
                this.canvas.blur();
                return;
            }
            e.preventDefault();
            void this.send({ key: e.key, type: "keyDown" });
        });
        this.canvas.addEventListener("keyup", (e) => {
            e.preventDefault();
            void this.send({ key: e.key, type: "keyUp" });
        });
    }

    private coords(e: MouseEvent): { x: number; y: number } {
        const rect = this.canvas.getBoundingClientRect();
        const { width, height } = this.dimensions();
        const x = rect.width > 0 ? Math.round(((e.clientX - rect.left) / rect.width) * width) : 0;
        const y = rect.height > 0 ? Math.round(((e.clientY - rect.top) / rect.height) * height) : 0;
        return { x: Math.max(0, Math.min(width, x)), y: Math.max(0, Math.min(height, y)) };
    }

    private queueMove(pos: { x: number; y: number }): void {
        this.movePending = pos;
        if (this.moving) return;
        this.moving = true;
        void (async () => {
            try {
                while (this.movePending !== undefined) {
                    const current = this.movePending;
                    this.movePending = undefined;
                    await this.send({ type: "move", ...current });
                }
            } finally {
                this.moving = false;
            }
        })();
    }
}
