import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";

import { createArtifactCapabilityBinding } from "./ArtifactCapability.js";

export {
    artifactCapability,
    artifactCapabilityDescriptor,
    createArtifactCapabilityBinding,
} from "./ArtifactCapability.js";

export function activate(context: ExtensionContext): void {
    const artifacts = context.capabilities.artifacts;
    if (artifacts === undefined) {
        throw new Error(
            "Artifact Extension requires the artifacts capability.",
        );
    }
    context.register(
        capabilityObjects,
        "artifact",
        createArtifactCapabilityBinding(artifacts),
    );
}
