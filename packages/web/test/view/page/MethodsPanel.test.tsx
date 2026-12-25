import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@portable-devshell/shared";

import { MethodsPanel } from "../../../src/view/page/explorer/shell/MethodsPanel.js";
import { clickConfirmed } from "./ExplorerTestSupport.js";

describe("MethodsPanel", () => {
    it("renders raw JSON input for schema-less ControlObject methods and passes parsed JSON or undefined", async () => {
        const onInvoke = vi.fn(async (_method: string, input?: JsonValue) => ({
            echo: input ?? null,
        }));
        render(
            <MethodsPanel
                allowWorkspace={false}
                methods={[
                    { allowed: true, mutating: true, name: "disable", visibility: "owner" },
                    { allowed: true, mutating: false, name: "ping", visibility: "owner" },
                ]}
                mode="methods"
                onInvoke={onInvoke}
                path="/extensions"
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: /disable/i }));
        fireEvent.change(screen.getByLabelText("disable JSON input"), {
            target: { value: '{"extensionId":"web","cascade":true}' },
        });
        fireEvent.click(screen.getByRole("button", { name: "Run disable" }));
        expect(onInvoke).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Confirm Run disable" }));
        await waitFor(() =>
            expect(onInvoke).toHaveBeenCalledWith(
                "disable",
                { cascade: true, extensionId: "web" },
                undefined,
            ),
        );

        fireEvent.click(screen.getByRole("button", { name: /ping/i }));
        expect(screen.getByLabelText("ping JSON input")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Run ping" }));
        await waitFor(() => expect(onInvoke).toHaveBeenCalledWith("ping", undefined, undefined));
    });

    it("preserves Raw JSON edits when switching back to Form view", async () => {
        const onInvoke = vi.fn(async () => ({ ok: true }));
        render(
            <MethodsPanel
                allowWorkspace={false}
                methods={[
                    {
                        allowed: true,
                        inputSchema: {
                            properties: { enabled: { type: "boolean" }, name: { type: "string" } },
                            type: "object",
                        },
                        mutating: true,
                        name: "updateItem",
                        visibility: "owner",
                    },
                ]}
                mode="methods"
                onInvoke={onInvoke}
                path="/instances/demo"
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: /updateItem/i }));
        fireEvent.click(screen.getByRole("button", { name: "Raw JSON" }));
        fireEvent.change(screen.getByLabelText("updateItem JSON input"), {
            target: { value: '{"name":"alpha","enabled":true}' },
        });
        fireEvent.click(screen.getByRole("button", { name: "Form view" }));
        expect(screen.getByDisplayValue("alpha")).toBeInTheDocument();
        clickConfirmed("Run updateItem");
        await waitFor(() =>
            expect(onInvoke).toHaveBeenCalledWith(
                "updateItem",
                { enabled: true, name: "alpha" },
                undefined,
            ),
        );
    });

    it("warns instead of discarding invalid Raw JSON on Form switch, pre-seeds schema skeleton, and keeps dirty config edits across snapshot updates", async () => {
        const method = {
            allowed: true,
            inputSchema: {
                properties: {
                    count: { type: "number" },
                    mode: { enum: ["fast", "safe"], type: "string" },
                },
                required: ["count"],
                type: "object",
            },
            mutating: true,
            name: "update",
            visibility: "owner",
        };
        const base = {
            allowWorkspace: false,
            methods: [method],
            mode: "config" as const,
            onInvoke: vi.fn(async () => ({ ok: true })),
            path: "/instances/demo",
        };
        const { rerender } = render(
            <MethodsPanel {...base} stateSnapshot={{ count: 5, mode: "fast" }} />,
        );

        fireEvent.change(screen.getByDisplayValue("5"), { target: { value: "" } });
        rerender(<MethodsPanel {...base} stateSnapshot={{ count: 99, mode: "safe" }} />);
        expect(screen.queryByDisplayValue("99")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Raw JSON" }));
        const textarea = screen.getByLabelText("update JSON input") as HTMLTextAreaElement;
        fireEvent.change(textarea, { target: { value: "{bad json" } });
        fireEvent.click(screen.getByRole("button", { name: "Form view" }));
        expect(screen.getByRole("alert")).toHaveTextContent(/Fix invalid JSON/i);
        expect(textarea.value).toBe("{bad json");
    });

    it("renders string[] properties as flat form fields instead of falling back to raw JSON", async () => {
        const onInvoke = vi.fn(async () => ({ ok: true }));
        render(
            <MethodsPanel
                allowWorkspace={false}
                methods={[
                    {
                        allowed: true,
                        inputSchema: {
                            properties: {
                                name: { type: "string" },
                                tags: { items: { type: "string" }, type: "array" },
                            },
                            type: "object",
                        },
                        mutating: false,
                        name: "tagItems",
                        visibility: "owner",
                    },
                ]}
                mode="methods"
                onInvoke={onInvoke}
                path="/instances/demo"
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: /tagItems/i }));
        expect(screen.getByRole("button", { name: "Raw JSON" })).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "release" } });
        fireEvent.change(screen.getByLabelText("Tags"), {
            target: { value: "alpha, beta\ngamma" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Run tagItems" }));
        await waitFor(() =>
            expect(onInvoke).toHaveBeenCalledWith(
                "tagItems",
                { name: "release", tags: ["alpha", "beta", "gamma"] },
                undefined,
            ),
        );
    });
});
