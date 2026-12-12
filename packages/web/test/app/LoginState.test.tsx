import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { App } from "../../src/app/App.js";
import type { WebSession } from "../../src/app/session/Session.js";
import { WebTestDomains } from "../support/DomainHarness.js";

describe("App session unreachable vs login state", () => {
    it("shows an unreachable screen with Retry connection when bootstrap fails on network error, and recovers on retry", async () => {
        let online = false;
        const session: WebSession = {
            check: vi.fn(async () => {
                if (!online) throw new Error("Failed to fetch");
                return false;
            }),
            authMode: vi.fn(async () => "token" as const),
            establish: vi.fn(async () => false),
            logout: vi.fn(async () => {}),
            startOAuth: vi.fn(),
        };

        render(
            <App
                createDomains={() => new WebTestDomains() as never}
                session={session}
            />,
        );

        expect(
            await screen.findByRole("heading", { name: "Control server unreachable" }),
        ).toBeTruthy();
        expect(screen.queryByLabelText("Access token")).toBeNull();

        online = true;
        fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));

        await waitFor(() => {
            expect(screen.getByLabelText("Access token")).toBeTruthy();
        });
        expect(screen.getByText("[web]")).toBeInTheDocument();
        expect(screen.getByText("~/.devshell/control/config.toml")).toBeInTheDocument();
    });
});
