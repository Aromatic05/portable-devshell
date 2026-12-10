import type { DebugServerGlobal } from "./debug-types";

export type TerminalEvent =
  | { type: "output"; data: string; offset: number; reset?: boolean }
  | { type: "exit"; exitCode: number }
  | { type: "closed" };

export const TERMINAL_RECONNECT_MS = 120_000;

const DISABLED_ERROR =
  "Integrated node-pty terminal is disabled in DevShell Pi Web. Use the DevShell Terminal page instead.";

export const terminalChecks = {
  runsForegroundProgram: () => false,
};

export function shellEnvironment(
  processEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined && key !== "PI_WEB_PASSWORD") {
      env[key] = value;
    }
  }
  return env;
}

export function terminalShell(): { shell: string; args: string[] } {
  return { shell: "", args: [] };
}

export function createTerminal(_cwd: string, _cols: number, _rows: number, _id?: string): string {
  throw new Error(DISABLED_ERROR);
}

export function hasTerminal(_id: string): boolean {
  return false;
}

export function getTerminalCwd(_id: string): string | undefined {
  return undefined;
}

export function getTerminalStats(_now = Date.now()): DebugServerGlobal["terminals"] {
  return { count: 0, listeners: 0, detached: 0, exited: 0, nextCleanupAt: null };
}

export function subscribeTerminal(
  _id: string,
  _listener: (event: TerminalEvent) => void,
  _after?: number,
): {
  unsubscribe: () => void;
  output: TerminalEvent;
  offset: number;
  reset: boolean;
  exited: boolean;
  exitCode: number | null;
} | null {
  return null;
}

export function writeTerminal(_id: string, _data: string): boolean {
  return false;
}

export function resizeTerminal(_id: string, _cols: number, _rows: number): boolean {
  return false;
}

export function killTerminal(_id: string, _force = false): boolean {
  return false;
}
