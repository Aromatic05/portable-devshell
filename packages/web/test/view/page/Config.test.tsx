import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
    applyConfigInstancePatch,
    asInstanceName,
    normalizeConfigInstanceDraft,
    parseConfigInstancePatch,
    type ConfigInstancePatch,
} from "@portable-devshell/shared";

import { Config } from "../../../src/view/page/Config.js";
import {
    buildInstancePatch,
    stripViewOnlyInstanceFields,
} from "../../../src/view/page/ConfigDraft.js";
import { WebStore } from "../../../src/state/Store.js";
import {
    WebTestDomains,
    withWebDomains,
} from "../../support/DomainHarness.js";

describe("Web Config", () => {
    it("requires a restart when the worker security mode changes", () => {
        renderConfig();
        fireEvent.change(screen.getByLabelText("Security mode"), { target: { value: "workspace" } });
        expect(screen.getByRole("button", { name: "Save Only" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save & Restart" })).toBeEnabled();
    });

    it("requires Save & Restart for restart-bound changes on a running worker", async () => {
        const { store } = renderConfig();
        const validateConfig = vi.spyOn(store, "validateConfig");
        const stop = vi.spyOn(store, "stop");
        const updateConfig = vi.spyOn(store, "updateConfig");
        const start = vi.spyOn(store, "start");

        fireEvent.change(
            screen.getByRole("spinbutton", { name: "Log retention days" }),
            { target: { value: "30" } },
        );

        expect(
            screen.getByRole("button", { name: "Save Only" }),
        ).toBeDisabled();
        const restart = screen.getByRole("button", { name: "Save & Restart" });
        expect(restart).toBeEnabled();
        fireEvent.click(restart);

        await waitFor(() => expect(validateConfig).toHaveBeenCalledTimes(1));
        expect(stop).toHaveBeenCalledWith("alpha");
        await waitFor(() =>
            expect(updateConfig).toHaveBeenCalledWith({
                instance: {
                    instanceName: "alpha",
                    patch: expect.objectContaining({
                        logs: { retentionDays: 30 },
                    }),
                },
            }),
        );
        expect(start).toHaveBeenCalledWith("alpha");
    });

    it("hot-saves workspace changes without restarting the worker", async () => {
        const { store } = renderConfig();
        const validateConfig = vi.spyOn(store, "validateConfig");
        const stop = vi.spyOn(store, "stop");
        const start = vi.spyOn(store, "start");
        const updateConfig = vi.spyOn(store, "updateConfig");

        fireEvent.click(
            screen.getByRole("checkbox", { name: "Workspace enabled" }),
        );

        const save = screen.getByRole("button", { name: "Save Only" });
        expect(save).toBeEnabled();
        expect(
            screen.getByRole("button", { name: "Save & Restart" }),
        ).toBeDisabled();
        fireEvent.click(save);

        await waitFor(() =>
            expect(updateConfig).toHaveBeenCalledWith({
                instance: {
                    instanceName: "alpha",
                    patch: expect.objectContaining({
                        workspace: { enabled: false },
                    }),
                },
            }),
        );
        expect(validateConfig).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
    });

    it("keeps raw JSON available as an advanced editor", () => {
        renderConfig();

        expect(
            (
                screen.getByRole("textbox", {
                    name: "Advanced instance JSON",
                }) as HTMLTextAreaElement
            ).value,
        ).toContain('"provider": "local"');
    });

    it("edits description, tags, and security.remote and hot-saves a schema-valid patch", async () => {
        const { store } = renderConfig({
            instanceOverrides: {
                security: {
                    effectiveMode: "disabled",
                    mode: "disabled",
                    remote: ["*"],
                },
            },
        });
        const updateConfig = vi.spyOn(store, "updateConfig");
        const validateConfig = vi.spyOn(store, "validateConfig");

        fireEvent.change(screen.getByLabelText("Description"), {
            target: { value: "Primary Linux build host" },
        });
        const tagsInput = screen.getByLabelText("Tags");
        fireEvent.change(tagsInput, {
            target: { value: "gpu, linux, gpu, arm64" },
        });
        fireEvent.blur(tagsInput);
        expect(tagsInput).toHaveValue("gpu, linux, arm64");

        fireEvent.change(screen.getByLabelText("Remote instance access"), {
            target: { value: "allowlist" },
        });
        const remoteInput = screen.getByLabelText("Allowed remote instances");
        fireEvent.change(remoteInput, {
            target: { value: "beta-one, gamma-two, beta-one" },
        });
        fireEvent.blur(remoteInput);
        expect(remoteInput).toHaveValue("beta-one, gamma-two");

        const save = screen.getByRole("button", { name: "Save Only" });
        expect(save).toBeEnabled();
        fireEvent.click(save);

        await waitFor(() => expect(updateConfig).toHaveBeenCalledTimes(1));
        expect(validateConfig).toHaveBeenCalledTimes(1);
        const validatedInstance = validateConfig.mock.calls[0]?.[0]
            .instances?.[0] as Record<string, unknown>;
        expect(
            (validatedInstance.security as Record<string, unknown>)
                .effectiveMode,
        ).toBeUndefined();

        const patch = updateConfig.mock.calls[0]?.[0].instance
            ?.patch as ConfigInstancePatch;
        expect(patch.description).toBe("Primary Linux build host");
        expect(patch.tags).toEqual(["gpu", "linux", "arm64"]);
        expect(patch.security).toEqual({
            mode: "disabled",
            remote: ["beta-one", "gamma-two"],
        });
        expect(
            (patch.security as Record<string, unknown>).effectiveMode,
        ).toBeUndefined();

        const parsedPatch = parseConfigInstancePatch(patch);
        const applied = normalizeConfigInstanceDraft(
            applyConfigInstancePatch(
                normalizeConfigInstanceDraft({
                    name: "alpha",
                    provider: "local",
                }),
                parsedPatch,
            ),
        );
        expect(applied.description).toBe("Primary Linux build host");
        expect(applied.tags).toEqual(["gpu", "linux", "arm64"]);
        expect(applied.security.remote).toEqual(["beta-one", "gamma-two"]);
    });

    it("clears previously-set description and tags with explicit null and disables security.remote as []", async () => {
        const { store } = renderConfig({
            instanceOverrides: {
                description: "Existing description",
                security: {
                    effectiveMode: "workspace",
                    mode: "workspace",
                    remote: ["beta-one"],
                },
                tags: ["gpu", "linux"],
            },
        });
        const updateConfig = vi.spyOn(store, "updateConfig");

        expect(screen.getByLabelText("Description")).toHaveValue(
            "Existing description",
        );
        expect(screen.getByLabelText("Tags")).toHaveValue("gpu, linux");
        expect(screen.getByLabelText("Remote instance access")).toHaveValue(
            "allowlist",
        );
        expect(screen.getByLabelText("Allowed remote instances")).toHaveValue(
            "beta-one",
        );
        expect(screen.getByText("Saved")).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText("Description"), {
            target: { value: "   " },
        });
        const tagsInput = screen.getByLabelText("Tags");
        fireEvent.change(tagsInput, { target: { value: "" } });
        fireEvent.blur(tagsInput);
        fireEvent.change(screen.getByLabelText("Remote instance access"), {
            target: { value: "none" },
        });

        fireEvent.click(screen.getByRole("button", { name: "Save Only" }));
        await waitFor(() => expect(updateConfig).toHaveBeenCalledTimes(1));

        const patch = updateConfig.mock.calls[0]?.[0].instance
            ?.patch as ConfigInstancePatch;
        expect(patch.description).toBeNull();
        expect(patch.tags).toBeNull();
        expect(patch.security).toEqual({ mode: "workspace", remote: [] });

        const current = normalizeConfigInstanceDraft({
            description: "Existing description",
            name: "alpha",
            provider: "local",
            security: { mode: "workspace", remote: ["beta-one"] },
            tags: ["gpu", "linux"],
        });
        const applied = normalizeConfigInstanceDraft(
            applyConfigInstancePatch(current, parseConfigInstancePatch(patch)),
        );
        expect(applied.description).toBeUndefined();
        expect(applied.tags).toBeUndefined();
        expect(applied.security.remote).toEqual([]);
    });

    it("strips view-only security.effectiveMode without mutating input", () => {
        const source = {
            name: "alpha-one",
            provider: "local",
            security: {
                effectiveMode: "workspace",
                mode: "workspace",
                remote: ["*"],
            },
        };
        const stripped = stripViewOnlyInstanceFields(source);
        expect(stripped.security).toEqual({ mode: "workspace", remote: ["*"] });
        expect(source.security.effectiveMode).toBe("workspace");

        const patch = buildInstancePatch(source, source);
        expect(patch).not.toHaveProperty("name");
        expect(patch.security).toEqual({ mode: "workspace", remote: ["*"] });
    });
});

function renderConfig({
    disabled = false,
    instance = "alpha",
    instanceOverrides,
}: {
    disabled?: boolean;
    instance?: string;
    instanceOverrides?: Record<string, unknown>;
} = {}) {
    const domains = new WebTestDomains();
    domains.setConfig(configView(instanceOverrides));
    domains.setInstances([
        {
            mcpEnabled: true,
            name: "alpha",
            snapshot: {
                connectionState: "connected",
                daemonState: "running",
                lastSeq: 1,
                name: asInstanceName("alpha"),
                ready: true,
                status: "ready",
            },
        },
    ]);
    const store = new WebStore(domains.domains);
    return {
        domains,
        store,
        ...render(
            withWebDomains(
                domains,
                <Config disabled={disabled} instance={instance} store={store} />,
            ),
        ),
    };
}

function configView(instanceOverrides?: Record<string, unknown>) {
    return {
        control: {
            artifactDirectTransfer: true,
            logLevel: "info",
        },
        instances: [
            {
                approvalPolicy: { mode: "disabled" },
                enabled: true,
                extensions: { model: ["instance"] },
                logs: { retentionDays: 7 },
                mcp: {
                    auth: "none",
                    enabled: true,
                    path: "/alpha/mcp",
                },
                name: "alpha",
                provider: "local",
                security: {
                    effectiveMode: "disabled",
                    mode: "disabled",
                },
                workspace: { enabled: true },
                ...instanceOverrides,
            },
        ],
        mcp: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3100,
        },
        restartControlRequired: false,
        web: {
            auth: "none",
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3101,
            publicBaseUrl: "",
        },
    };
}

it("requires a remote stop before saving restart-bound changes on a self-managed worker", async () => {
    const domains = new WebTestDomains();
    domains.setConfig(configView({ provider: "reverse" }));
    const entry = {
        enabled: true,
        mcpEnabled: true,
        name: "alpha",
        snapshot: {
            connectionState: "connected",
            daemonState: "running",
            lastSeq: 1,
            name: asInstanceName("alpha"),
            provider: "reverse",
            ready: true,
            reverse: {
                availability: "online",
                enrollmentState: "enrolled",
                managementMode: "selfManaged",
                transport: "sse",
            },
            status: "ready",
        },
    };
    domains.setInstances([entry]);
    const store = new WebStore(domains.domains);
    render(withWebDomains(domains, <Config instance="alpha" store={store} />));
    await store.load();

    const retentionInput = await screen.findByLabelText(/Retention days/iu);
    fireEvent.change(retentionInput, { target: { value: "14" } });

    const saveOnly = screen.getByRole("button", { name: "Save Only" }) as HTMLButtonElement;
    const saveRestart = screen.getByRole("button", { name: "Save & Restart" }) as HTMLButtonElement;
    expect(saveOnly).toBeDisabled();
    expect(saveRestart).toBeDisabled();
    expect(screen.getByText(/Stop alpha on the remote machine before saving/iu)).toBeInTheDocument();

    fireEvent.change(retentionInput, { target: { value: "7" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Workspace enabled" }));
    expect(saveOnly).toBeEnabled();
    expect(screen.queryByText(/Stop alpha on the remote machine/iu)).toBeNull();

    fireEvent.change(retentionInput, { target: { value: "14" } });
    act(() => domains.setInstances([{ ...entry, snapshot: {
        ...entry.snapshot, daemonState: "unknown", ready: false, connectionState: "disconnected",
        reverse: { ...entry.snapshot.reverse, availability: "offline" },
    } }]));
    expect(screen.getByText("Worker: unknown")).toBeInTheDocument();
    expect(saveOnly).toBeEnabled();
    const update = vi.spyOn(store, "updateConfig");
    fireEvent.click(saveOnly);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Configuration saved.")).toBeInTheDocument();
});
