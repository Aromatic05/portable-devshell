import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Audit } from "../../src/view/page/activity/audit/Page.js";
import { Goals } from "../../src/view/page/Goals.js";
import { WebStore } from "../../src/state/Store.js";
import { withWebDomains } from "../support/DomainHarness.js";
import { deferred, setupAudit } from "../support/BetaMatrixHarness.js";
import {
    round4Calls,
    round4Domains,
    round4Goal,
    startRound4Peer,
} from "../support/Round4Harness.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

it("round4: SQLite-backed audit survives peer restart and paginates the same durable call identities", async () => {
    const directory = await mkdtemp(join(tmpdir(), "round4-web-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "activity.sqlite");
    const first = await startRound4Peer(database);
    await first.put("alpha", "calls", round4Calls(45));
    await first.close();
    const peer = await startRound4Peer(database);
    cleanup.push(() => peer.close());
    const domains = round4Domains(peer);
    cleanup.push(() => domains.close());
    await domains.toolCalls.load("alpha");
    const store = new WebStore(domains.harness.domains);
    render(
        withWebDomains(
            domains.harness,
            <Audit
                store={store}
                navigate={() => undefined}
                route={{ page: "audit", view: "timeline", scope: { kind: "all" } }}
            />,
        ),
    );
    expect(screen.getByText("Showing 1-20 of 45 loaded matching tool calls.")).toBeInTheDocument();
    expect(screen.getByText("operation_044")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Showing 21-40 of 45 loaded matching tool calls.")).toBeInTheDocument();
    expect(screen.getByText("operation_024")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Showing 41-45 of 45 loaded matching tool calls.")).toBeInTheDocument();
    expect(screen.getByText("operation_000")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
    expect((await peer.read("alpha", "calls")) as unknown[]).toHaveLength(45);
});

it("round4: real stream reloads authoritative audit output without losing the pending operation status", async () => {
    const directory = await mkdtemp(join(tmpdir(), "round4-stream-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const peer = await startRound4Peer(join(directory, "activity.sqlite"));
    cleanup.push(() => peer.close());
    const domains = round4Domains(peer);
    cleanup.push(() => domains.close());
    const calls = round4Calls(1);
    calls[0] = { ...calls[0]!, status: "running", output: undefined };
    await peer.put("alpha", "calls", calls);
    await domains.toolCalls.load("alpha");
    await waitFor(async () => expect((await peer.subscribers())["alpha:tool"]).toBe(1));
    const store = new WebStore(domains.harness.domains);
    render(
        withWebDomains(
            domains.harness,
            <Audit
                store={store}
                navigate={() => undefined}
                route={{ page: "audit", view: "call", instance: "alpha", callId: "call-000" }}
            />,
        ),
    );
    expect(
        within(screen.getByText("operation_000").closest("summary")!).getByText("running"),
    ).toBeInTheDocument();
    await act(async () => {
        await peer.put(
            "alpha",
            "calls",
            [{ ...calls[0], status: "completed", output: { stdout: "durable-final-output" } }],
            {
                instanceName: "alpha",
                seq: 1,
                type: "toolCall.completed",
                at: "2026-10-20T00:01:00Z",
            },
        );
    });
    expect(await screen.findByText(/durable-final-output/u)).toBeInTheDocument();
    expect(
        within(screen.getByText("operation_000").closest("summary")!).getByText("completed"),
    ).toBeInTheDocument();
    expect(
        within(screen.getByText("operation_000").closest("summary")!).queryByText("running"),
    ).not.toBeInTheDocument();
});

it("round4: Goal stream refreshes authoritative revisions over framed transport", async () => {
    const directory = await mkdtemp(join(tmpdir(), "round4-goal-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const peer = await startRound4Peer(join(directory, "activity.sqlite"));
    cleanup.push(() => peer.close());
    const domains = round4Domains(peer);
    cleanup.push(() => domains.close());
    await peer.put("alpha", "goals", { goals: [round4Goal(7)], lastSeq: 0 });
    render(withWebDomains(domains.harness, <Goals />));
    expect(await screen.findByText("Verify round4 persistence")).toBeInTheDocument();
    await waitFor(async () => expect((await peer.subscribers())["alpha:task"]).toBe(1));
    await act(async () => {
        await peer.put(
            "alpha",
            "goals",
            { goals: [round4Goal(8, "completed")], lastSeq: 1 },
            { instanceName: "alpha", seq: 1, type: "goal.updated", at: "2026-10-20T00:01:00Z" },
        );
    });
    await waitFor(() =>
        expect(screen.getByText("Verify round4 persistence").closest("article")).toHaveAttribute(
            "data-goal-status",
            "completed",
        ),
    );
});

it("round4: approval rejection restores actions and a retry dispatches exactly once", async () => {
    const { domains } = setupAudit();
    const first = deferred<void>();
    const decide = vi
        .spyOn(domains.approval("alpha"), "decide")
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(decide).toHaveBeenCalledOnce());
    await act(async () => first.reject(new Error("Policy reviewer unavailable: retry later")));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Approve" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(decide).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
});

it("round4: Audit refresh coalesces reentrant callers and reenables its control after success", async () => {
    const { domains, store } = setupAudit();
    const pending = deferred<void>();
    const refresh = vi.spyOn(domains.instances, "refresh").mockReturnValue(pending.promise);
    fireEvent.click(screen.getByRole("button", { name: "Refresh all" }));
    const concurrent = store.refreshAudit();
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    await act(async () => {
        pending.resolve();
        await concurrent;
    });
    expect(screen.getByRole("button", { name: "Refresh all" })).toBeEnabled();
    expect(refresh).toHaveBeenCalledOnce();
});

it("round4: detached approval completion cannot disable or clear a replacement instance review", async () => {
    const { domains, store, unmount } = setupAudit();
    unmount();
    domains.setInstances([{ name: "alpha" }, { name: "beta" }]);
    const alpha = domains.approval("alpha").state.approvals[0];
    domains.setApprovals("beta", [
        { ...alpha, instance: "beta", approvalId: "approval-beta", callId: "beta-call" },
    ]);
    domains.setToolCalls("beta", [{ ...round4Calls(1)[0], instance: "beta", callId: "beta-call" }]);
    const pending = deferred<void>();
    const decide = vi.spyOn(domains.approval("alpha"), "decide").mockReturnValue(pending.promise);
    const betaDecision = vi.spyOn(domains.approval("beta"), "decide");
    const view = (instance: string) =>
        withWebDomains(
            domains,
            <Audit
                store={store}
                navigate={() => undefined}
                route={{ page: "audit", view: "timeline", scope: { kind: "instance", instance } }}
            />,
        );
    const mounted = render(view("alpha"));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(decide).toHaveBeenCalledOnce());
    mounted.rerender(view("beta"));
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("on beta");
    await act(async () => pending.resolve());
    expect(screen.getByRole("dialog")).toHaveTextContent("on beta");
    expect(betaDecision).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Approve" }));
    await waitFor(() =>
        expect(betaDecision).toHaveBeenCalledExactlyOnceWith(
            "approval-beta",
            "approve",
            undefined,
            expect.any(AbortSignal),
        ),
    );
    expect(decide).toHaveBeenCalledExactlyOnceWith(
        "approval-alpha",
        "approve",
        undefined,
        expect.any(AbortSignal),
    );
    expect((decide.mock.calls[0]![3] as AbortSignal).aborted).toBe(false);
    expect((betaDecision.mock.calls[0]![3] as AbortSignal).aborted).toBe(false);
    expect(betaDecision.mock.calls[0]![3]).not.toBe(decide.mock.calls[0]![3]);
});
