import type { DebugRuntime } from "./Api.js";
import { DebugPatchManager } from "./Patch.js";

export function createDebugRuntime(): DebugRuntime {
    const manager = new DebugPatchManager();
    return {
        close: () => manager.dispose(),
        listPatches: () => manager.listPatches(),
        listTargets: () => manager.listTargets(),
        load: (request) => manager.load(request),
        release: (patchId) => manager.release(patchId),
        unload: (patchId) => manager.unload(patchId),
    };
}
