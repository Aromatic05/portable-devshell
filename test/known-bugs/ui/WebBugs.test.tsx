import React from "../../../packages/web/node_modules/react/index.js";
import {
    fireEvent,
    screen,
    waitFor,
    within,
} from "../../../packages/web/node_modules/@testing-library/react/dist/index.js";
import { expect, it, vi } from "../../../packages/web/node_modules/vitest/dist/index.js";
import { setupAudit } from "../../../packages/web/test/support/BetaMatrixHarness.js";

it("round3: rejected Audit approval preserves review context and permits an explicit retry", async () => {
    const { domains } = setupAudit();
    const decide = vi
        .spyOn(domains.approval("alpha"), "decide")
        .mockRejectedValueOnce(new Error("Approval conflict"))
        .mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Approval conflict");
    expect(dialog).toHaveTextContent("Review deploy");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(decide.mock.calls).toEqual([
        ["approval-alpha", "deny"],
        ["approval-alpha", "deny"],
    ]);
});
