import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { rewrite } from "@portable-devshell/extension/toolcall";

import { createSecretRewrite } from "./rewrite/SecretRewrite.js";
import { createSecretCapabilityBinding } from "./SecretCapability.js";

export {
    createSecretCapabilityBinding,
    secretCapability,
    secretCapabilityDescriptor,
} from "./SecretCapability.js";

export function activate(context: ExtensionContext): void {
    context.register(
        capabilityObjects,
        "secret",
        createSecretCapabilityBinding(context.capabilities.workerExecute),
    );
    context.register(rewrite, "secret", createSecretRewrite());
    context.register(skillEntries, "devshell-secret", {
        directory: "skills/devshell-secret",
    });
}
