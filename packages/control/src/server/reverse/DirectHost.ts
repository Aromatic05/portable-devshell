import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";

import type {
    ControlNetworkConfig,
    ReverseDirectEndpointsControlMessage,
} from "@portable-devshell/shared";

import {
    loadOrCreateReverseDirectCertificate,
    type ReverseDirectCertificate,
} from "./Certificate.js";
import { collectDirectCandidates } from "./Candidates.js";

const PROBE_PATH = "/reverse/v1/probe";
const CONNECT_PATH = "/reverse/v1/connect";
const DEFAULT_TTL_SEC = 300;
const PROBE_TOKEN_SKEW_MS = 60_000;

export interface ReverseDirectHostOptions {
    readonly config: ControlNetworkConfig;
    readonly homeDirectory?: string;
    readonly onUpgrade: (
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
    ) => void | Promise<void>;
}

export class ReverseDirectHost {
    #config: ControlNetworkConfig;
    readonly #homeDirectory?: string;
    readonly #onUpgrade: ReverseDirectHostOptions["onUpgrade"];
    readonly #probeSecret = randomBytes(32);
    #certificate?: ReverseDirectCertificate;
    #server?: HttpsServer;
    #sharedPort?: number;
    #sockets = new Set<Duplex>();

    constructor(options: ReverseDirectHostOptions) {
        this.#config = options.config;
        this.#homeDirectory = options.homeDirectory;
        this.#onUpgrade = options.onUpgrade;
    }

    get spkiSha256(): string | undefined {
        return this.#certificate?.spkiSha256;
    }

    get listeningPort(): number | undefined {
        if (this.#sharedPort !== undefined) return this.#sharedPort;
        const address = this.#server?.address();
        if (address === null || address === undefined || typeof address === "string") {
            return undefined;
        }
        return (address as AddressInfo).port;
    }

    updateConfig(config: ControlNetworkConfig): void {
        this.#config = config;
    }

    /** Prepares the TLS server for single-port multiplexing without binding a separate port. */
    async prepareShared(sharedPort: number): Promise<void> {
        this.#sharedPort = sharedPort;
        if (this.#server !== undefined) return;
        this.#server = await this.#createHttpsServer();
    }

    setSharedPort(sharedPort: number): void {
        this.#sharedPort = sharedPort;
    }

    handleTlsSocket(socket: Socket): void {
        if (this.#server === undefined) {
            socket.destroy();
            return;
        }
        this.#server.emit("connection", socket);
    }

    async start(): Promise<void> {
        if (this.#server !== undefined) return;
        const server = await this.#createHttpsServer();
        const listenHost = this.#config.listenHost ?? "0.0.0.0";
        const listenPort = this.#config.listenPort ?? 18443;
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => reject(error);
            server.once("error", onError);
            server.listen(listenPort, listenHost, () => {
                server.off("error", onError);
                resolve();
            });
        });
        this.#server = server;
    }

    async #createHttpsServer(): Promise<HttpsServer> {
        const certificate = await loadOrCreateReverseDirectCertificate(this.#homeDirectory);
        this.#certificate = certificate;
        const server = createServer(
            {
                cert: certificate.certPem,
                key: certificate.keyPem,
            },
            (request, response) => {
                this.#handleRequest(request, response);
            },
        );
        server.on("connection", (socket) => {
            this.#sockets.add(socket);
            socket.once("close", () => this.#sockets.delete(socket));
        });
        server.on("upgrade", (request, socket, head) => {
            const path = new URL(request.url ?? "/", "https://localhost").pathname;
            if (path !== CONNECT_PATH) {
                socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
                return;
            }
            void Promise.resolve(this.#onUpgrade(request, socket, head)).catch(() => {
                if (!socket.destroyed) socket.destroy();
            });
        });
        return server;
    }

    async stop(): Promise<void> {
        const server = this.#server;
        this.#server = undefined;
        this.#sharedPort = undefined;
        if (server === undefined) return;
        for (const socket of this.#sockets) socket.destroy();
        this.#sockets.clear();
        if (!server.listening) return;
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
        });
    }

    createEndpointsMessage(
        options?: { allowEmpty?: boolean },
    ): ReverseDirectEndpointsControlMessage | undefined {
        const spkiSha256 = this.#certificate?.spkiSha256;
        const port = this.listeningPort;
        if (spkiSha256 === undefined || port === undefined) return undefined;
        const candidates = collectDirectCandidates({
            advertisePorts: this.#config.advertisePorts,
            excludeInterfaces: this.#config.excludeInterfaces,
            includeInterfaces: this.#config.includeInterfaces,
            listenHost: this.#config.listenHost,
            listenPort: port,
        });
        if (candidates.length === 0 && options?.allowEmpty !== true) return undefined;
        return {
            acceptsDiag: true,
            candidates,
            probeToken: this.#issueProbeToken(DEFAULT_TTL_SEC),
            spkiSha256,
            ttlSec: DEFAULT_TTL_SEC,
            type: "endpoints",
            version: 1,
        };
    }

    #handleRequest(request: IncomingMessage, response: ServerResponse): void {
        const path = new URL(request.url ?? "/", "https://localhost").pathname;
        if (request.method === "GET" && path === PROBE_PATH) {
            const token = request.headers["x-devshell-probe-token"];
            if (typeof token !== "string" || !this.#verifyProbeToken(token)) {
                response.statusCode = 403;
                response.end();
                return;
            }
            response.statusCode = 204;
            response.end();
            return;
        }
        response.statusCode = 404;
        response.end();
    }

    #issueProbeToken(ttlSec: number): string {
        const expiresAtMs = Date.now() + ttlSec * 1000;
        const payload = String(expiresAtMs);
        const mac = createHmac("sha256", this.#probeSecret)
            .update(payload)
            .digest("base64url");
        return `${payload}.${mac}`;
    }

    #verifyProbeToken(token: string): boolean {
        const dot = token.indexOf(".");
        if (dot <= 0) return false;
        const payload = token.slice(0, dot);
        const received = token.slice(dot + 1);
        const expiresAtMs = Number(payload);
        if (!Number.isSafeInteger(expiresAtMs)) return false;
        if (Date.now() > expiresAtMs + PROBE_TOKEN_SKEW_MS) return false;
        const expected = createHmac("sha256", this.#probeSecret)
            .update(payload)
            .digest("base64url");
        const receivedBuf = Buffer.from(received, "utf8");
        const expectedBuf = Buffer.from(expected, "utf8");
        return (
            receivedBuf.length === expectedBuf.length &&
            timingSafeEqual(receivedBuf, expectedBuf)
        );
    }
}
