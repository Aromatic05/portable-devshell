"use client";

import type { TerminalTab } from "./terminal-tab-state";

interface Props {
  tab: TerminalTab;
  active: boolean;
  onNew: () => void;
  onRestart: () => void;
  onClosed: () => void;
  onCloseError: (message: string) => void;
}

export function TerminalPanel({ tab, onClosed }: Props) {
  return (
    <section
      className="terminal-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        height: "100%",
        padding: 24,
        color: "var(--text-muted)",
        textAlign: "center",
      }}
    >
      <div style={{ fontSize: 14, color: "var(--text)" }}>
        Integrated terminal is disabled in DevShell Pi Web (<code>node-pty</code> removed).
      </div>
      <div style={{ fontSize: 12 }}>
        Use the DevShell Terminal page for local and remote Worker shells ({tab.cwd}).
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <a
          href="/web/#/terminal"
          style={{
            padding: "6px 12px",
            borderRadius: 6,
            background: "var(--accent)",
            color: "var(--accent-contrast)",
            fontSize: 12,
            textDecoration: "none",
          }}
        >
          Open DevShell Terminal
        </a>
        <button
          type="button"
          onClick={onClosed}
          style={{
            padding: "6px 12px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "none",
            color: "var(--text)",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          Close Tab
        </button>
      </div>
    </section>
  );
}
