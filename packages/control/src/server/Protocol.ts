import {
    CONTROL_PROTOCOL_VERSION,
    Errors,
    Protocol,
    TRANSPORT_PROTOCOL_VERSION_UNSUPPORTED_CODE,
    controlErrorCodes,
    createRemoteError,
    type ControlClientKind,
    type ControlProtocolHelloResponse,
    type JsonValue,
} from "@portable-devshell/shared";

export interface ControlHelloRequest {
    clientKind: ControlClientKind;
    clientVersion?: string;
    protocolRange: {
        max: string;
        min: string;
    };
}

export function negotiateControlProtocol(
    payload: JsonValue | undefined,
    peer: ControlClientKind,
): ControlProtocolHelloResponse {
    const request = readControlHelloRequest(payload);
    if (request.clientKind !== peer) {
        throw createRemoteError({
            code: controlErrorCodes.clientIdentityInvalid,
            message: `server.hello clientKind ${request.clientKind} does not match ${peer}.`,
            retryable: false,
        });
    }
    if (
        Protocol.compareVersion(
            request.protocolRange.min,
            CONTROL_PROTOCOL_VERSION,
        ) > 0 ||
        Protocol.compareVersion(
            request.protocolRange.max,
            CONTROL_PROTOCOL_VERSION,
        ) < 0
    ) {
        throw createRemoteError({
            code: TRANSPORT_PROTOCOL_VERSION_UNSUPPORTED_CODE,
            details: {
                clientMaxProtocolVersion: request.protocolRange.max,
                clientMinProtocolVersion: request.protocolRange.min,
                serverProtocolVersion: CONTROL_PROTOCOL_VERSION,
            },
            message: "Control RPC protocol version is not supported.",
            retryable: false,
        });
    }
    return {
        capabilities: ["request", "stream", "streamResume"],
        protocolVersion: CONTROL_PROTOCOL_VERSION,
    };
}

export function readControlHelloRequest(
    payload: JsonValue | undefined,
): ControlHelloRequest {
    if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
    )
        throw invalidHello("server.hello requires an object payload.");
    const clientKind = payload.clientKind;
    if (clientKind !== "cli" && clientKind !== "tui" && clientKind !== "web")
        throw invalidHello(
            "server.hello clientKind must be cli, tui, or web.",
        );
    if (
        payload.clientVersion !== undefined &&
        typeof payload.clientVersion !== "string"
    )
        throw invalidHello("server.hello clientVersion must be a string.");
    const base: Pick<ControlHelloRequest, "clientKind" | "clientVersion"> = {
        clientKind,
        ...(payload.clientVersion === undefined
            ? {}
            : { clientVersion: payload.clientVersion }),
    };
    if (payload.protocolRange === undefined)
        throw invalidHello(
            "server.hello requires protocolRange with semantic versions.",
        );
    return {
        ...base,
        protocolRange: readProtocolRange(payload.protocolRange),
    };
}

function readProtocolRange(value: JsonValue): { max: string; min: string } {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw invalidHello("server.hello protocolRange must be an object.");
    const min = value.min;
    const max = value.max;
    if (typeof min !== "string" || typeof max !== "string")
        throw invalidHello(
            "server.hello protocolRange min and max must be semantic versions.",
        );
    if (Protocol.parseVersion(min) === undefined)
        throw Errors.invalidTarget(`Invalid Control protocol version ${min}.`);
    if (Protocol.parseVersion(max) === undefined)
        throw Errors.invalidTarget(`Invalid Control protocol version ${max}.`);
    if (Protocol.compareVersion(min, max) > 0)
        throw Errors.invalidTarget(
            "server.hello protocolRange min must not exceed max.",
        );
    return { max, min };
}

function invalidHello(message: string): Error {
    return Errors.invalidTarget(message);
}
