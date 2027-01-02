import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
} from "../../../../context/HarnessContext.js";
import { resolveAuthTerminalWsUrl } from "../../../../lib/endpoint.js";
import { resolveTheme } from "../../../../lib/theme.js";
import styles from "../../../../styles/Overlays.module.css";
import { Btn, Tag } from "../../../ui/Primitives.js";

export function AuthTerminalView({
    flowId,
    instructions,
    onClose,
    onExited,
}: {
    readonly flowId: string;
    readonly instructions?: string;
    readonly onClose: () => void;
    readonly onExited?: (code: number | null) => void;
}) {
    const { endpoint } = useHarnessClient();
    const resolvedTheme = useHarnessSelector((s) => resolveTheme(s.server.settings.theme));
    const { t } = useI18n();
    const hostRef = useRef<HTMLDivElement | null>(null);
    const onExitedRef = useRef(onExited);
    onExitedRef.current = onExited;
    const [status, setStatus] = useState<"connecting" | "live" | "exited">("connecting");
    const [exitCode, setExitCode] = useState<number | null>(null);

    useEffect(() => {
        const container = hostRef.current;
        if (!container) return;

        const isDark = resolvedTheme === "dark";
        const term = new Terminal({
            cursorBlink: true,
            fontSize: 12,
            fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
            scrollback: 2000,
            theme: isDark
                ? {
                      background: "#121316",
                      foreground: "#e4e7ec",
                      cursor: "#7aa2f7",
                  }
                : {
                      background: "#fafafa",
                      foreground: "#1f2328",
                      cursor: "#2563eb",
                  },
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(container);
        fit.fit();
        term.focus();

        let disposed = false;
        let ws: WebSocket | null = null;
        const ac = new AbortController();

        const sendResize = () => {
            try {
                fit.fit();
            } catch {
                // ignore
            }
            if (ws?.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
            }
        };

        const openSocket = (wsUrl: string) => {
            if (disposed) return;
            let socket: WebSocket;
            try {
                socket = new WebSocket(wsUrl);
            } catch {
                setStatus("exited");
                return;
            }
            ws = socket;

            socket.addEventListener("open", () => {
                if (disposed) return;
                setStatus("live");
                sendResize();
            });
            socket.addEventListener("message", (ev) => {
                if (disposed) return;
                try {
                    const msg = JSON.parse(String(ev.data)) as {
                        type?: string;
                        data?: string;
                        code?: number | null;
                    };
                    if (msg.type === "data" && typeof msg.data === "string") {
                        term.write(msg.data);
                    } else if (msg.type === "exit") {
                        const code = typeof msg.code === "number" ? msg.code : null;
                        setExitCode(code);
                        setStatus("exited");
                        onExitedRef.current?.(code);
                    }
                } catch {
                    // ignore
                }
            });
            socket.addEventListener("close", () => {
                if (!disposed) setStatus((prev) => (prev === "exited" ? prev : "exited"));
            });
        };

        void resolveAuthTerminalWsUrl(endpoint, flowId, ac.signal).then(openSocket, () => {
            if (!disposed) setStatus("exited");
        });

        const inputDisp = term.onData((data) => {
            if (ws?.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "input", data }));
            }
        });

        const ro = new ResizeObserver(() => sendResize());
        ro.observe(container);

        return () => {
            disposed = true;
            ac.abort();
            ro.disconnect();
            inputDisp.dispose();
            ws?.close();
            term.dispose();
        };
    }, [endpoint, flowId, resolvedTheme]);

    return (
        <div className={styles.providerInlinePanel} style={{ gap: 8 }}>
            <div className="h-between" style={{ flexWrap: "wrap", gap: 8 }}>
                <div className={styles.row} style={{ gap: 6 }}>
                    <Tag
                        variant={
                            status === "live"
                                ? "blue"
                                : status === "exited"
                                  ? exitCode === 0
                                      ? "emerald"
                                      : "neutral"
                                  : "amber"
                        }
                    >
                        {status === "live"
                            ? t("Terminal live")
                            : status === "exited"
                              ? t("Terminal exited")
                              : t("Connecting...")}
                    </Tag>
                    {instructions && <span className={styles.muted}>{instructions}</span>}
                </div>
                <Btn size="xs" variant="ghost" onClick={onClose}>
                    {status === "exited" ? t("Done") : t("Close")}
                </Btn>
            </div>
            <div
                ref={hostRef}
                style={{
                    width: "100%",
                    height: 280,
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 6,
                    overflow: "hidden",
                    padding: 4,
                    background: resolvedTheme === "dark" ? "#121316" : "#fafafa",
                }}
            />
        </div>
    );
}
