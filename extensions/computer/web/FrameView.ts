import { FrameEncoding, type DecodedFrame } from "../src/Wire.js";

/** Decodes at most one frame at a time and drops stale intermediate frames for low latency. */
export class FrameView {
    private latest?: DecodedFrame;
    private rendering = false;
    private generation = 0;
    private logicalWidth = 1280;
    private logicalHeight = 720;

    constructor(
        private readonly canvas: HTMLCanvasElement,
        private readonly onError: (error: unknown) => void,
    ) {}

    get dimensions(): { width: number; height: number } {
        return { height: this.logicalHeight, width: this.logicalWidth };
    }

    push(frame: DecodedFrame): void {
        this.latest = frame;
        if (!this.rendering) void this.drain();
    }

    clear(): void {
        this.generation++;
        this.latest = undefined;
        this.canvas.getContext("2d")?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    private async drain(): Promise<void> {
        this.rendering = true;
        try {
            while (this.latest !== undefined) {
                const current = this.latest;
                this.latest = undefined;
                const gen = this.generation;
                const mime =
                    current.encoding === FrameEncoding.webp ? "image/webp" : "image/jpeg";
                const copy = new Uint8Array(current.payload.byteLength);
                copy.set(current.payload);
                const blob = new Blob([copy], { type: mime });
                const bitmap = await createImageBitmap(blob);
                try {
                    if (gen !== this.generation) continue;
                    const scale = current.scale > 0 ? current.scale : 1;
                    this.logicalWidth = Math.round(current.width / scale);
                    this.logicalHeight = Math.round(current.height / scale);
                    if (
                        this.canvas.width !== bitmap.width ||
                        this.canvas.height !== bitmap.height
                    ) {
                        this.canvas.width = bitmap.width;
                        this.canvas.height = bitmap.height;
                    }
                    this.canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
                } finally {
                    bitmap.close();
                }
            }
        } catch (error) {
            this.onError(error);
        } finally {
            this.rendering = false;
        }
    }
}
