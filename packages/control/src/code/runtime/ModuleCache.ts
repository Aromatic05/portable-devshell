import type { QuickJSWASMModule } from "quickjs-emscripten";

interface ModuleGeneration {
    readonly ready: Promise<{ module: QuickJSWASMModule; initialBytes: number }>;
    borrowers: number;
    discard: boolean;
}

export interface QuickJsModuleLease {
    readonly module: QuickJSWASMModule;
    release(discard?: boolean): void;
}

async function createModule(): Promise<QuickJSWASMModule> {
    const { newQuickJSWASMModuleFromVariant } = await import("quickjs-emscripten");
    return await newQuickJSWASMModuleFromVariant(
        import("@jitl/quickjs-ng-wasmfile-release-sync") as never,
    );
}

/** Keep the normal warm module, but never cache a large WASM high-water mark
 * indefinitely. WebAssembly linear memory cannot shrink when a Runtime is freed.
 * All active evaluations share a generation until their last lease is released.
 */
export class QuickJsModuleCache {
    readonly #createModule: () => Promise<QuickJSWASMModule>;
    #current?: ModuleGeneration;

    constructor(factory: () => Promise<QuickJSWASMModule> = createModule) {
        this.#createModule = factory;
    }

    async acquire(): Promise<QuickJsModuleLease> {
        const generation = (this.#current ??= {
            ready: this.#createModule().then((module) => ({
                module,
                initialBytes: module.getWasmMemory().buffer.byteLength,
            })),
            borrowers: 0,
            discard: false,
        });
        generation.borrowers++;
        try {
            const { module, initialBytes } = await generation.ready;
            let released = false;
            return {
                module,
                release: (discard = false) => {
                    if (released) return;
                    released = true;
                    generation.borrowers--;
                    if (discard) {
                        generation.discard = true;
                        // Detach immediately so new evaluations do not share a
                        // generation whose cleanup failed; active borrowers keep
                        // their own module reference until they finish.
                        if (this.#current === generation) this.#current = undefined;
                        return;
                    }
                    if (generation.borrowers !== 0 || this.#current !== generation) return;
                    // Retain up to twice the initial linear-memory capacity so
                    // small growth does not turn every evaluation into a cold start.
                    if (
                        generation.discard ||
                        module.getWasmMemory().buffer.byteLength > 2 * initialBytes
                    )
                        this.#current = undefined;
                },
            };
        } catch (error) {
            generation.borrowers--;
            if (this.#current === generation) this.#current = undefined;
            throw error;
        }
    }
}
