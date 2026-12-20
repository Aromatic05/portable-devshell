import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { deferred, setupAudit } from "../support/BetaMatrixHarness.js";

it("round3: Audit approval remains actionable without a Context registry entry and serializes the pending decision", async () => {
    const { domains } = setupAudit();
    const pending = deferred<void>();
    const decide = vi.spyOn(domains.approval("alpha"), "decide").mockReturnValue(pending.promise);
    const approve = screen.getByRole("button", { name: "Approve" });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Approve" });
    expect(confirm).toHaveFocus();
    fireEvent.click(confirm);
    expect(approve).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approving…" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() =>
        expect(decide).toHaveBeenCalledExactlyOnceWith(
            "approval-alpha",
            "approve",
            undefined,
            expect.any(AbortSignal),
        ),
    );
    const signal = decide.mock.calls[0]![3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(dialog).toHaveAttribute("aria-busy", "true");
    await act(async () => pending.resolve());
    expect(signal.aborted).toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("round3: removing a pending approval while its confirmation is open removes the obsolete action", () => {
    const { domains } = setupAudit();
    const decide = vi.spyOn(domains.approval("alpha"), "decide");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    act(() => domains.setApprovals("alpha", []));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(decide).not.toHaveBeenCalled();
});
