import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import {
    createRemoteError,
    controlErrorCodes,
    WebServerChannel,
    type JsonValue,
    type ReverseControlMessage,
    type ReverseDirectEndpointsControlMessage,
    type ReverseDirectProbeCandidateResult,
    type ReverseDirectProbeSummary,
    type ReverseEndpointScope,
    type ReverseEnrollmentRequest,
    type ReverseLinkMode,
    type ReverseMigrateCancelControlMessage,
    type ReverseMigrateControlMessage,
    type ReverseUpstreamBatch,
    ReverseSseChannel,
    runtimeErrorCodes,
} from "@portable-devshell/shared";
import {
    ReverseConnections,
    type ReverseConnectionIdentity,
} from "@portable-devshell/core";
import { WebSocketServer, type WebSocket } from "ws";

import type { ReverseCredentials } from "../../instance/Api.js";
import type { ReverseHttpHost } from "./Api.js";

const ENROLL_SUFFIX = "/reverse/v1/enroll";
const ENROLL_COMMIT_SUFFIX = "/reverse/v1/enroll-commit";
const ENROLL_ABORT_SUFFIX = "/reverse/v1/enroll-abort";
const WSS_SUFFIX = "/reverse/v1/connect";
const SSE_SUFFIX = "/reverse/v1/events";
const UPSTREAM_SUFFIX = "/reverse/v1/frames";
const DIAG_SUFFIX = "/reverse/v1/diagnostics";
const MIGRATION_ACK_SUFFIX = "/reverse/v1/migration-ack";
const MIGRATION_COMMIT_SUFFIX = "/reverse/v1/migration-commit";
const MAX_JSON_BODY_BYTES = 1024 * 1024;
const WSS_RTT_INITIAL_DELAY_MS = 2_000;
const WSS_RTT_INTERVAL_MS = 15_000;
const DIRECT_ENDPOINTS_REFRESH_INTERVAL_MS = 240_000;

interface ReverseAuthentication {
    readonly identity: ReverseConnectionIdentity;
    readonly token: string;
}

export interface ReverseIngressOptions {
    connections: ReverseConnections;
    credentials: ReverseCredentials;
    directEndpoints?: (
        options?: { allowEmpty?: boolean },
    ) => ReverseDirectEndpointsControlMessage | undefined;
    publicBaseUrl: string;
}

export class ReverseIngress {
    readonly #connections: ReverseConnections;
    readonly #credentials: ReverseCredentials;
    #directEndpoints?: (
        options?: { allowEmpty?: boolean },
    ) => ReverseDirectEndpointsControlMessage | undefined;
    readonly #endpointPushers = new Set<(allowEmpty: boolean) => void>();
    readonly #controlSenders = new Map<(message: ReverseControlMessage) => void, string>();
    #publicBaseUrl: string;
    #unregisterRoutes: Array<() => void> = [];
    readonly #webSocketServer = new WebSocketServer({
        clientTracking: false,
        noServer: true,
        handleProtocols: (offered) =>
            offered.has("devshell-worker-transport.v4")
                ? "devshell-worker-transport.v4"
                : offered.has("devshell-worker-transport.v3")
                    ? "devshell-worker-transport.v3"
                    : offered.has("devshell-worker-transport.v2")
                        ? "devshell-worker-transport.v2"
                        : offered.has("devshell-worker-transport.v1")
                            ? "devshell-worker-transport.v1"
                            : false,
    });

    constructor(options: ReverseIngressOptions) {
        this.#connections = options.connections;
        this.#credentials = options.credentials;
        this.#directEndpoints = options.directEndpoints;
        this.#publicBaseUrl = options.publicBaseUrl;
    }

    setPublicBaseUrl(publicBaseUrl: string): void {
        this.#publicBaseUrl = publicBaseUrl;
    }

    setDirectEndpointsProvider(
        provider:
            | ((options?: { allowEmpty?: boolean }) => ReverseDirectEndpointsControlMessage | undefined)
            | undefined,
    ): void {
        this.#directEndpoints = provider;
    }

    broadcastDirectEndpoints(): number {
        let delivered = 0;
        for (const push of [...this.#endpointPushers]) {
            push(true);
            delivered += 1;
        }
        return delivered;
    }

    broadcastMigration(
        message: ReverseMigrateControlMessage | ReverseMigrateCancelControlMessage,
        targetInstances?: readonly string[],
    ): number {
        let delivered = 0;
        for (const [send, instance] of this.#controlSenders) {
            if (targetInstances !== undefined && !targetInstances.includes(instance)) continue;
            send(message);
            delivered += 1;
        }
        return delivered;
    }

    async handleDirectWebSocketUpgrade(
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
    ): Promise<void> {
        await this.#handleWebSocketUpgrade(request, socket, head, true);
    }

    install(server: ReverseHttpHost): void {
        this.#unregister();
        try {
            const enrollPath = reverseRoute(this.#publicBaseUrl, ENROLL_SUFFIX);
            const enrollCommitPath = reverseRoute(
                this.#publicBaseUrl,
                ENROLL_COMMIT_SUFFIX,
            );
            const enrollAbortPath = reverseRoute(
                this.#publicBaseUrl,
                ENROLL_ABORT_SUFFIX,
            );
            const ssePath = reverseRoute(this.#publicBaseUrl, SSE_SUFFIX);
            const upstreamPath = reverseRoute(this.#publicBaseUrl, UPSTREAM_SUFFIX);
            const diagPath = reverseRoute(this.#publicBaseUrl, DIAG_SUFFIX);
            const migrationAckPath = reverseRoute(
                this.#publicBaseUrl,
                MIGRATION_ACK_SUFFIX,
            );
            const migrationCommitPath = reverseRoute(
                this.#publicBaseUrl,
                MIGRATION_COMMIT_SUFFIX,
            );
            const wssPath = reverseRoute(this.#publicBaseUrl, WSS_SUFFIX);

            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                enrollPath,
                async (request, response) => {
                    await this.#handleEnroll(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                enrollCommitPath,
                async (request, response) => {
                    await this.#handleEnrollCommit(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                enrollAbortPath,
                async (request, response) => {
                    await this.#handleEnrollAbort(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerRawRoute("get", ssePath, async (request, response) => {
                await this.#handleSse(request, response);
            }));
            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                upstreamPath,
                async (request, response) => {
                    await this.#handleUpstream(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                diagPath,
                async (request, response) => {
                    await this.#handleDiagnostics(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                migrationAckPath,
                async (request, response) => {
                    await this.#handleMigrationAck(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerRawRoute(
                "post",
                migrationCommitPath,
                async (request, response) => {
                    await this.#handleMigrationCommit(request, response);
                },
            ));
            this.#unregisterRoutes.push(server.registerUpgradeHandler(
                wssPath,
                async (request, socket, head) => {
                    await this.#handleWebSocketUpgrade(request, socket, head);
                },
            ));
        } catch (error) {
            this.#unregister();
            throw error;
        }
    }

    stop(): void {
        this.uninstall();
        this.#webSocketServer.close();
    }

    uninstall(): void {
        this.#unregister();
    }

    #unregister(): void {
        for (const remove of this.#unregisterRoutes.splice(0).reverse()) remove();
    }

    #startWssRttSampler(
        webSocket: WebSocket,
        identity: ReverseConnectionIdentity,
        channel: WebServerChannel,
    ): void {
        let pingSentAt: number | undefined;
        let ewmaRttMs: number | undefined;
        let interval: NodeJS.Timeout | undefined;
        const sendPing = () => {
            if (channel.closed || webSocket.readyState !== 1) return;
            if (pingSentAt !== undefined) return;
            pingSentAt = performance.now();
            try {
                webSocket.ping();
            } catch {
                pingSentAt = undefined;
            }
        };
        const onPong = () => {
            if (pingSentAt === undefined) return;
            const sample = Math.max(0, performance.now() - pingSentAt);
            pingSentAt = undefined;
            ewmaRttMs = ewmaRttMs === undefined ? sample : ewmaRttMs * 0.7 + sample * 0.3;
            this.#connections.updateRtt(identity, channel, ewmaRttMs);
        };
        webSocket.on("pong", onPong);
        const initialTimer = setTimeout(() => {
            sendPing();
            interval = setInterval(sendPing, WSS_RTT_INTERVAL_MS);
            interval.unref();
        }, WSS_RTT_INITIAL_DELAY_MS);
        initialTimer.unref();
        channel.onClose(() => {
            clearTimeout(initialTimer);
            if (interval !== undefined) clearInterval(interval);
            webSocket.off("pong", onPong);
        });
    }

    #startEndpointsRefresher(
        identity: ReverseConnectionIdentity,
        channel: WebServerChannel | ReverseSseChannel,
        deliver: (endpoints: ReverseDirectEndpointsControlMessage) => void,
        periodic = true,
    ): void {
        const push = (allowEmpty = false) => {
            if (channel.closed || !this.#connections.isActive(identity, channel)) return;
            const endpoints = this.#directEndpoints?.({ allowEmpty });
            if (endpoints === undefined) return;
            deliver(endpoints);
        };
        this.#endpointPushers.add(push);
        if (periodic) {
            push(false);
        }
        const interval = periodic
            ? setInterval(() => push(false), DIRECT_ENDPOINTS_REFRESH_INTERVAL_MS)
            : undefined;
        interval?.unref();
        channel.onClose(() => {
            if (interval !== undefined) clearInterval(interval);
            this.#endpointPushers.delete(push);
        });
    }

    async #handleEnroll(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const rawBody = await readJsonBody(request);
            const body = asEnrollmentRequest(rawBody);
            const twoPhase = isRecord(rawBody) && rawBody.twoPhase === true;
            const credential =
                body.inviteCode !== undefined
                    ? await this.#credentials.enrollWithInvite({
                          ...(body.hostname === undefined
                              ? {}
                              : { hostname: body.hostname }),
                          ...(body.instance === undefined
                              ? {}
                              : { instance: body.instance }),
                          inviteCode: body.inviteCode,
                          ...(body.attemptId === undefined ? {} : { attemptId: body.attemptId }),
                          twoPhase,
                      })
                    : await this.#credentials.consumeDeviceCode(
                          body.deviceCode!,
                      );
            sendJson(response, 200, {
                controllerUrl: this.#publicBaseUrl,
                ...credential,
            });
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #handleEnrollCommit(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const body = await readJsonBody(request);
            if (
                !isRecord(body) ||
                typeof body.commitToken !== "string" ||
                body.commitToken.length === 0
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseDeviceCodeInvalid,
                    message: "enroll-commit requires commitToken.",
                    retryable: false,
                });
            }
            const result = await this.#credentials.commitInviteEnrollment(
                body.commitToken,
            );
            sendJson(response, 200, result);
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #handleEnrollAbort(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const body = await readJsonBody(request);
            if (
                !isRecord(body) ||
                typeof body.commitToken !== "string" ||
                body.commitToken.length === 0
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseDeviceCodeInvalid,
                    message: "enroll-abort requires commitToken.",
                    retryable: false,
                });
            }
            const result = await this.#credentials.abortInviteEnrollment(
                body.commitToken,
            );
            sendJson(response, 200, result);
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #handleWebSocketUpgrade(
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
        isDirect = false,
    ): Promise<void> {
        try {
            const authentication = await this.#authenticateRequest(request);
            if (
                !hasWebSocketProtocol(request, "devshell-worker-transport.v1") &&
                !hasWebSocketProtocol(request, "devshell-worker-transport.v2") &&
                !hasWebSocketProtocol(request, "devshell-worker-transport.v3") &&
                !hasWebSocketProtocol(request, "devshell-worker-transport.v4")
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseTransportUnavailable,
                    message:
                        "Sec-WebSocket-Protocol devshell-worker-transport.v1, v2, v3 or v4 is required.",
                    retryable: false,
                });
            }

            const linkMode: ReverseLinkMode = isDirect ? "direct" : "relay";
            const endpointScope = readEndpointScope(request, isDirect);
            const directEndpoint = isDirect && typeof request.headers.host === "string"
                ? request.headers.host
                : undefined;

            this.#webSocketServer.handleUpgrade(
                request,
                socket,
                head,
                (webSocket) => {
                    const supportsControl = webSocket.protocol === "devshell-worker-transport.v4";
                    const supportsState =
                        webSocket.protocol === "devshell-worker-transport.v3" ||
                        supportsControl;
                    const acknowledged =
                        webSocket.protocol === "devshell-worker-transport.v2" ||
                        supportsState;
                    // Each physical channel owns a fresh FrameProtocol. Candidate
                    // ACKs must never mutate the live predecessor's receive state.
                    let accepted: { session: string; acceptedThrough: bigint } | undefined;
                    const channel = new WebServerChannel(
                        webSocket as never,
                        {
                            ...(acknowledged
                                ? {
                                      reliableFrames: (session, seq) => {
                                          if (accepted !== undefined) {
                                              if (accepted.session !== session)
                                                  throw new Error("Reverse WSS session changed on a live connection.");
                                              if (seq <= accepted.acceptedThrough)
                                                  return undefined;
                                              if (seq !== accepted.acceptedThrough + 1n)
                                                  throw new Error("Reverse WSS acknowledgement sequence gap.");
                                          } else if (seq !== 1n) {
                                              throw new Error("Reverse WSS session must start at sequence one.");
                                          }
                                          // Commit only bytes accepted by this channel's
                                          // FrameProtocol, preserving its contiguous ACK.
                                          return () => { accepted = { session, acceptedThrough: seq }; };
                                      },
                                  }
                                : {}),
                            ...(supportsControl
                                ? {
                                      onTextMessage: (text: string) => {
                                          if (!text.startsWith("DSR2:diag:")) {
                                              return false;
                                          }
                                          if (text.length > 16_384) {
                                              console.warn(
                                                  `Reverse WSS diagnostic frame dropped (length=${text.length})`,
                                              );
                                              return true;
                                          }
                                          const summary = parseDirectProbeDiagnostic(text);
                                          if (summary !== undefined) {
                                              this.#connections.updateProbeSummary(
                                                  authentication.identity,
                                                  channel,
                                                  summary,
                                              );
                                          }
                                          return true;
                                      },
                                  }
                                : {}),
                        },
                    );
                    channel.onClose((error) => {
                        if (error !== undefined)
                            console.warn("Reverse WSS channel closed:", error.message);
                    });
                    void (async () => {
                        let ready = false;
                        await this.#credentials.runAuthenticated(
                            authentication.identity.descriptor.config.name,
                            authentication.token,
                            async (credentialReplacement) => {
                                ready = await this.#connections.activate(
                                    authentication.identity,
                                    "wss",
                                    channel,
                                    {
                                        credentialReplacement,
                                        directEndpoint,
                                        endpointScope,
                                        linkMode,
                                        signalState: (state) => {
                                            // v2 peers only understand ACK/Ready text messages.
                                            if (!supportsState || webSocket.readyState !== 1) return;
                                            webSocket.send(`DSR2:state:${JSON.stringify(state)}`, { binary: false }, (error) => {
                                                if (error != null) {
                                                    console.warn("Reverse WSS state delivery failed:", error);
                                                    channel.close();
                                                }
                                            });
                                        },
                                    },
                                );
                            },
                        );
                        if (ready && this.#connections.isActive(authentication.identity, channel) &&
                            acknowledged) {
                            // Credential replacement commits AFTER activation.
                            // Do not signal ready before the old token has been
                            // revoked and the new generation has been admitted.
                            await new Promise<void>((resolve, reject) => {
                                webSocket.send("DSR2:ready", { binary: false }, (error) => {
                                    if (error == null) resolve();
                                    else reject(error);
                                });
                            });
                            if (supportsControl) {
                                const sendControl = (message: ReverseControlMessage) => {
                                    if (
                                        channel.closed ||
                                        webSocket.readyState !== 1 ||
                                        !this.#connections.isActive(
                                            authentication.identity,
                                            channel,
                                        )
                                    ) {
                                        return;
                                    }
                                    webSocket.send(
                                        `DSR2:ctrl:${JSON.stringify(message)}`,
                                        { binary: false },
                                        (error) => {
                                            if (error != null) {
                                                console.warn(
                                                    "Reverse WSS control delivery failed:",
                                                    error,
                                                );
                                            }
                                        },
                                    );
                                };
                                this.#controlSenders.set(sendControl, authentication.identity.descriptor.config.name);
                                channel.onClose(() => {
                                    this.#controlSenders.delete(sendControl);
                                });
                                this.#startEndpointsRefresher(
                                    authentication.identity,
                                    channel,
                                    (endpoints) => {
                                        sendControl(endpoints);
                                    },
                                    !isDirect,
                                );
                                const pendingMigration =
                                    await this.#credentials.activeMigrationMessage(
                                        authentication.identity.descriptor.config.name,
                                    );
                                if (pendingMigration !== undefined) {
                                    sendControl(pendingMigration);
                                }
                            }
                        }
                        if (ready && this.#connections.isActive(authentication.identity, channel)) {
                            this.#startWssRttSampler(webSocket, authentication.identity, channel);
                        }
                    })()
                        .catch((error) => {
                            console.warn("Reverse WSS activation failed:", error);
                            channel.close();
                        });
                },
            );
        } catch (error) {
            writeUpgradeError(socket, error);
        }
    }

    async #handleSse(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const authentication = await this.#authenticateRequest(request);
            response.writeHead(200, {
                "Cache-Control": "no-cache, no-transform",
                Connection: "keep-alive",
                "Content-Type": "text/event-stream",
                "X-Accel-Buffering": "no",
            });
            response.flushHeaders();
            const channel = new ReverseSseChannel(
                response,
                readLastEventId(request),
            );
            let ready = false;
            await this.#credentials.runAuthenticated(
                authentication.identity.descriptor.config.name,
                authentication.token,
                async (credentialReplacement) => {
                    ready = await this.#connections.activate(
                        authentication.identity,
                        "sse",
                        channel,
                        {
                            credentialReplacement,
                            endpointScope: "public",
                            linkMode: "relay",
                            signalState: (state) => channel.signalState(state),
                        },
                    );
                },
            );
            if (ready && this.#connections.isActive(authentication.identity, channel)) {
                channel.signalReady();
                const sendSseControl = (message: ReverseControlMessage) => {
                    if (
                        channel.closed ||
                        !this.#connections.isActive(authentication.identity, channel)
                    ) {
                        return;
                    }
                    try {
                        channel.signalControl(message);
                    } catch (error) {
                        console.warn("Reverse SSE control delivery failed:", error);
                    }
                };
                this.#controlSenders.set(sendSseControl, authentication.identity.descriptor.config.name);
                channel.onClose(() => {
                    this.#controlSenders.delete(sendSseControl);
                });
                this.#startEndpointsRefresher(
                    authentication.identity,
                    channel,
                    (endpoints) => {
                        sendSseControl(endpoints);
                    },
                );
                const pendingMigration =
                    await this.#credentials.activeMigrationMessage(
                        authentication.identity.descriptor.config.name,
                    );
                if (pendingMigration !== undefined) {
                    sendSseControl(pendingMigration);
                }
            }
        } catch (error) {
            if (!response.headersSent) {
                sendGatewayError(response, error);
            } else if (!response.writableEnded) {
                try {
                    response.end();
                } catch {
                    // The SSE channel may already own a closed response.
                }
            }
        }
    }

    async #handleUpstream(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const authentication = await this.#authenticateRequest(request);
            const batch = asUpstreamBatch(await readJsonBody(request));
            sendJson(
                response,
                200,
                this.#connections.acceptUpstream(
                    authentication.identity,
                    batch,
                ),
            );
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #handleDiagnostics(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const authentication = await this.#authenticateRequest(request);
            const body = await readJsonBody(request);
            const summary = parseDirectProbeSummaryValue(body);
            if (summary !== undefined) {
                this.#connections.updateProbeSummaryByIdentity(
                    authentication.identity,
                    summary,
                );
            }
            response.statusCode = 204;
            response.end();
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #handleMigrationAck(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const authentication = await this.#authenticateRequest(request);
            const body = await readJsonBody(request);
            if (
                !isRecord(body) ||
                typeof body.migrationId !== "string" ||
                body.migrationId.length === 0 ||
                typeof body.ok !== "boolean"
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseFrameInvalid,
                    message: "Migration ack requires migrationId and ok boolean.",
                    retryable: false,
                });
            }
            await this.#credentials.recordMigrationOutcome(
                body.migrationId,
                authentication.identity.descriptor.config.name,
                body.ok,
                typeof body.error === "string" ? body.error : undefined,
            );
            response.statusCode = 204;
            response.end();
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #handleMigrationCommit(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const authentication = await this.#authenticateRequest(request);
            const body = await readJsonBody(request);
            if (
                !isRecord(body) ||
                typeof body.migrationId !== "string" ||
                body.migrationId.length === 0
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseFrameInvalid,
                    message: "Migration commit requires migrationId.",
                    retryable: false,
                });
            }
            const committed = await this.#credentials.commitMigration(
                body.migrationId,
                authentication.identity.descriptor.config.name,
            );
            if (!committed) {
                sendJson(response, 409, {
                    committed: false,
                    reason: "Migration was cancelled or superseded.",
                });
                return;
            }
            sendJson(response, 200, { committed: true });
        } catch (error) {
            sendGatewayError(response, error);
        }
    }

    async #authenticateRequest(
        request: IncomingMessage,
    ): Promise<ReverseAuthentication> {
        const instance = readRequiredHeader(request, "x-devshell-instance");
        const generation = parseGeneration(
            readRequiredHeader(request, "x-devshell-generation"),
        );
        const token = readBearerToken(request.headers.authorization);
        const descriptor = await this.#credentials.authenticate(instance, token);
        return {
            identity: {
                descriptor,
                generation,
                credentialId: createHash("sha256").update(token).digest("hex"),
            },
            token,
        };
    }
}
function asEnrollmentRequest(value: JsonValue): ReverseEnrollmentRequest {
    if (!isRecord(value)) {
        throw new Error("Enrollment body must be an object.");
    }
    const deviceCode =
        typeof value.deviceCode === "string" && value.deviceCode.trim().length > 0
            ? value.deviceCode
            : undefined;
    const inviteCode =
        typeof value.inviteCode === "string" && value.inviteCode.trim().length > 0
            ? value.inviteCode
            : undefined;
    if (deviceCode === undefined && inviteCode === undefined) {
        throw new Error("Enrollment requires deviceCode or inviteCode.");
    }
    return {
        arch: readString(value.arch, "arch"),
        ...(typeof value.attemptId === "string" ? { attemptId: value.attemptId } : {}),
        ...(deviceCode === undefined ? {} : { deviceCode }),
        ...(typeof value.hostname === "string" ? { hostname: value.hostname } : {}),
        ...(typeof value.instance === "string" ? { instance: value.instance } : {}),
        ...(inviteCode === undefined ? {} : { inviteCode }),
        os: readString(value.os, "os"),
        workerVersion: readString(value.workerVersion, "workerVersion"),
    };
}

function asUpstreamBatch(value: JsonValue): ReverseUpstreamBatch {
    if (
        !isRecord(value) ||
        !Number.isSafeInteger(value.generation) ||
        !Array.isArray(value.frames)
    ) {
        throw new Error("Invalid reverse upstream batch.");
    }
    return {
        generation: value.generation as number,
        frames: value.frames.map((frame) => {
            if (
                !isRecord(frame) ||
                !Number.isSafeInteger(frame.seq) ||
                typeof frame.frame !== "string"
            ) {
                throw new Error("Invalid reverse upstream frame.");
            }
            return {
                frame: frame.frame,
                seq: frame.seq as number,
            };
        }),
    };
}

async function readJsonBody(request: IncomingMessage): Promise<JsonValue> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.byteLength;
        if (size > MAX_JSON_BODY_BYTES) {
            throw new Error("Request body is too large.");
        }
        chunks.push(buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonValue;
}

function readRequiredHeader(request: IncomingMessage, name: string): string {
    const value = request.headers[name];
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Header ${name} is required.`);
    }
    return value;
}

function readEndpointScope(
    request: IncomingMessage,
    isDirect: boolean,
): ReverseEndpointScope {
    if (!isDirect) return "public";
    const raw = request.headers["x-devshell-endpoint-scope"];
    if (raw === "lan" || raw === "campus" || raw === "mesh") return raw;
    return "lan";
}

function readBearerToken(authorization: string | undefined): string {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization ?? "");
    if (match?.[1] === undefined) {
        throw createRemoteError({
            code: runtimeErrorCodes.reverseDeviceTokenInvalid,
            message: "Bearer device token is required.",
            retryable: false,
        });
    }
    return match[1];
}

function parseGeneration(value: string): number {
    const generation = Number(value);
    if (!Number.isSafeInteger(generation) || generation <= 0) {
        throw createRemoteError({
            code: runtimeErrorCodes.reverseGenerationInvalid,
            message: "Connection generation must be a positive integer.",
            retryable: false,
        });
    }
    return generation;
}

function readLastEventId(request: IncomingMessage): number {
    const raw =
        request.headers["last-event-id"] ??
        request.headers["x-devshell-downstream-ack"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value === undefined) return 0;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function hasWebSocketProtocol(
    request: IncomingMessage,
    expected: string,
): boolean {
    const header = request.headers["sec-websocket-protocol"];
    return (
        typeof header === "string" &&
        header.split(",").some((value) => value.trim() === expected)
    );
}

function sendJson(
    response: ServerResponse,
    status: number,
    body: JsonValue,
): void {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
}

function sendGatewayError(response: ServerResponse, error: unknown): void {
    const code = readErrorCode(error);
    const status =
        code === controlErrorCodes.instanceNotFound
            ? 404
            : code === runtimeErrorCodes.reverseDeviceTokenInvalid ||
                code === runtimeErrorCodes.reverseDeviceTokenRevoked
              ? 401
              : code === runtimeErrorCodes.reverseConnectionSuperseded ||
                  code === runtimeErrorCodes.reverseGenerationInvalid
                ? 409
                : 400;
    sendJson(response, status, {
        error: {
            code,
            message: error instanceof Error ? error.message : String(error),
        },
    });
}

function writeUpgradeError(socket: Duplex, error: unknown): void {
    const code = readErrorCode(error);
    const status =
        code === runtimeErrorCodes.reverseDeviceTokenInvalid
            ? "401 Unauthorized"
            : "409 Conflict";
    socket.end(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(
            {
                error: {
                    code,
                    message:
                        error instanceof Error ? error.message : String(error),
                },
            },
        )}`,
    );
}

function readErrorCode(error: unknown): string {
    return typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
        ? error.code
        : runtimeErrorCodes.reverseFrameInvalid;
}

function parseDirectProbeDiagnostic(
    text: string,
): ReverseDirectProbeSummary | undefined {
    if (!text.startsWith("DSR2:diag:")) return undefined;
    try {
        const parsed = JSON.parse(text.slice("DSR2:diag:".length)) as unknown;
        return parseDirectProbeSummaryValue(parsed);
    } catch {
        return undefined;
    }
}

function parseDirectProbeSummaryValue(
    parsed: unknown,
): ReverseDirectProbeSummary | undefined {
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return undefined;
        }
        const record = parsed as Record<string, unknown>;
        if (
            typeof record.outcome !== "string" ||
            typeof record.updatedAtMs !== "number" ||
            !Number.isFinite(record.updatedAtMs)
        ) {
            return undefined;
        }
        const candidates: ReverseDirectProbeCandidateResult[] = [];
        if (Array.isArray(record.candidates)) {
            for (const entry of record.candidates.slice(0, 12)) {
                if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
                    continue;
                }
                const item = entry as Record<string, unknown>;
                if (
                    typeof item.endpoint !== "string" ||
                    typeof item.scope !== "string" ||
                    typeof item.outcome !== "string"
                ) {
                    continue;
                }
                candidates.push({
                    endpoint: item.endpoint.slice(0, 200),
                    outcome: item.outcome.slice(0, 40),
                    scope: item.scope.slice(0, 40),
                    ...(typeof item.stage === "string"
                        ? { stage: item.stage.slice(0, 40) }
                        : {}),
                    ...(typeof item.rttMs === "number" && Number.isFinite(item.rttMs)
                        ? { rttMs: Math.max(0, Math.round(item.rttMs)) }
                        : {}),
                    ...(typeof item.error === "string"
                        ? { error: item.error.slice(0, 240) }
                        : {}),
                });
            }
        }
        return {
            ...(candidates.length > 0 ? { candidates } : {}),
            outcome: record.outcome.slice(0, 40),
            ...(typeof record.reason === "string"
                ? { reason: record.reason.slice(0, 240) }
                : {}),
            ...(typeof record.relayRttMs === "number" &&
            Number.isFinite(record.relayRttMs)
                ? { relayRttMs: Math.max(0, Math.round(record.relayRttMs)) }
                : {}),
            updatedAtMs: Math.max(0, Math.round(record.updatedAtMs)),
            ...(typeof record.winnerEndpoint === "string"
                ? { winnerEndpoint: record.winnerEndpoint.slice(0, 200) }
                : {}),
            ...(typeof record.winnerRttMs === "number" &&
            Number.isFinite(record.winnerRttMs)
                ? { winnerRttMs: Math.max(0, Math.round(record.winnerRttMs)) }
                : {}),
        };
}

export function reverseRoute(publicBaseUrl: string, suffix: string): string {
    const url = new URL(publicBaseUrl);
    const basePath =
        url.pathname === "/" ? "" : url.pathname.replace(/\/$/u, "");
    return `${basePath}/${suffix.replace(/^\//u, "")}`;
}

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: JsonValue | undefined, field: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`${field} must be a non-empty string.`);
    }
    return value;
}
