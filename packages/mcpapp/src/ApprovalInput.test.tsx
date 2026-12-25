import { expect, test } from "vitest";
import {
    actions,
    authorize,
    click,
    container,
    hold,
    host,
    render,
    response,
    serve,
    snapshot,
} from "../test/BetaMatrixRound5Harness.js";
import { AppView } from "./App.js";

test("authorized pending full input is fetched on demand and tail is readable before approve", async () => {
    const state = snapshot();
    state.presentation.primary!.inputAvailable = true;
    state.presentation.primary!.detail = "x".repeat(511) + "…";
    const originalInput = JSON.stringify({
        command: "x".repeat(16000) + "\nTAIL-MCPAPP-BEFORE-DECISION",
    });
    let reads = 0;
    serve((url, init) => {
        if (url.pathname.endsWith("/snapshot")) return response(state);
        if (url.pathname.endsWith("/approval-input")) {
            reads++;
            expect(new Headers(init?.headers).get("Authorization")).toBe(
                "Bearer round5-private-test-token",
            );
            expect(url.searchParams.get("ctxId")).toBe("ctx-a");
            expect(url.searchParams.get("approvalId")).toBe("approval-a");
            return response({ approvalId: "approval-a", originalInput });
        }
        return hold(init?.signal);
    });
    await render(<AppView view="interaction" />);
    await authorize();
    expect(reads).toBe(0);
    expect(container.textContent).not.toContain("TAIL-MCPAPP");
    await click("Show full input");
    const detail = container.querySelector<HTMLElement>('[aria-label="Original approval input"]')!;
    expect(detail.textContent).toBe(originalInput);
    expect(detail.style.whiteSpace).toBe("pre-wrap");
    expect(detail.style.overflowWrap).toBe("anywhere");
    expect(actions()).toHaveLength(0);
    expect(host.contexts.map((item) => JSON.stringify(item)).join("")).not.toContain("TAIL-MCPAPP");
    await click("Approve");
    expect(actions()).toHaveLength(1);
    expect(actions()[0]!.arguments.actionId).toBe("approve");
    await click("Hide full input");
    expect(container.textContent).not.toContain("TAIL-MCPAPP");
});

test("ApprovalInput shows error detail and inline Retry button on failure and renders confirmation message + Retry now in AppView", async () => {
    const state = snapshot();
    state.presentation.primary!.inputAvailable = true;
    state.presentation.primary!.actions = [
        {
            id: "approve",
            label: "Approve",
            confirmation: { message: "This runs a destructive shell command." },
        },
    ];
    let inputAttempts = 0;
    let watchAttempts = 0;
    let snapshotAttempts = 0;
    serve((url, init) => {
        if (url.pathname.endsWith("/snapshot")) {
            snapshotAttempts++;
            return response(state);
        }
        if (url.pathname.endsWith("/approval-input")) {
            inputAttempts++;
            if (inputAttempts === 1) return new Response("{}", { status: 503 });
            return response({ approvalId: "approval-a", originalInput: '{"command":"ls -la"}' });
        }
        if (url.pathname.endsWith("/watch")) {
            watchAttempts++;
            if (watchAttempts === 1) return new Response("{}", { status: 503 });
            return hold(init?.signal);
        }
        return hold(init?.signal);
    });
    await render(<AppView view="interaction" />);
    await authorize();

    // Live watch failed once and is in backoff -> "Retry now" button triggers immediate reconnect.
    expect(container.textContent).toContain("Retry now");
    await click("Retry now");
    expect(snapshotAttempts).toBeGreaterThanOrEqual(2);

    // ApprovalInput fails on first attempt, renders categorized error + inline Retry button.
    await click("Show full input");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Approval input is temporarily unavailable.",
    );
    await click("Retry");
    expect(
        container.querySelector<HTMLElement>('[aria-label="Original approval input"]')?.textContent,
    ).toBe('{"command":"ls -la"}');

    // Clicking an action with confirmation renders action.confirmation.message.
    await click("Approve");
    expect(container.textContent).toContain("This runs a destructive shell command.");
});
