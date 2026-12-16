import { readFile } from "node:fs/promises";
import {
    contextErrorCodes, createRemoteError, type ContextEnvironment, type ContextEnvironmentCleanup,
    type ContextExternalBinding, type ContextRecord,
} from "@portable-devshell/shared";
import {
    parseContextEnvironments, type ContextDocument, type ContextRemoteInstanceHandle, type ContextStoredRecord,
} from "../Model.js";
import { atomicWriteJson } from "../../util/Fs.js";
import { isRecord as isObject } from "../../util/Input.js";

const contextError = (code: string, message: string, details?: Record<string, string>) =>
    createRemoteError({ code, ...(details === undefined ? {} : { details }), message, retryable: false });

export const invalidContext = (ctxId: string) =>
    contextError(contextErrorCodes.invalid, "ctxId is invalid for the current environment.", { ctxId });
export const invalidRemoteHandle = (ctxId: string) =>
    contextError(contextErrorCodes.invalid, "Remote instance handle is invalid for the current Context. Obtain a current handle with devshell instance list or status.", { ctxId });
export const maskedInstance = (ctxId: string, instance: string) =>
    contextError(contextErrorCodes.instanceMasked, "This remote instance is permanently masked for the lifetime of the current Context.", { ctxId, instance });
export const invalidExternalBinding = () =>
    contextError(contextErrorCodes.invalid, "No valid Context is bound to the current external identity.");
export const disabledContext = (ctxId: string) =>
    contextError(contextErrorCodes.disabled, "ctxId is disabled and cannot be reactivated. Call environ_info with workspace to establish a new active Context.", { ctxId });

export const isCtxId = (value: string): boolean => value.startsWith("ctx-") && value.length > 4;

export function cloneRecord(record: ContextStoredRecord): ContextRecord {
    return {
        ...(record.autoRemote === true ? { autoRemote: true } : {}),
        createdAt: record.createdAt,
        ctxId: record.ctxId,
        environments: structuredClone(record.environments),
        expiresAt: record.expiresAt,
        lastAccessedAt: record.lastAccessedAt,
        principal: record.principal,
        status: record.status,
    };
}

export function cloneRecordForRead(record: ContextStoredRecord, now: number): ContextRecord {
    const cloned = cloneRecord(record);
    return cloned.status === "active" && Date.parse(cloned.expiresAt) <= now
        ? { ...cloned, status: "expired" }
        : cloned;
}

export const cloneStoredRecord = (record: ContextStoredRecord): ContextStoredRecord => structuredClone(record);
export const contextEnvironment = (record: ContextRecord, instance: string): ContextEnvironment | undefined =>
    record.environments.find((env) => env.instance === instance);
export const contextEntryInstance = (
    record: Pick<ContextStoredRecord, "entryInstance" | "environments">,
): string | undefined => record.entryInstance ?? record.environments[0]?.instance;
export const cloneContextMap = (
    contexts: ReadonlyMap<string, ContextStoredRecord>,
): Map<string, ContextStoredRecord> => structuredClone(new Map(contexts));

export function restoreContextMap(
    contexts: Map<string, ContextStoredRecord>,
    previous: ReadonlyMap<string, ContextStoredRecord>,
): void {
    contexts.clear();
    for (const [ctxId, record] of cloneContextMap(previous)) contexts.set(ctxId, record);
}

export const isDocument = (value: unknown): value is ContextDocument =>
    isObject(value) && value.version === 2 && Array.isArray(value.contexts);

export function parseRecord(value: unknown): ContextStoredRecord | undefined {
    if (!isObject(value)) return undefined;
    const raw = value;
    const parsedBindings = parseList(raw.externalBindings, parseExternalBinding);
    const remoteInstanceHandles = parseList(raw.remoteInstanceHandles, parseRemoteInstanceHandle);
    const maskedInstances = parseList(raw.maskedInstances, parseNonEmptyString);
    if (parsedBindings === undefined || remoteInstanceHandles === undefined || maskedInstances === undefined)
        return undefined;
    const pendingEnvironmentCleanup = parseList(raw.pendingEnvironmentCleanup, parseEnvironmentCleanup, true);
    if (pendingEnvironmentCleanup === undefined) throw new Error("Invalid Context environment cleanup state.");
    if (
        !hasValidCommonFields(raw) ||
        (raw.autoRemote !== undefined && typeof raw.autoRemote !== "boolean") ||
        (raw.entryInstance !== undefined && !isNonEmptyString(raw.entryInstance))
    ) {
        return undefined;
    }
    if (
        raw.retiredEnvironmentInstances !== undefined &&
        (!Array.isArray(raw.retiredEnvironmentInstances) ||
            raw.retiredEnvironmentInstances.some((i) => typeof i !== "string"))
    ) {
        throw new Error("Invalid Context environment retirement state.");
    }
    const environments = parseContextEnvironments(raw.environments);
    if (environments === undefined) return undefined;
    const externalBindings = uniqueExternalBindings(parsedBindings);
    const entryInstance = isNonEmptyString(raw.entryInstance) ? raw.entryInstance : environments[0]?.instance;
    return {
        ...(raw.autoRemote === true ? { autoRemote: true } : {}),
        ...(raw.cleanupPending === undefined ? {} : { cleanupPending: raw.cleanupPending as boolean }),
        retiredEnvironmentInstances: raw.retiredEnvironmentInstances as string[] | undefined,
        createdAt: raw.createdAt as string,
        ctxId: raw.ctxId as string,
        ...(entryInstance === undefined ? {} : { entryInstance }),
        environments,
        ...(externalBindings.length === 0 ? {} : { externalBindings }),
        ...(maskedInstances.length === 0 ? {} : { maskedInstances: [...new Set(maskedInstances)] }),
        ...(pendingEnvironmentCleanup.length === 0 ? {} : { pendingEnvironmentCleanup }),
        ...(remoteInstanceHandles.length === 0 ? {} : { remoteInstanceHandles }),
        expiresAt: raw.expiresAt as string,
        lastAccessedAt: raw.lastAccessedAt as string,
        principal: raw.principal as string,
        status: raw.status as ContextRecord["status"],
    };
}

export function parseRemoteInstanceHandle(value: unknown): ContextRemoteInstanceHandle | undefined {
    if (!isObject(value)) return undefined;
    const { handle, instance } = value;
    return typeof handle === "string" && handle.startsWith("ih-") && handle.length > 3 && isNonEmptyString(instance)
        ? { handle, instance }
        : undefined;
}

export function parseEnvironmentCleanup(value: unknown): ContextEnvironmentCleanup | undefined {
    if (!isObject(value) || !isNonEmptyString(value.instance)) return undefined;
    const deferral = value.deferWhileActive === true ? { deferWhileActive: true as const } : {};
    if (value.kind === "instance_reference") return { ...deferral, instance: value.instance, kind: "instance_reference" };
    if (value.kind === "alerts" && isNonEmptyString(value.workspace))
        return { ...deferral, instance: value.instance, kind: "alerts", workspace: value.workspace };
    return undefined;
}

export const sameEnvironmentCleanup = (left: ContextEnvironmentCleanup, right: ContextEnvironmentCleanup): boolean =>
    left.kind === right.kind &&
    left.instance === right.instance &&
    (left.kind !== "alerts" || (right.kind === "alerts" && left.workspace === right.workspace));

export function appendEnvironmentCleanup(record: ContextStoredRecord, cleanup: ContextEnvironmentCleanup): void {
    if ((record.pendingEnvironmentCleanup ?? []).some((c) => sameEnvironmentCleanup(c, cleanup))) return;
    record.pendingEnvironmentCleanup = [...(record.pendingEnvironmentCleanup ?? []), { ...cleanup }];
}

export const parseExternalBinding = (value: unknown): ContextExternalBinding | undefined =>
    isExternalBinding(value) ? { ...value } : undefined;
export const isExternalBinding = (value: unknown): value is ContextExternalBinding =>
    isObject(value) && isNonEmptyString(value.kind) && isNonEmptyString(value.value);
export const sameExternalBinding = (left: ContextExternalBinding, right: ContextExternalBinding): boolean =>
    left.kind === right.kind && left.value === right.value;

export function bindExternalRecord(
    contexts: Iterable<ContextStoredRecord>,
    record: ContextStoredRecord,
    external: ContextExternalBinding,
    principal: string,
): void {
    for (const existing of contexts) {
        if (existing.principal !== principal) continue;
        const remaining = (existing.externalBindings ?? []).filter((c) => !sameExternalBinding(c, external));
        existing.externalBindings = remaining.length === 0 ? undefined : remaining;
    }
    record.externalBindings = [...(record.externalBindings ?? []), { ...external }];
}

export function uniqueExternalBindings(bindings: ContextExternalBinding[]): ContextExternalBinding[] {
    return [...new Map(bindings.map((b) => [`${b.kind}\0${b.value}`, b])).values()];
}

export interface ContextStatePort {
    readonly records: Map<string, ContextStoredRecord>;
    assertInitialized(): void;
    run<Result>(operation: () => Promise<Result>): Promise<Result>;
    runRead?<Result>(operation: () => Promise<Result>): Promise<Result>;
    mutate(operation: () => void): Promise<void>;
}

export async function upgradeContextDocument(filePath: string): Promise<void> {
    await atomicWriteJson(filePath, migrateContextDocument(JSON.parse(await readFile(filePath, "utf8")) as unknown), { ensureDir: true });
}

export function migrateContextDocument(value: unknown): Record<string, unknown> {
    if (!isObject(value) || value.version !== 1 || !Array.isArray(value.contexts))
        throw new Error("Invalid Context registry v1 document.");
    const contexts = value.contexts.map((item, index) => {
        if (!isObject(item) || !Array.isArray(item.environments))
            throw new Error(`Context registry migration needed: record ${index} has missing environments.`);
        const hasLegacyIdentity =
            item.externalSelector !== undefined || item.openAiSessionId !== undefined || item.sessionId !== undefined;
        if (hasLegacyIdentity && (!Array.isArray(item.externalBindings) || item.externalBindings.length === 0)) {
            throw new Error(
                `Context registry migration needed: record ${index} has legacy external identity without canonical externalBindings.`,
            );
        }
        if (
            !hasValidCommonFields(item) ||
            typeof item.instance !== "string" ||
            typeof item.workspace !== "string" ||
            (item.temporaryDirectory !== undefined && typeof item.temporaryDirectory !== "string") ||
            parseContextEnvironments(item.environments) === undefined ||
            parseList(item.externalBindings, parseExternalBinding, true) === undefined ||
            parseList(item.maskedInstances, parseNonEmptyString, true) === undefined ||
            parseList(item.remoteInstanceHandles, parseRemoteInstanceHandle, true) === undefined ||
            parseList(item.pendingEnvironmentCleanup, parseEnvironmentCleanup, true) === undefined
        ) {
            throw new Error(`Invalid Context registry v1 environments in record ${index}; file was not rewritten.`);
        }
        const {
            instance: _i, workspace: _w, temporaryDirectory: _t,
            externalSelector: _e, openAiSessionId: _o, sessionId: _s, ...migrated
        } = item;
        return migrated;
    });
    return { contexts, version: 2 };
}

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const parseNonEmptyString = (value: unknown): string | undefined => (isNonEmptyString(value) ? value : undefined);

function parseList<T>(value: unknown, parse: (item: unknown) => T | undefined, requireArray = false): T[] | undefined {
    if (value === undefined) return [];
    if (!Array.isArray(value)) return requireArray ? undefined : [];
    const items: T[] = [];
    for (const entry of value) {
        const parsed = parse(entry);
        if (parsed === undefined) return undefined;
        items.push(parsed);
    }
    return items;
}

const hasValidCommonFields = (raw: Record<string, unknown>): boolean =>
    typeof raw.ctxId === "string" && isCtxId(raw.ctxId) &&
    typeof raw.principal === "string" && typeof raw.createdAt === "string" &&
    typeof raw.lastAccessedAt === "string" && typeof raw.expiresAt === "string" &&
    (raw.cleanupPending === undefined || typeof raw.cleanupPending === "boolean") &&
    (raw.status === "active" || raw.status === "expired" || raw.status === "disabled");
