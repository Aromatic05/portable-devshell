import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    base64ToUtf8,
    isAndroidHost,
    utf8ToBase64,
    type AndroidNativeHost,
} from "../../src/app/android/Bridge.js";
import { readHashRoute, webRouteHref } from "../../src/app/Route.js";
import { Login } from "../../src/app/session/Login.js";
import { PageSwitcher } from "../../src/view/component/Navigation.js";
import { DevicePage } from "../../src/view/page/Device.js";

describe("Web Android bridge & Device page", () => {
    afterEach(() => {
        delete window.__devshellAndroid;
        delete window.__devshellWebBridge;
    });

    it("round-trips UTF-8 strings including ANSI and Nerd Font glyphs through base64", () => {
        const sample = "\u001b[32m ~/work\u001b[0m 中文测试 🚀\r\n";
        expect(base64ToUtf8(utf8ToBase64(sample))).toBe(sample);
    });

    it("parses and formats the #/device route", () => {
        expect(readHashRoute("#/device")).toEqual({ page: "device" });
        expect(webRouteHref({ page: "device" })).toBe("#/device");
    });

    it("shows Device navigation entry ONLY when Android host bridge is injected", () => {
        expect(isAndroidHost()).toBe(false);
        const { rerender } = render(
            <PageSwitcher
                active={{ page: "overview" }}
                applications={[]}
                counts={{ instances: 0 }}
                extensionPages={[]}
                navigate={vi.fn()}
            />,
        );
        expect(screen.queryByRole("button", { name: "Device" })).toBeNull();

        window.__devshellAndroid = {};
        expect(isAndroidHost()).toBe(true);
        rerender(
            <PageSwitcher
                active={{ page: "overview" }}
                applications={[]}
                counts={{ instances: 0 }}
                extensionPages={[]}
                navigate={vi.fn()}
            />,
        );
        expect(screen.getByRole("button", { name: "Device" })).toBeTruthy();
    });

    it("coordinates logout and native unbind on DevicePage", async () => {
        const onRequestUnbind = vi.fn();
        const onRequestRescan = vi.fn();
        const onOpenLocalArch = vi.fn();
        const host: AndroidNativeHost = {
            getDeviceInfo: () =>
                JSON.stringify({
                    arch: "aarch64",
                    boundUrl: "https://my-control.example.com/web/",
                    containerRunning: true,
                    hasRoot: true,
                    workerInstance: "android-arch",
                    workerOnline: true,
                    workerRunning: true,
                }),
            onOpenLocalArch,
            onRequestRescan,
            onRequestUnbind,
        };
        window.__devshellAndroid = host;

        const onLogout = vi.fn(async () => undefined);
        const onReconnect = vi.fn(async () => undefined);

        render(
            <DevicePage
                authMode="token"
                onLogout={onLogout}
                onReconnect={onReconnect}
                serverStatus="online"
                transportLink={{
                    candidateType: "srflx",
                    mode: "webrtc",
                    rttMs: 14,
                }}
            />,
        );

        expect(screen.getByText("https://my-control.example.com/web/")).toBeTruthy();
        expect(screen.getByText(/P2P WebRTC · 14ms/)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Scan New QR" }));
        expect(onRequestRescan).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole("button", { name: "Open Local Runtime" }));
        expect(onOpenLocalArch).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole("button", { name: "Disconnect & Unbind" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Disconnect" }));

        await waitFor(() => {
            expect(onLogout).toHaveBeenCalledTimes(1);
            expect(onRequestUnbind).toHaveBeenCalledTimes(1);
        });
    });

    it("exposes Scan New QR and Disconnect Control escape buttons on Login only inside Android", () => {
        const onLogin = vi.fn(async () => false);
        const { rerender } = render(<Login authMode="token" onLogin={onLogin} />);
        expect(screen.queryByRole("button", { name: "Scan New QR" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Disconnect Control" })).toBeNull();

        const onRequestRescan = vi.fn();
        const onRequestUnbind = vi.fn();
        window.__devshellAndroid = { onRequestRescan, onRequestUnbind };
        rerender(<Login authMode="token" onLogin={onLogin} />);

        fireEvent.click(screen.getByRole("button", { name: "Scan New QR" }));
        expect(onRequestRescan).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole("button", { name: "Disconnect Control" }));
        expect(onRequestUnbind).toHaveBeenCalledTimes(1);
    });
});
