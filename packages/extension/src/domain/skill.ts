import {
    defineExtensionPoint,
    type ExtensionPointDeclaration,
} from "../ExtensionCore.js";

export interface SkillEntryDeclaration extends ExtensionPointDeclaration {
    readonly directory: string;
    readonly id: string;
    readonly requiresRemoteAcl?: boolean;
}

export interface SkillEntryBinding {
    readonly directory: string;
}

/** Static built-in Agent Skills contributed by an Extension generation. */
export const entries = defineExtensionPoint<
    SkillEntryDeclaration,
    SkillEntryBinding
>("skill.entries");
