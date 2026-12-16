import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { entries as skillEntries } from "@portable-devshell/extension/skill";

import { createSkillCapabilityBinding } from "./SkillCapability.js";

export * from "./SkillCatalog.js";
export {
    createSkillCapabilityBinding,
    skillCapability,
    skillCapabilityDescriptor,
} from "./SkillCapability.js";

export function activate(context: ExtensionContext): void {
    context.register(
        capabilityObjects,
        "skill",
        createSkillCapabilityBinding(context),
    );
    context.register(skillEntries, "devshell-admin", {
        directory: "skills/devshell-admin",
    });
}
