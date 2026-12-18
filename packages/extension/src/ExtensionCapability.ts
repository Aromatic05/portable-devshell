export const EXTENSION_CAPABILITY_IDS = [
    "artifacts",
    "assets",
    "config.core",
    "context.observe",
    "database",
    "instance.events.publish",
    "instance.manage",
    "instance.observe",
    "objects",
    "processes",
    "secrets",
    "toolcall.history",
    "worker.delegate",
    "worker.execute",
    "worker.process",
] as const;

export type ExtensionCapability = (typeof EXTENSION_CAPABILITY_IDS)[number];
