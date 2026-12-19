import { ControlSocketListener } from "../channel/Socket.js";
import { ControlTransportServer, type ControlTransportRouteProvider } from "./Server.js";

export class ControlSocketServer {
    readonly #listener: ControlSocketListener;
    readonly #server: ControlTransportServer;

    constructor(options: {
        onConnectionDetached?: (connectionId: string) => void;
        routes: ControlTransportRouteProvider;
        socketPath: string;
    }) {
        this.#listener = new ControlSocketListener({
            socketPath: options.socketPath,
        });
        this.#server = new ControlTransportServer({
            listeners: [this.#listener],
            onConnectionDetached: options.onConnectionDetached,
            routes: options.routes,
        });
    }

    async start(): Promise<void> {
        await this.#server.start();
    }

    async stop(): Promise<void> {
        await this.close();
        await this.removeEndpoint();
    }

    async close(): Promise<void> {
        await this.#server.close();
    }

    async removeEndpoint(): Promise<void> {
        await this.#listener.removeEndpoint();
    }
}
