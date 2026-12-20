import { render, screen } from "@testing-library/react";
import { Format } from "@portable-devshell/shared";
import { expect, it } from "vitest";

import { SystemResources } from "../../../src/view/component/SystemResources.js";
import { presentWorker, WorkerDiagnostics } from "../../../src/view/component/WorkerDiagnostics.js";
import { overviewAlertRoute } from "../../../src/view/ReadModel.js";

it("formats resource boundaries without representing unavailable values as zero", () => {
    expect(Format.bytes(0)).toBe("0 B");
    expect(Format.bytes(1024)).toBe("1 KiB");
    expect(Format.percent(0)).toBe("0%");
    expect(Format.percent(undefined)).not.toBe(Format.percent(0));
    expect(Format.duration(3660)).toBe("1h 1m");
    expect(Format.duration(90_000)).toBe("1d 1h");
    expect(Format.bytes(undefined)).not.toBe(Format.bytes(0));
});

it("keeps controller and partial alerts on Overview while routing instance alerts to Instances", () => {
    expect(overviewAlertRoute("controller.diskPressure")).toBe("#/overview");
    expect(overviewAlertRoute("controller.memoryPressure")).toBe("#/overview");
    expect(overviewAlertRoute("overview.partial")).toBe("#/overview");
    expect(overviewAlertRoute("instance.failed")).toBe("#/instances");
});

it("presents worker handshake metadata only when the server supplied it", () => {
    const worker = {
        capabilities: { cancel: true, streaming: true, tools: false },
        platform: {
            arch: "arm64",
            distribution: { id: "ubuntu", name: "Ubuntu", version: "24.04" },
            os: "linux",
            packageManager: "apt",
            shell: { executable: "/bin/zsh", kind: "zsh", version: "5.9" },
        },
        protocolVersion: "3",
        version: "1.2.3",
    };
    expect(presentWorker(worker)?.platform).toBe("linux / arm64");

    const { rerender } = render(<WorkerDiagnostics worker={worker} />);
    expect(screen.getByText("1.2.3")).toBeInTheDocument();
    rerender(<WorkerDiagnostics worker={undefined} />);
    expect(screen.queryByText("1.2.3")).not.toBeInTheDocument();
    expect(screen.getByText(/Worker handshake details are unavailable/u)).toBeInTheDocument();
    expect(screen.queryByText(/not connected/u)).not.toBeInTheDocument();
});

it("renders controller system resource bars and unavailable fallbacks", () => {
    const { rerender } = render(<SystemResources system={undefined} uptimeSeconds={undefined} />);
    expect(screen.getAllByText("Unavailable").length).toBeGreaterThanOrEqual(2);

    rerender(
        <SystemResources
            system={{
                cpuCount: 8,
                cpuPercent: 12.5,
                diskAvailableBytes: 50 * 1024 ** 3,
                diskPercent: 80,
                diskTotalBytes: 250 * 1024 ** 3,
                load1m: 0.75,
                memoryAvailableBytes: 8 * 1024 ** 3,
                memoryPercent: 50,
                memoryTotalBytes: 16 * 1024 ** 3,
            }}
            uptimeSeconds={3660}
        />,
    );
    expect(screen.getByText("8 cores")).toBeInTheDocument();
    expect(screen.getByText("0.75")).toBeInTheDocument();
    expect(screen.getByText("1h 1m")).toBeInTheDocument();
});
