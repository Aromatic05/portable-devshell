import { WebSocket } from "ws";

import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import { errInfo } from "../HttpUtils.js";

import type { ClientHub } from "./ClientHub.js";

export async function attachTerminalClient(
    hub: ClientHub,
    orch: HarnessOrchestrator,
    terminals: TerminalSessionManager,
    threadId: string,
    socket: WebSocket,
): Promise<void> {
    const s = { socket, alive: true };
    hub.terminalClients.add(s);
    socket.on("pong", () => (s.alive = true));
    socket.on("message", () => (s.alive = true));
    socket.on("close", () => hub.terminalClients.delete(s));
    socket.on("error", () => hub.terminalClients.delete(s));
    try {
        const { thread, workPath } = await orch.resolveThreadLocalWorkPath(threadId);
        if (socket.readyState !== WebSocket.OPEN) {
            hub.terminalClients.delete(s);
            return;
        }
        terminals.attachClient(threadId, thread.projectId, workPath, socket);
    } catch (err) {
        hub.terminalClients.delete(s);
        const info = errInfo(err);
        try {
            socket.close(
                info.code === "thread.not_found" ? 4404 : 4400,
                info.message.slice(0, 120),
            );
        } catch {
            /* ignore */
        }
    }
}
