import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { runComputerScript } from "../src/ComputerScriptRunner.js";
import { ComputerSession } from "../src/Session.js";
import { decodeFrame } from "../src/Wire.js";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = resolve(TEST_DIR, "..");

function findHelperBinary(): string | undefined {
    for (const candidate of [
        resolve(EXT_DIR, "runtime/target/release/devshell-computer-helper"),
        resolve(EXT_DIR, "runtime/target/debug/devshell-computer-helper"),
    ]) {
        if (existsSync(candidate)) return candidate;
    }
    return undefined;
}

function hasCommand(cmd: string): boolean {
    try {
        execFileSync("which", [cmd], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
}

function hasPythonGtk3(): boolean {
    try {
        execFileSync(
            "python3",
            ["-c", 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk'],
            { stdio: "ignore" },
        );
        return true;
    } catch {
        return false;
    }
}

function wrapChildAsWorkerProcess(child: ChildProcess): ExtensionWorkerProcess {
    if (!child.stdout || !child.stdin) {
        throw new Error("Helper child process missing stdio pipes.");
    }
    const iter = child.stdout[Symbol.asyncIterator]();
    return {
        async read(): Promise<Uint8Array | undefined> {
            const { done, value } = await iter.next();
            return done ? undefined : new Uint8Array(value as Buffer);
        },
        async write(chunk: Uint8Array): Promise<void> {
            await new Promise<void>((resolveWrite, rejectWrite) => {
                child.stdin!.write(chunk, (error) => {
                    if (error) rejectWrite(error);
                    else resolveWrite();
                });
            });
        },
        async finish(): Promise<void> {
            child.stdin!.end();
        },
        async close(): Promise<void> {
            if (!child.killed) child.kill();
        },
    };
}

const HELPER_BIN = process.platform === "linux" ? findHelperBinary() : undefined;

describe("Linux real-desktop integration", () => {
    const canTestNiri =
        HELPER_BIN !== undefined &&
        Boolean(process.env["WAYLAND_DISPLAY"]) &&
        Boolean(process.env["NIRI_SOCKET"]) &&
        hasCommand("niri");

    it(
        "drives live niri Wayland session non-destructively (doctor, displays, windows, screenshot, fast cast, QuickJS)",
        { skip: !canTestNiri, timeout: 20_000 },
        async () => {
            const child = spawn(HELPER_BIN!, ["--stdio-wire"], {
                stdio: ["pipe", "pipe", "pipe"],
            });
            const session = new ComputerSession(wrapChildAsWorkerProcess(child), (error) => {
                throw error instanceof Error ? error : new Error(String(error));
            });

            try {
                const probe = (await session.request("probe")) as Record<
                    string,
                    ExtensionJsonValue
                >;
                assert.equal(probe["backend"], "linux");

                const doctor = (await session.request("doctor")) as {
                    capabilities?: { input?: string[] };
                    input?: { wayland_virtual_keyboard?: { ok?: boolean } };
                    platform?: { xdg_current_desktop?: string };
                    readiness?: { can_send_development_input?: boolean };
                };
                assert.equal(doctor.platform?.xdg_current_desktop, "niri");
                assert.equal(doctor.input?.wayland_virtual_keyboard?.ok, true);
                assert.equal(doctor.readiness?.can_send_development_input, true);
                assert.ok(
                    Array.isArray(doctor.capabilities?.input) &&
                        doctor.capabilities.input.includes("wayland_virtual_keyboard"),
                );

                const displays = (await session.request("displays")) as Array<{ scale?: number }>;
                assert.ok(Array.isArray(displays) && displays.length >= 1);
                const primaryScale = Number(displays[0]?.scale ?? 1);
                assert.ok(primaryScale > 0);

                const script = await runComputerScript({
                    actor: "cli",
                    binding: {
                        invoke: async (method, input) =>
                            method === "status"
                                ? session.status()
                                : session.request(method, input ?? {}),
                        invokeHandle: async () => {
                            throw new Error("unused");
                        },
                        openHandle: async () => {
                            throw new Error("unused");
                        },
                    },
                    instance: "live-niri",
                    requestId: "niri-e2e-1",
                    signal: new AbortController().signal,
                    source: `
                        const displays = await computer.displays();
                        const wins = await computer.windows();
                        const shot = await computer.screenshot();
                        return { displays: displays.length, wins: Array.isArray(wins) ? wins.length : (wins.windows || []).length, shot };
                    `,
                });
                const value = script.value as {
                    displays: number;
                    shot: { scale?: number; source?: string };
                };
                assert.ok(value.displays >= 1);
                assert.equal(value.shot.source, "grim");
                assert.ok(Math.abs(Number(value.shot.scale) - primaryScale) < 0.01);

                // Verify fast JPEG Screencast delivers >= 4 frames in 1.2s with accurate HiDPI scale
                const ac = new AbortController();
                const received: Array<{
                    width: number;
                    height: number;
                    scale: number;
                    bytes: number;
                }> = [];
                const timer = setTimeout(() => ac.abort(), 1200);
                try {
                    for await (const wireRecord of session.frames(ac.signal)) {
                        const frame = decodeFrame(wireRecord.subarray(5));
                        received.push({
                            bytes: frame.payload.length,
                            height: frame.height,
                            scale: frame.scale,
                            width: frame.width,
                        });
                    }
                } catch (error) {
                    if (!(error instanceof Error && error.name === "AbortError")) throw error;
                } finally {
                    clearTimeout(timer);
                }
                assert.ok(
                    received.length >= 4,
                    `expected >= 4 cast frames in 1.2s, got ${received.length}`,
                );
                assert.ok(Math.abs(received[0]!.scale - primaryScale) < 0.01);
                assert.equal(session.viewers, 0);

                await session.close();
            } finally {
                if (!child.killed) child.kill();
            }
        },
    );

    const canTestIsolatedX11 =
        HELPER_BIN !== undefined &&
        hasCommand("Xvnc") &&
        hasCommand("dbus-run-session") &&
        hasCommand("xdotool") &&
        hasCommand("xclip") &&
        hasPythonGtk3();

    it(
        "drives isolated headless X11 session (Xvnc + dbus-run-session + GTK3 interaction, AT-SPI, screenshot, cast, clipboard)",
        { skip: !canTestIsolatedX11, timeout: 30_000 },
        async () => {
            const displayNum = 95 + (process.pid % 20);
            const display = `:${displayNum}`;
            const socketPath = `/tmp/.X11-unix/X${displayNum}`;

            const xvnc = spawn(
                "Xvnc",
                [
                    display,
                    "-SecurityTypes",
                    "None",
                    "-geometry",
                    "1280x720",
                    "-depth",
                    "24",
                    "-rfbport",
                    "0",
                    "-nolisten",
                    "tcp",
                ],
                { stdio: "ignore" },
            );

            try {
                for (let i = 0; i < 40; i++) {
                    if (existsSync(socketPath)) break;
                    await new Promise((r) => setTimeout(r, 100));
                }
                assert.ok(existsSync(socketPath), `Xvnc failed to open ${socketPath}`);

                // Spawn an isolated dbus-run-session running a tiny node driver that starts GTK3 + helper
                const x11Env: NodeJS.ProcessEnv = { ...process.env };
                delete x11Env["WAYLAND_DISPLAY"];
                delete x11Env["NIRI_SOCKET"];
                delete x11Env["HYPRLAND_INSTANCE_SIGNATURE"];
                delete x11Env["SWAYSOCK"];
                delete x11Env["DBUS_SESSION_BUS_ADDRESS"];
                x11Env["DISPLAY"] = display;
                x11Env["XDG_SESSION_TYPE"] = "x11";
                x11Env["XDG_CURRENT_DESKTOP"] = "X11";
                x11Env["GSETTINGS_BACKEND"] = "memory";
                x11Env["GTK_A11Y"] = "atspi";
                x11Env["NO_AT_BRIDGE"] = "0";

                const gtkScript = [
                    "import gi",
                    'gi.require_version("Gtk", "3.0")',
                    "from gi.repository import Gtk",
                    'win = Gtk.Window(title="DevShell X11 Target")',
                    "win.set_default_size(420, 220)",
                    "win.move(100, 100)",
                    "box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)",
                    "box.set_border_width(20)",
                    "entry = Gtk.Entry()",
                    'entry.set_placeholder_text("Type here")',
                    'btn = Gtk.Button(label="Submit Action")',
                    'lbl = Gtk.Label(label="ready")',
                    "def on_click(_):",
                    "    txt = entry.get_text()",
                    '    lbl.set_text("done:" + txt)',
                    '    print("GTK_EVENT:CLICKED:" + txt, flush=True)',
                    'btn.connect("clicked", on_click)',
                    "box.pack_start(entry, False, False, 0)",
                    "box.pack_start(btn, False, False, 0)",
                    "box.pack_start(lbl, False, False, 0)",
                    "win.add(box)",
                    "win.show_all()",
                    'print("GTK_EVENT:READY", flush=True)',
                    "Gtk.main()",
                ].join("\n");

                const runnerScript = `
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { ComputerSession } from "${resolve(EXT_DIR, "dist/Session.js")}";
import { decodeFrame } from "${resolve(EXT_DIR, "dist/Wire.js")}";

const bgProcs = [];
try {
  // Start ephemeral AT-SPI bus & registryd inside this isolated dbus-run-session if available.
  if (existsSync("/usr/lib/at-spi-bus-launcher")) {
    const launcher = spawn("/usr/lib/at-spi-bus-launcher", ["--launch-immediately"], { stdio: "ignore" });
    bgProcs.push(launcher);
    await new Promise((r) => setTimeout(r, 300));
    try {
      const rawAddr = execFileSync("busctl", ["--user", "call", "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress"], { encoding: "utf8" }).trim();
      const m = rawAddr.match(/^s\\s+"(.+)"$/);
      if (m && existsSync("/usr/lib/at-spi2-registryd")) {
        const reg = spawn("/usr/lib/at-spi2-registryd", [], {
          env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: m[1] },
          stdio: "ignore",
        });
        bgProcs.push(reg);
        await new Promise((r) => setTimeout(r, 250));
      }
      execFileSync("busctl", ["--user", "set-property", "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Status", "IsEnabled", "b", "true"], { stdio: "ignore" });
    } catch {}
  }

  const app = spawn("python3", ["-u", "-c", ${JSON.stringify(gtkScript)}], { stdio: ["ignore", "pipe", "ignore"] });
  bgProcs.push(app);
  const gtkEvents = [];
  app.stdout.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split(/\\r?\\n/)) {
      if (line.trim()) gtkEvents.push(line.trim());
    }
  });
  for (let i = 0; i < 40; i++) {
    if (gtkEvents.includes("GTK_EVENT:READY")) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const helper = spawn(${JSON.stringify(HELPER_BIN!)}, ["--stdio-wire"], { stdio: ["pipe", "pipe", "pipe"] });
  bgProcs.push(helper);
  const it = helper.stdout[Symbol.asyncIterator]();
  const proc = {
    async read() { const { done, value } = await it.next(); return done ? undefined : new Uint8Array(value); },
    async write(bytes) { await new Promise((res, rej) => helper.stdin.write(bytes, (e) => e ? rej(e) : res())); },
    async finish() { helper.stdin.end(); },
    async close() { if (!helper.killed) helper.kill(); },
  };
  const session = new ComputerSession(proc, (e) => { throw e; });

  const doctor = await session.request("doctor");
  const displays = await session.request("displays");
  const wins = await session.request("windows");
  const target = (wins.windows || []).find((w) => w.title === "DevShell X11 Target");
  if (!target) throw new Error("GTK target window missing from X11 windows: " + JSON.stringify(wins));

  const focus = await session.request("focus", { windowId: target.window_id });
  const obs = await session.request("observe", { maxDepth: 8, maxNodes: 60 });
  const a11yNodes = Array.isArray(obs?.accessibility_tree) ? obs.accessibility_tree : [];

  await session.request("click", { x: target.bounds.x + 120, y: target.bounds.y + 38 });
  await new Promise((r) => setTimeout(r, 120));
  await session.request("type", { text: "devshell-x11-pass" });
  await new Promise((r) => setTimeout(r, 120));

  const submitNode = a11yNodes.find((n) => String(n.name || "").includes("Submit Action"));
  let usedAtSpiAct = false;
  if (submitNode && (submitNode.element_index ?? submitNode.index) !== undefined) {
    const ref = "e" + (submitNode.element_index ?? submitNode.index);
    try {
      await session.request("act", { ref, action: "click" });
      usedAtSpiAct = true;
    } catch {}
  }
  if (!usedAtSpiAct) {
    await session.request("key", { combo: "Tab" });
    await new Promise((r) => setTimeout(r, 100));
    await session.request("key", { combo: "space" });
  }
  await new Promise((r) => setTimeout(r, 250));

  const shot = await session.request("screenshot");
  const ac = new AbortController();
  const castFrames = [];
  const timer = setTimeout(() => ac.abort(), 1000);
  try {
    for await (const wireRecord of session.frames(ac.signal)) {
      const f = decodeFrame(wireRecord.subarray(5));
      castFrames.push({ width: f.width, height: f.height, scale: f.scale, bytes: f.payload.length });
      if (castFrames.length >= 2) { ac.abort(); break; }
    }
  } catch (e) { if (e?.name !== "AbortError") throw e; } finally { clearTimeout(timer); }

  await session.request("clipboard", { op: "set", text: "x11-clipboard-ok" });
  const clipboard = await session.request("clipboard", { op: "get" });

  await session.close();
  console.log(JSON.stringify({
    a11yCount: a11yNodes.length,
    castFrames,
    clipboard,
    displays,
    doctor: {
      niriOk: doctor.windowing?.backends?.niri?.ok,
      preferredInput: doctor.capabilities?.preferred?.input,
      preferredScreenshot: doctor.capabilities?.preferred?.screenshot,
      x11Ok: doctor.platform?.x11_display?.ok,
    },
    focus,
    gtkEvents,
    screenshot: { height: shot.height, scale: shot.scale, source: shot.source, width: shot.width },
    targetWindow: { backend: target.backend, bounds: target.bounds, title: target.title },
    usedAtSpiAct,
  }));
} finally {
  for (const p of bgProcs) {
    try { p.kill(); } catch {}
  }
  process.exit(0);
}
`;

                const output = execFileSync(
                    "dbus-run-session",
                    ["--", "node", "--input-type=module", "-e", runnerScript],
                    {
                        encoding: "utf8",
                        env: x11Env,
                        stdio: ["ignore", "pipe", "pipe"],
                        timeout: 25_000,
                    },
                );
                const lastLine = output.trim().split(/\r?\n/u).at(-1);
                assert.ok(lastLine, "X11 driver produced no output");
                const report = JSON.parse(lastLine) as {
                    castFrames: Array<{ height?: number; width?: number }>;
                    clipboard: { text?: string };
                    displays: unknown[];
                    doctor: {
                        niriOk?: boolean;
                        preferredInput?: string;
                        preferredScreenshot?: string;
                        x11Ok?: boolean;
                    };
                    focus: { ok?: boolean };
                    gtkEvents: string[];
                    screenshot: {
                        height?: number;
                        scale?: number;
                        source?: string;
                        width?: number;
                    };
                    targetWindow: { title?: string };
                };

                assert.equal(report.doctor.x11Ok, true);
                assert.equal(report.doctor.niriOk, false);
                assert.equal(report.doctor.preferredInput, "xdotool");
                assert.equal(report.doctor.preferredScreenshot, "x11");
                assert.deepEqual(report.displays, [
                    {
                        height: 720,
                        id: display,
                        name: "x11-root",
                        primary: true,
                        scale: 1,
                        width: 1280,
                    },
                ]);
                assert.equal(report.targetWindow.title, "DevShell X11 Target");
                assert.equal(report.focus.ok, true);
                assert.ok(
                    report.gtkEvents.includes("GTK_EVENT:CLICKED:devshell-x11-pass"),
                    `Expected GTK button click callback, got: ${JSON.stringify(report.gtkEvents)}`,
                );
                assert.equal(report.screenshot.source, "x11");
                assert.equal(report.screenshot.width, 1280);
                assert.equal(report.screenshot.height, 720);
                assert.equal(report.screenshot.scale, 1);
                assert.ok(report.castFrames.length >= 2);
                assert.equal(report.castFrames[0].width, 1280);
                assert.equal(report.castFrames[0].height, 720);
                assert.equal(report.clipboard.text, "x11-clipboard-ok");
            } finally {
                if (!xvnc.killed) xvnc.kill();
            }
        },
    );
});
