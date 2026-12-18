import { FrameView } from "./FrameView.js";
import { DesktopInput } from "./Input.js";
import { RemoteComputer } from "./RemoteComputer.js";

const remote = new RemoteComputer();
const canvas = document.getElementById("desktop-canvas") as HTMLCanvasElement;
const instanceSelect = document.getElementById("instance-select") as HTMLSelectElement;
const modeSelect = document.getElementById("mode-select") as HTMLSelectElement;
const refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement;
const connectBtn = document.getElementById("connect-btn") as HTMLButtonElement;
const disconnectBtn = document.getElementById("disconnect-btn") as HTMLButtonElement;
const typeForm = document.getElementById("type-form") as HTMLFormElement;
const typeInput = document.getElementById("type-input") as HTMLInputElement;
const typeBtn = document.getElementById("type-btn") as HTMLButtonElement;
const statusText = document.getElementById("status-text") as HTMLSpanElement;
const revBadge = document.getElementById("rev-badge") as HTMLSpanElement;
const shortcutsBar = document.getElementById("shortcuts-bar") as HTMLDivElement;

const SHORTCUT_PRESETS: Record<
    "default" | "macos",
    ReadonlyArray<{ combo: string; label: string }>
> = {
    default: [
        { combo: "Super", label: "Super" },
        { combo: "Alt+Tab", label: "Alt+Tab" },
        { combo: "Ctrl+c", label: "Ctrl+C" },
        { combo: "Ctrl+v", label: "Ctrl+V" },
        { combo: "Escape", label: "Esc" },
    ],
    macos: [
        { combo: "Cmd+Space", label: "Spotlight" },
        { combo: "Cmd+Tab", label: "Cmd+Tab" },
        { combo: "Cmd+c", label: "Cmd+C" },
        { combo: "Cmd+v", label: "Cmd+V" },
        { combo: "Escape", label: "Esc" },
    ],
};

function renderShortcuts(preset: "default" | "macos"): void {
    shortcutsBar.innerHTML = "";
    const connected = connectBtn.disabled;
    for (const item of SHORTCUT_PRESETS[preset]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.disabled = !connected;
        btn.dataset.combo = item.combo;
        btn.textContent = item.label;
        btn.addEventListener("click", () => {
            if (!activeInstance) return;
            void remote
                .request("input", {
                    args: { combo: item.combo, type: "combo" },
                    instance: activeInstance,
                })
                .catch((error) => {
                    report(
                        `Shortcut error: ${error instanceof Error ? error.message : String(error)}`,
                    );
                });
        });
        shortcutsBar.appendChild(btn);
    }
}

async function detectTargetShortcuts(instance: string): Promise<void> {
    try {
        const doc = await remote.request<{ platform?: { os?: string } }>("doctor", { instance });
        if (activeInstance !== instance) return;
        renderShortcuts(doc?.platform?.os === "macos" ? "macos" : "default");
    } catch {
        if (activeInstance !== instance) return;
        renderShortcuts("default");
    }
}

let activeInstance = "";
let viewerGeneration = 0;
let draftRevision = 0;
let activeLinkMode: "relay" | "webrtc" = "relay";
let statusPollTimer: number | undefined;

function setConnectedUi(connected: boolean): void {
    connectBtn.disabled = connected;
    disconnectBtn.disabled = !connected;
    instanceSelect.disabled = connected;
    refreshBtn.disabled = connected;
    modeSelect.disabled = !connected;
    typeInput.disabled = !connected;
    typeBtn.disabled = !connected;
    for (const btn of shortcutsBar.querySelectorAll<HTMLButtonElement>("button")) {
        btn.disabled = !connected;
    }
}

function stopStatusPoll(): void {
    if (statusPollTimer !== undefined) {
        window.clearInterval(statusPollTimer);
        statusPollTimer = undefined;
    }
}

function startStatusPoll(): void {
    stopStatusPoll();
    statusPollTimer = window.setInterval(() => {
        void refreshStatus();
    }, 3000);
}

function report(message: string): void {
    statusText.textContent = message;
}

const frameView = new FrameView(canvas, (error) => {
    report(`Frame decode error: ${error instanceof Error ? error.message : String(error)}`);
});

const desktopInput = new DesktopInput(
    canvas,
    () => frameView.dimensions,
    async (payload) => {
        if (!activeInstance || !connectBtn.disabled) return;
        try {
            await remote.request("input", { args: payload, instance: activeInstance });
        } catch (error) {
            report(`Input error: ${error instanceof Error ? error.message : String(error)}`);
        }
    },
    async (text) => {
        if (!activeInstance || !connectBtn.disabled) return;
        try {
            await remote.request("type", { instance: activeInstance, text });
        } catch (error) {
            report(`Paste error: ${error instanceof Error ? error.message : String(error)}`);
        }
    },
);

async function refreshInstances(): Promise<void> {
    try {
        const list =
            await remote.request<Array<{ instance: string; ready: boolean; installed: boolean }>>(
                "runtimes",
            );
        instanceSelect.innerHTML = "";
        for (const item of list) {
            const option = document.createElement("option");
            option.value = item.instance;
            option.textContent = `${item.instance}${item.installed ? "" : " (no runtime)"}`;
            instanceSelect.appendChild(option);
        }
        if (list.length > 0 && !activeInstance) {
            activeInstance = list[0]!.instance;
        }
    } catch (error) {
        report(
            `Failed to list instances: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

async function refreshStatus(): Promise<void> {
    if (!activeInstance) return;
    try {
        const status = await remote.request<{
            controlMode: string;
            revision: number;
            viewers: number;
        }>("status", { instance: activeInstance });
        modeSelect.value = status.controlMode;
        revBadge.textContent = `rev ${status.revision}`;
    } catch {
        // Ignore transient status failures while disconnected.
    }
}

connectBtn.addEventListener("click", () => {
    const selected = instanceSelect.value;
    if (!selected) return;
    remote.stop();
    stopStatusPoll();
    const generation = ++viewerGeneration;
    if (activeInstance !== selected) typeInput.value = "";
    activeInstance = selected;
    setConnectedUi(true);
    report(`Connecting screencast for ${selected}...`);
    void refreshStatus();
    void detectTargetShortcuts(selected);
    startStatusPoll();
    void remote
        .watch(
            selected,
            (frame) => {
                if (generation !== viewerGeneration) return;
                frameView.push(frame);
                const linkLabel = activeLinkMode === "webrtc" ? "WebRTC Direct" : "Relay";
                report(
                    `Streaming ${selected} [${linkLabel}] (${frame.width}x${frame.height} @ ${frame.scale}x) — Shift+Esc releases canvas focus`,
                );
            },
            (mode) => {
                if (generation === viewerGeneration) activeLinkMode = mode;
            },
        )
        .catch((error) => {
            if (generation !== viewerGeneration) return;
            report(`Stream ended: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
            if (generation !== viewerGeneration) return;
            viewerGeneration++;
            stopStatusPoll();
            setConnectedUi(false);
        });
});

disconnectBtn.addEventListener("click", async () => {
    viewerGeneration++;
    disconnectBtn.disabled = typeBtn.disabled = typeInput.disabled = true;
    canvas.blur();
    await desktopInput.release();
    remote.stop();
    stopStatusPoll();
    setConnectedUi(false);
    frameView.clear();
    report("Detached viewer (desktop session unchanged).");
});

modeSelect.addEventListener("change", () => {
    if (!activeInstance) return;
    void remote
        .request("mode", { instance: activeInstance, mode: modeSelect.value })
        .then(() => refreshStatus())
        .catch((error) => {
            report(`Control mode error: ${error instanceof Error ? error.message : String(error)}`);
        });
});

refreshBtn.addEventListener("click", () => {
    refreshBtn.disabled = true;
    void refreshInstances().finally(() => {
        if (!connectBtn.disabled) refreshBtn.disabled = false;
    });
});

typeInput.addEventListener("input", () => {
    draftRevision++;
});

typeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = typeInput.value;
    if (!activeInstance || typeBtn.disabled || text.length === 0) return;
    const generation = viewerGeneration;
    const revision = draftRevision;
    typeBtn.disabled = true;
    void remote
        .request("type", { instance: activeInstance, text })
        .then(() => {
            if (generation === viewerGeneration && revision === draftRevision) typeInput.value = "";
        })
        .catch((error) => {
            if (generation !== viewerGeneration) return;
            report(`Send text error: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
            if (generation === viewerGeneration) typeBtn.disabled = false;
        });
});

renderShortcuts("default");
setConnectedUi(false);
void refreshInstances();
