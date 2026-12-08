import {
    createRemoteError,
    controlErrorCodes,
    requirePort,
    routeModule,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ReverseCredentials } from "./Credentials.js";

export function createConnectionRouteModule(
    service?: ReverseCredentials,
): ControlPortDefinition {
    const connection = () =>
        requirePort(service, "Connection management is not available.");
    return routeModule("connection", {
        cancelMigration: async () =>
            (await connection().cancelMigration()) as never,
        createCode: async (request) =>
            (await connection().createDeviceCode(
                readReverseInstanceName(request.payload),
            )) as never,
        createInvite: async (request) =>
            (await connection().createInvite(
                readInviteCreateInput(request.payload),
            )) as never,
        getMigrationStatus: async () =>
            (await connection().getMigrationStatus()) as never,
        listInvites: async () =>
            (await connection().listInvites()) as never,
        revokeInvite: async (request) =>
            (await connection().revokeInvite(
                readInviteId(request.payload),
            )) as never,
        rotateToken: async (request) =>
            (await connection().rotateDeviceToken(
                readReverseInstanceName(request.payload),
            )) as never,
        revokeToken: async (request) =>
            (await connection().revokeDeviceToken(
                readReverseInstanceName(request.payload),
            )) as never,
        startMigration: async (request) =>
            (await connection().startMigration(
                readMigrationInput(request.payload),
            )) as never,
    });
}

function readInviteCreateInput(params?: JsonValue): {
    label?: string;
    maxUses?: number;
    ttlSeconds?: number;
} {
    if (params === undefined || params === null) return {};
    if (typeof params !== "object" || Array.isArray(params)) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "createInvite payload must be an object.",
            retryable: false,
        });
    }
    return {
        ...(typeof params.label === "string" ? { label: params.label } : {}),
        ...(typeof params.maxUses === "number" ? { maxUses: params.maxUses } : {}),
        ...(typeof params.ttlSeconds === "number"
            ? { ttlSeconds: params.ttlSeconds }
            : {}),
    };
}

function readInviteId(params?: JsonValue): string {
    if (
        typeof params !== "object" ||
        params === null ||
        Array.isArray(params) ||
        typeof params.inviteId !== "string" ||
        params.inviteId.length === 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "revokeInvite requires inviteId.",
            retryable: false,
        });
    }
    return params.inviteId;
}

function readMigrationInput(params?: JsonValue): {
    controllerUrl: string;
    spkiSha256?: string;
} {
    if (
        typeof params !== "object" ||
        params === null ||
        Array.isArray(params) ||
        typeof params.controllerUrl !== "string" ||
        params.controllerUrl.length === 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "startMigration requires controllerUrl.",
            retryable: false,
        });
    }
    return {
        controllerUrl: params.controllerUrl,
        ...(typeof params.spkiSha256 === "string"
            ? { spkiSha256: params.spkiSha256 }
            : {}),
    };
}

function readReverseInstanceName(params?: JsonValue): string {
    if (
        typeof params !== "object" ||
        params === null ||
        Array.isArray(params) ||
        typeof params.instance !== "string" ||
        params.instance.length === 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "Reverse connection operation requires instance.",
            retryable: false,
        });
    }
    return params.instance;
}
