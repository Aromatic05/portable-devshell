import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";

import { createStorageCapabilityBinding } from "./StorageCapability.js";

export {
    createStorageCapabilityBinding,
    storageCapability,
    storageCapabilityDescriptor,
} from "./StorageCapability.js";
export { STORAGE_USAGE } from "./StorageCommandCore.js";

export function activate(context: ExtensionContext): void {
    context.register(
        capabilityObjects,
        "storage",
        createStorageCapabilityBinding(),
    );
}
