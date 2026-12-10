import { stat } from "fs/promises";
import { isIP } from "net";
import { resolve } from "path";
import { NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { fileManagerPlatform, isFileManagerSupported, isLoopbackHost, launchFileManager } from "@/lib/open-in-file-manager";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PROXIED_OR_REMOTE_ERROR_MESSAGE =
  "Opening the host file explorer is disabled over proxied or remote sessions.";

/** Whether an IP or host:port client address (from X-Forwarded-For or Forwarded for=) is loopback. */
function isLoopbackClientAddress(raw: string): boolean {
  let value = raw.trim().toLowerCase();
  if (!value) return false;
  if (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  if (!value) return false;
  if (value.startsWith("[")) {
    const closing = value.indexOf("]");
    if (closing === -1) return false;
    value = value.slice(1, closing);
  } else if (isIP(value) === 0) {
    // Strip optional :port on IPv4 (e.g. "127.0.0.1:54321"); leave bare IPv6 intact.
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      value = value.slice(0, firstColon);
    }
  }
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value.startsWith("::ffff:")) {
    const mapped = value.slice("::ffff:".length);
    return isIP(mapped) === 4 && mapped.startsWith("127.");
  }
  return isIP(value) === 4 && value.startsWith("127.");
}

function areAllForwardedHostsLoopback(header: string): boolean {
  const entries = header.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) return false;
  return entries.every((entry) => isLoopbackHost(entry) || isLoopbackClientAddress(entry));
}

function areAllForwardedForLoopback(header: string): boolean {
  const entries = header.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) return false;
  return entries.every((entry) => isLoopbackClientAddress(entry));
}

/** Split an RFC 7239 Forwarded header on a delimiter while ignoring quoted characters. */
function splitHeaderRespectingQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes && ch === "\\") {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === "\"") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === delimiter) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function isForwardedHeaderLoopback(header: string): boolean {
  const elements = splitHeaderRespectingQuotes(header, ",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (elements.length === 0) return false;
  for (const element of elements) {
    let sawIdentity = false;
    const directives = splitHeaderRespectingQuotes(element, ";");
    for (const directive of directives) {
      const eq = directive.indexOf("=");
      if (eq === -1) continue;
      const key = directive.slice(0, eq).trim().toLowerCase();
      let val = directive.slice(eq + 1).trim();
      if (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) {
        val = val.slice(1, -1).replace(/\\(.)/g, "$1").trim();
      }
      if (key === "for") {
        sawIdentity = true;
        if (!isLoopbackClientAddress(val)) return false;
      } else if (key === "host") {
        sawIdentity = true;
        if (!isLoopbackHost(val) && !isLoopbackClientAddress(val)) return false;
      }
    }
    if (!sawIdentity) return false;
  }
  return true;
}

/**
 * Whether the request comes directly from loopback on this machine and is not
 * proxied from a remote client (including through Control's web gateway, which
 * strips forwarded client headers, rewrites Host to 127.0.0.1, and adds
 * x-forwarded-prefix).
 */
function isLocalUnproxiedRequest(request: Request): boolean {
  if (!isLoopbackHost(request.headers.get("host"))) return false;

  // Control's extension web gateway (and subpath reverse proxies) set
  // x-forwarded-prefix while stripping client forwarding headers.
  if (request.headers.has("x-forwarded-prefix")) return false;

  const forwardedHost = request.headers.get("x-forwarded-host");
  const forwardedFor = request.headers.get("x-forwarded-for");
  const forwarded = request.headers.get("forwarded");
  const hasForwardedIdentity =
    forwardedHost !== null || forwardedFor !== null || forwarded !== null;

  if (forwardedHost !== null && !areAllForwardedHostsLoopback(forwardedHost)) return false;
  if (forwardedFor !== null && !areAllForwardedForLoopback(forwardedFor)) return false;
  if (forwarded !== null && !isForwardedHeaderLoopback(forwarded)) return false;

  // When running behind a trusted reverse proxy (or receiving proxy-only
  // headers like x-forwarded-proto), Host alone may be rewritten to 127.0.0.1;
  // require verifiable loopback forwarding headers rather than assuming local.
  const isProxied =
    process.env.PI_WEB_TRUST_PROXY === "1"
    || request.headers.has("x-forwarded-proto")
    || request.headers.has("x-forwarded-port");
  if (isProxied && !hasForwardedIdentity) return false;

  return true;
}

/** Whether this request may raise a file-manager window on the server. */
function availabilityFor(request: Request): { supported: boolean; reason: string | null } {
  if (!isLocalUnproxiedRequest(request)) return { supported: false, reason: "remote" };
  if (!isFileManagerSupported(process.platform)) return { supported: false, reason: "unsupported-platform" };
  return { supported: true, reason: null };
}

/** Lets the sidebar pick the button label and disable it when unavailable. */
export async function GET(request: Request) {
  const { supported, reason } = availabilityFor(request);
  // Under WSL this is "win32": Explorer answers, so the button names it.
  return NextResponse.json({ supported, reason, platform: fileManagerPlatform() });
}

/**
 * `{ cwd }` opens the session workspace in the OS file manager; `{ reveal }`
 * shows a file or folder selected in its folder (a file row's menu).
 */
export async function POST(request: Request) {
  try {
    const { supported, reason } = availabilityFor(request);
    if (!supported) {
      return NextResponse.json(
        reason === "remote"
          ? { error: reason, message: PROXIED_OR_REMOTE_ERROR_MESSAGE }
          : { error: reason },
        { status: 403 },
      );
    }

    const body = await request.json() as { cwd?: unknown; reveal?: unknown };
    const reveal = typeof body.reveal === "string" && body.reveal.trim() !== "";
    const requested = reveal ? body.reveal : body.cwd;
    if (typeof requested !== "string" || !requested.trim()) {
      return NextResponse.json({ error: "cwd-required" }, { status: 400 });
    }
    const target = resolve(requested);
    // Authorize before touching the path, so a location outside the allowed
    // roots answers 403 whether or not it exists.
    const roots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(target, roots)) {
      return NextResponse.json({ error: "access-denied" }, { status: 403 });
    }
    const isDirectory = (await stat(target)).isDirectory();
    if (!reveal && !isDirectory) {
      return NextResponse.json({ error: "not-a-directory" }, { status: 400 });
    }

    await launchFileManager(target, process.platform, process.env, reveal);
    return NextResponse.json({ opened: true });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
