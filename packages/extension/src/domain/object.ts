import type { ExtensionJsonValue } from "../ExtensionCore.js";

export interface ExtensionObjectCallContext {
    readonly allowedExtensions?: readonly string[];
    readonly ctxId?: string;
    readonly entryInstance?: string;
    readonly instance?: string;
    readonly localOwner?: boolean;
    readonly requestId?: string;
    readonly signal?: AbortSignal;
    readonly workspace?: string;
}

export interface ExtensionObjectInvokeInput {
    readonly context?: ExtensionObjectCallContext;
    readonly input?: ExtensionJsonValue;
    readonly method: string;
    readonly path: string;
}

export interface ExtensionObjectCapability {
    has(path: string, method?: string): Promise<boolean>;
    invoke(input: ExtensionObjectInvokeInput): Promise<ExtensionJsonValue | undefined>;
}
