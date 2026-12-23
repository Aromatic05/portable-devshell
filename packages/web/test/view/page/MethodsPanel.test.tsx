import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@portable-devshell/shared";

import { MethodsPanel } from "../../../src/view/page/explorer/shell/MethodsPanel.js";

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

        // Open schema-less method with arguments
        fireEvent.click(screen.getByRole("button", { name: /disable/i }));
        const disableInput = screen.getByLabelText("disable JSON input");
        fireEvent.change(disableInput, {
            target: { value: '{"extensionId":"web","cascade":true}' },
        });
        fireEvent.click(screen.getByRole("button", { name: "Run disable" }));

        await waitFor(() => {
            expect(onInvoke).toHaveBeenCalledWith(
                "disable",
                { cascade: true, extensionId: "web" },
                undefined,
            );
        });

        // Open schema-less zero-arg method and run with empty textarea
        fireEvent.click(screen.getByRole("button", { name: /ping/i }));
        expect(screen.getByLabelText("ping JSON input")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Run ping" }));

        await waitFor(() => {
            expect(onInvoke).toHaveBeenCalledWith("ping", undefined, undefined);
        });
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
                            properties: {
                                enabled: { type: "boolean" },
                                name: { type: "string" },
                            },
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

        const textarea = screen.getByLabelText("updateItem JSON input");
        fireEvent.change(textarea, {
            target: { value: '{"name":"alpha","enabled":true}' },
        });

        fireEvent.click(screen.getByRole("button", { name: "Form view" }));

        expect(screen.getByDisplayValue("alpha")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Run updateItem" }));

        await waitFor(() => {
            expect(onInvoke).toHaveBeenCalledWith(
                "updateItem",
                { enabled: true, name: "alpha" },
                undefined,
            );
        });
    });
});
