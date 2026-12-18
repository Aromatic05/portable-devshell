import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { entries as skillEntries } from "@portable-devshell/extension/skill";

import { createInstanceCapabilityBinding } from "./InstanceCapability.js";

export {
    createInstanceCapabilityBinding,
    instanceCapability,
    instanceCapabilityDescriptor,
} from "./InstanceCapability.js";

export function activate(context: ExtensionContext): void {
    const instances = context.capabilities.instanceObserve;
    const manage = context.capabilities.instanceManage;
    if (instances === undefined) {
        throw new Error("Instance Extension requires the instanceObserve capability.");
    }
    if (manage === undefined) {
        throw new Error("Instance Extension requires the instanceManage capability.");
    }
    context.register(
        capabilityObjects,
        "instance",
        createInstanceCapabilityBinding(instances, manage),
    );
    context.register(skillEntries, "devshell-remote", {
        directory: "skills/devshell-remote",
    });
}
