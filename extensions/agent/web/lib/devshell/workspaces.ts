import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 as win32Path } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEVSHELL_WORKSPACE_ANCHOR_FILE = ".devshell-workspace.json";

export interface DevshellWorkspaceAnchor {
  version: 1;
  instance: string;
  workspace: string;
  label?: string;
}

export interface DevshellWorkspaceAnchorRecord extends DevshellWorkspaceAnchor {
  anchorPath: string;
}

export interface DevshellInstanceSummary {
  name: string;
  provider?: string;
  enabled?: boolean;
  ready?: boolean;
  connected?: boolean;
  platform?: string;
}

export function getDevshellHome(): string {
  const configured = process.env.PORTABLE_DEVSHELL_HOME?.trim();
  if (configured) return resolve(configured);
  return join(homedir(), ".devshell");
}

export function getDevshellWorkspacesRoot(): string {
  return join(getDevshellHome(), "agent", "workspaces");
}

export function readDevshellWorkspaceAnchor(cwd: string): DevshellWorkspaceAnchor | null {
  try {
    const file = join(cwd, DEVSHELL_WORKSPACE_ANCHOR_FILE);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DevshellWorkspaceAnchor>;
    if (
      typeof raw.instance !== "string" ||
      !raw.instance.trim() ||
      typeof raw.workspace !== "string" ||
      !raw.workspace.trim()
    ) {
      return null;
    }
    return {
      version: 1,
      instance: raw.instance.trim(),
      workspace: raw.workspace.trim(),
      ...(typeof raw.label === "string" && raw.label.trim() ? { label: raw.label.trim() } : {}),
    };
  } catch {
    return null;
  }
}

export function ensureDevshellWorkspaceAnchor(input: {
  instance: string;
  workspace: string;
  label?: string;
}): DevshellWorkspaceAnchorRecord {
  const instance = input.instance.trim();
  const workspace = input.workspace.trim();
  if (!instance) throw new Error("DevShell instance name is required.");
  if (!workspace) throw new Error("DevShell workspace path is required.");
  if (/[\\/\0]/.test(instance) || instance === "." || instance === "..") {
    throw new Error(`Invalid DevShell instance name: ${instance}`);
  }
  const hash = createHash("sha256").update(`${instance}:${workspace}`).digest("hex").slice(0, 16);
  const anchorPath = join(getDevshellWorkspacesRoot(), instance, hash);
  mkdirSync(anchorPath, { recursive: true });
  const record: DevshellWorkspaceAnchor = {
    version: 1,
    instance,
    workspace,
    label: input.label?.trim() || `[${instance}] ${workspace}`,
  };
  writeFileSync(
    join(anchorPath, DEVSHELL_WORKSPACE_ANCHOR_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  );
  return { ...record, anchorPath };
}

export function listDevshellWorkspaceAnchors(): DevshellWorkspaceAnchorRecord[] {
  const root = getDevshellWorkspacesRoot();
  if (!existsSync(root)) return [];
  const results: DevshellWorkspaceAnchorRecord[] = [];
  for (const instanceEntry of readdirSync(root, { withFileTypes: true })) {
    if (!instanceEntry.isDirectory()) continue;
    const instanceDir = join(root, instanceEntry.name);
    for (const hashEntry of readdirSync(instanceDir, { withFileTypes: true })) {
      if (!hashEntry.isDirectory()) continue;
      const anchorPath = join(instanceDir, hashEntry.name);
      const anchor = readDevshellWorkspaceAnchor(anchorPath);
      if (anchor) results.push({ ...anchor, anchorPath });
    }
  }
  return results.sort((a, b) => (a.label ?? a.workspace).localeCompare(b.label ?? b.workspace));
}

export function formatDevshellWorkspaceLabel(cwd: string): string | null {
  const anchor = readDevshellWorkspaceAnchor(cwd);
  if (!anchor) return null;
  return anchor.label ?? `[${anchor.instance}] ${anchor.workspace}`;
}

export function getDefaultDevshellCliFallbackPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim() || homedir();
    return win32Path.join(userProfile, ".local", "bin", "devshell.cmd");
  }
  const home = env.HOME?.trim() || homedir();
  return join(home, ".local", "bin", "devshell");
}

function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function execDevshellCli(args: string[]): Promise<{ stdout: string }> {
  const configuredBin = process.env.DEVSHELL_CLI_BIN?.trim();
  const primaryBin = configuredBin || "devshell";
  const run = (bin: string) =>
    execFileAsync(bin, args, {
      timeout: 8_000,
      env: process.env,
      windowsHide: true,
      ...(process.platform === "win32" && /\.(cmd|bat)$/i.test(bin) ? { shell: true } : {}),
    });

  try {
    return await run(primaryBin);
  } catch (error) {
    if (configuredBin || !isEnoentError(error)) {
      throw error;
    }
    const fallbackBin = getDefaultDevshellCliFallbackPath(process.platform, process.env);
    if (!existsSync(fallbackBin)) {
      throw error;
    }
    return run(fallbackBin);
  }
}

export async function listDevshellInstances(): Promise<DevshellInstanceSummary[]> {
  try {
    const { stdout } = await execDevshellCli(["instance", "list"]);
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { instances?: unknown }).instances)
          ? (parsed as { instances: unknown[] }).instances
          : [];
      const results: DevshellInstanceSummary[] = [];
      for (const item of items) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        const name = typeof record.name === "string" ? record.name : undefined;
        if (!name) continue;
        const snapshot =
          typeof record.snapshot === "object" && record.snapshot !== null
            ? (record.snapshot as Record<string, unknown>)
            : undefined;
        results.push({
          name,
          ...(typeof record.provider === "string" ? { provider: record.provider } : {}),
          ...(typeof record.enabled === "boolean" ? { enabled: record.enabled } : {}),
          ...(typeof snapshot?.ready === "boolean" ? { ready: snapshot.ready } : {}),
          ...(typeof snapshot?.connected === "boolean" ? { connected: snapshot.connected } : {}),
          ...(typeof snapshot?.platform === "string" ? { platform: snapshot.platform } : {}),
        });
      }
      return results;
    }
    const results: DevshellInstanceSummary[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const parts = line.trim().split(/\t+/);
      const name = parts[0]?.trim();
      if (!name) continue;
      const state = parts[1]?.trim() ?? "";
      const details = parts.slice(2).join(" ");
      const ready = state === "ready" || /\bready=true\b/.test(details);
      const connected = ready || state === "connected" || /\bconnected=true\b/.test(details);
      results.push({
        name,
        ready,
        connected,
      });
    }
    return results;
  } catch {
    return [];
  }
}

type PiExtensionFactory = (pi: unknown) => Promise<void> | void;

function resolvePiSdkEntrypoint(): string | undefined {
  const configured = process.env.PORTABLE_DEVSHELL_PI_SDK_ENTRYPOINT?.trim();
  if (configured && existsSync(configured)) return configured;
  const candidates = [
    resolve(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
    resolve(process.cwd(), "../../node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveDevshellAdaptEntrypoint(): string | undefined {
  const configured = process.env.DEVSHELL_PI_ADAPT_EXTENSION?.trim();
  if (configured && existsSync(configured)) return configured;
  const candidates = [
    resolve(process.cwd(), "../dist/provider/pi/adapt/index.js"),
    resolve(process.cwd(), "../../dist/provider/pi/adapt/index.js"),
    resolve(process.cwd(), "../../../dist/provider/pi/adapt/index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Loads DevShell's `createStandaloneDevshellPiExtension` when `DEVSHELL_PI_ADAPT_EXTENSION`
 * is configured, binding either the remote anchor target or the local workspace cwd.
 */
export async function loadDevshellAdaptExtensionFactory(
  cwd: string,
): Promise<PiExtensionFactory | undefined> {
  const entrypoint = resolveDevshellAdaptEntrypoint();
  if (!entrypoint || !existsSync(entrypoint)) return undefined;
  const sdkEntrypoint = resolvePiSdkEntrypoint();
  if (sdkEntrypoint && !process.env.PORTABLE_DEVSHELL_PI_SDK_ENTRYPOINT) {
    process.env.PORTABLE_DEVSHELL_PI_SDK_ENTRYPOINT = sdkEntrypoint;
  }
  const anchor = readDevshellWorkspaceAnchor(cwd);
  const mod = (await import(/* webpackIgnore: true */ pathToFileURL(entrypoint).href)) as {
    createStandaloneDevshellPiExtension?: (options: {
      cwd?: string;
      target?: { instance: string; workspace: string };
    }) => PiExtensionFactory;
  };
  if (typeof mod.createStandaloneDevshellPiExtension !== "function") {
    return undefined;
  }
  return mod.createStandaloneDevshellPiExtension({
    cwd,
    ...(anchor ? { target: { instance: anchor.instance, workspace: anchor.workspace } } : {}),
  });
}
