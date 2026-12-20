import { Input } from "@portable-devshell/shared/util";
import type { ExtensionModule } from "@portable-devshell/extension";

export function readExtensionModule(value: unknown, id: string): ExtensionModule {
    if (!Input.isRecord(value) || typeof value.activate !== "function") {
        throw new TypeError(`Extension ${id} entry must export an activate(context) function.`);
    }
    const mod: Record<string, unknown> = { activate: value.activate };
    for (const key of [
        "deactivate",
        "contextEnvironmentRetired",
        "instanceGenerationRetired",
    ] as const) {
        const fn = value[key];
        if (fn === undefined) continue;
        if (typeof fn !== "function") {
            throw new TypeError(`Extension ${id} ${key} export must be a function.`);
        }
        mod[key] = fn;
    }
    return mod as unknown as ExtensionModule;
}
