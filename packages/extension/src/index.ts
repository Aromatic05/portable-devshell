export {
    type ExtensionCapabilities,
    type ExtensionConfig,
    type ExtensionConfigChange,
    type ExtensionContext,
    ExtensionError,
    type ExtensionErrorOptions,
    type ExtensionLogger,
    type ExtensionModule,
    type ExtensionPaths,
} from "./ExtensionApi.js";
export { EXTENSION_CAPABILITY_IDS, type ExtensionCapability } from "./ExtensionCapability.js";
export {
    defineExtensionPoint,
    type ExtensionJsonPrimitive,
    type ExtensionJsonValue,
    type ExtensionPoint,
    type ExtensionPointDeclaration,
} from "./ExtensionCore.js";
export {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionActivationPolicy,
    type ExtensionConfigDeclaration,
    type ExtensionCoreConfigAccess,
    type ExtensionManifest,
    type ExtensionSecretSlotDeclaration,
    type ExtensionSecretsDeclaration,
    parseExtensionManifest,
    satisfiesExtensionVersionRange,
} from "./ExtensionManifest.js";
