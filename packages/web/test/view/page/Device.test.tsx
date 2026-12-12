import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DevicePage } from "../../../src/view/page/Device.js";

describe("DevicePage", () => {
    afterEach(() => {
        delete window.__devshellAndroid;
        vi.restoreAllMocks();
    });

    it("copies Control URL, refreshes device info, and confirms Disconnect & Unbind inside Android host", async () => {
        const onRequestUnbind = vi.fn();
        const onRequestRescan = vi.fn();
        const onOpenLocalArch = vi.fn();
        window.__devshellAndroid = {
            getDeviceInfo: () =>
                JSON.stringify({
                    arch: "arm64-v8a",
                    boundUrl: "https://control.example.com/web/",
                    containerRunning: true,
                    hasRoot: false,
                    workerInstance: "android-arch",
                    workerOnline: true,
                    workerRunning: true,
                }),
            onOpenLocalArch,
            onRequestRescan,
            onRequestUnbind,
        };
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });

        const onLogout = vi.fn().mockResolvedValue(undefined);
        const onReconnect = vi.fn().mockResolvedValue(undefined);

        render(
            <DevicePage
                authMode="token"
                onLogout={onLogout}
                onReconnect={onReconnect}
                serverStatus="offline"
            />,
        );

        expect(screen.getByText(/Control is currently offline/i)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Copy" }));
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith("https://control.example.com/web/");
            expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
        });

        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        expect(screen.getByRole("button", { name: "Refreshed" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Disconnect & Unbind" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Disconnect" }));
        await waitFor(() => {
            expect(onLogout).toHaveBeenCalledTimes(1);
            expect(onRequestUnbind).toHaveBeenCalledTimes(1);
        });
    });
});
