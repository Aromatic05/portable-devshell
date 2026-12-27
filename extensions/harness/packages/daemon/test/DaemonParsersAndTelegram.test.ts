import { describe, it } from "node:test";

import type { HarnessCommand, JsonValue } from "@portable-devshell/harness-contracts";

import {
    EventStore,
    TelegramChannelAdapter,
    computeNextCronFireAt,
    markdownToTelegramHtml,
    parseGitDiffPatches,
    parsePerFilePatches,
    splitTelegramMessage,
    validateGitCloneUrl,
    validateGitRefName,
    validateVcsRelativePath,
} from "../src/index.js";

import { deq, eq, jsonRes, ok, throws, waitFor } from "./DaemonTestSupport.js";

describe("Daemon Cron (croner), Git Diff (diff), and Telegram (grammy) Regression Suite", () => {
    it("1. ScheduleMath (croner): DOM/DOW OR, */5 1-based DOM, 5/15 step, leap-day, named days, nicknames, IANA tz, @every, & invalid rejection", () => {
        // Vixie OR semantics when both DOM (15) and DOW (1 = Monday) are restricted:
        // July 2026: July 6 is Monday, July 13 is Monday, July 15 is Wednesday.
        const jul1 = Date.parse("2026-07-01T00:00:00.000Z");
        const first = computeNextCronFireAt("0 0 15 * 1", jul1, "UTC")!;
        eq(new Date(first).toISOString(), "2026-07-06T00:00:00.000Z");
        const second = computeNextCronFireAt("0 0 15 * 1", first, "UTC")!;
        eq(new Date(second).toISOString(), "2026-07-13T00:00:00.000Z");
        const third = computeNextCronFireAt("0 0 15 * 1", second, "UTC")!;
        eq(new Date(third).toISOString(), "2026-07-15T00:00:00.000Z");

        // */5 DOM uses 1-based alignment (1, 6, 11, 16, ...)
        const may31 = Date.parse("2026-05-31T00:00:00.000Z");
        const d1 = computeNextCronFireAt("0 0 */5 * *", may31, "UTC")!;
        const d2 = computeNextCronFireAt("0 0 */5 * *", d1, "UTC")!;
        const d3 = computeNextCronFireAt("0 0 */5 * *", d2, "UTC")!;
        deq(
            [d1, d2, d3].map((ms) => new Date(ms).toISOString()),
            ["2026-06-01T00:00:00.000Z", "2026-06-06T00:00:00.000Z", "2026-06-11T00:00:00.000Z"],
        );

        // 5/15 step parsing (:05, :20, :35, :50)
        const t0 = Date.parse("2026-06-15T10:00:00.000Z");
        const s1 = computeNextCronFireAt("5/15 * * * *", t0, "UTC")!;
        const s2 = computeNextCronFireAt("5/15 * * * *", s1, "UTC")!;
        deq(
            [new Date(s1).toISOString(), new Date(s2).toISOString()],
            ["2026-06-15T10:05:00.000Z", "2026-06-15T10:20:00.000Z"],
        );

        // Leap-day beyond 366 days (2026 -> 2028-02-29)
        const leap = computeNextCronFireAt(
            "0 0 29 2 *",
            Date.parse("2026-06-15T00:00:00.000Z"),
            "UTC",
        )!;
        eq(new Date(leap).toISOString(), "2028-02-29T00:00:00.000Z");

        // Named weekdays, nicknames, IANA timezone, and @every shorthands (including d)
        const monFri = computeNextCronFireAt(
            "0 9 * * MON-FRI",
            Date.parse("2026-06-13T10:00:00.000Z"), // Saturday
            "UTC",
        )!;
        eq(new Date(monFri).toISOString(), "2026-06-15T09:00:00.000Z");
        eq(
            new Date(computeNextCronFireAt("@daily", t0, "UTC")!).toISOString(),
            "2026-06-16T00:00:00.000Z",
        );
        eq(
            new Date(computeNextCronFireAt("@hourly", t0, "UTC")!).toISOString(),
            "2026-06-15T11:00:00.000Z",
        );
        eq(
            new Date(computeNextCronFireAt("@weekly", t0, "UTC")!).toISOString(),
            "2026-06-21T00:00:00.000Z",
        );
        // 09:00 in America/New_York during EDT (UTC-4) -> 13:00Z
        eq(
            new Date(
                computeNextCronFireAt(
                    "0 9 * * *",
                    Date.parse("2026-06-15T12:00:00.000Z"),
                    "America/New_York",
                )!,
            ).toISOString(),
            "2026-06-15T13:00:00.000Z",
        );
        eq(computeNextCronFireAt("@every 30s", t0), t0 + 30_000);
        eq(computeNextCronFireAt("@every 2d", t0), t0 + 2 * 86_400_000);

        // Strict invalid expression rejection
        for (const bad of [
            "",
            "not a cron",
            "* * *",
            "60 * * * *",
            "0 25 * * *",
            "0 0 32 * *",
            "*/0 * * * *",
            "5/0 * * * *",
            "/10 * * * *",
            "5-2 * * * *",
            "0 0 31 2 *",
            "@every 0s",
            "@every 5w",
            "2026-06-15T12:00:00Z",
        ]) {
            eq(computeNextCronFireAt(bad, t0, "UTC"), undefined, `expected reject: ${bad}`);
        }
    });

    it("2. GitParsers (diff parsePatch): preserves literal `diff --git` inside hunk, paths containing ` b/`, deleted/renamed/binary, & security validators", () => {
        const rawDiff = [
            "diff --git a/docs/notes.md b/docs/notes.md",
            "index 1111111..2222222 100644",
            "--- a/docs/notes.md",
            "+++ b/docs/notes.md",
            "@@ -1,2 +1,4 @@",
            " Intro",
            "+diff --git a/fake b/fake",
            "+--- a/fake",
            " Outro",
            "diff --git a/dir b/file.ts b/dir b/file.ts",
            "index 3333333..4444444 100644",
            "--- a/dir b/file.ts",
            "+++ b/dir b/file.ts",
            "@@ -1 +1 @@",
            "-const x = 1;",
            "+const x = 2;",
            "diff --git a/old.txt b/old.txt",
            "deleted file mode 100644",
            "--- a/old.txt",
            "+++ /dev/null",
            "@@ -1 +0,0 @@",
            "-removed",
            "diff --git a/before.txt b/after.txt",
            "similarity index 100%",
            "rename from before.txt",
            "rename to after.txt",
            "",
        ].join("\n");

        const perFile = parsePerFilePatches(rawDiff);
        deq([...perFile.keys()], ["docs/notes.md", "dir b/file.ts", "old.txt", "after.txt"]);
        ok(!perFile.has("fake"));
        ok(perFile.get("docs/notes.md")?.includes("+diff --git a/fake b/fake"));

        const records = parseGitDiffPatches(rawDiff);
        const byPath = new Map(records.map((r) => [r.path, r]));
        deq(
            [byPath.get("docs/notes.md")?.additions, byPath.get("docs/notes.md")?.deletions],
            [2, 0],
        );
        deq(
            [byPath.get("dir b/file.ts")?.additions, byPath.get("dir b/file.ts")?.deletions],
            [1, 1],
        );
        eq(byPath.get("old.txt")?.status, "deleted");
        eq(byPath.get("after.txt")?.status, "renamed");

        // Bespoke security validators remain intact
        eq(validateGitRefName("branch", "feat/ok-1"), "feat/ok-1");
        throws(() => validateGitRefName("branch", "--orphan"));
        eq(validateVcsRelativePath("src/app.ts"), "src/app.ts");
        throws(() => validateVcsRelativePath("../etc/passwd"));
        eq(
            validateGitCloneUrl("https://github.com/org/repo.git"),
            "https://github.com/org/repo.git",
        );
        throws(() => validateGitCloneUrl("ext::sh -c id"));
        throws(() => validateGitCloneUrl("file:///etc/passwd"));
    });

    it("3. TelegramChannelAdapter (grammy): 4000-char splitting, safe HTML formatting & plain fallback, 429 retry_after, & long-polling lifecycle", async (t) => {
        // Safe HTML formatting preserves snake_case and raw math operators while formatting Markdown
        const html = markdownToTelegramHtml(
            "**Alert**: check `x < y` in foo_bar_baz (2 * 3) & [docs](https://example.com)",
        );
        ok(html.includes("<b>Alert</b>"));
        ok(html.includes("<code>x &lt; y</code>"));
        ok(html.includes("foo_bar_baz"));
        ok(html.includes("2 * 3"));
        ok(html.includes("&amp;"));
        ok(html.includes('<a href="https://example.com">docs</a>'));

        // Splitting at 4000-char boundaries without truncating
        const longText = `${"alpha ".repeat(700)}\n\n${"beta ".repeat(700)}`;
        const chunks = splitTelegramMessage(longText, 4_000);
        ok(chunks.length >= 2);
        for (const chunk of chunks) ok(chunk.length <= 4_000);
        ok(chunks.join("\n\n").includes("alpha") && chunks.join("\n\n").includes("beta"));

        const store = new EventStore({ dbPath: ":memory:", env: {} });
        t.after(() => store.close());

        // Test outbound 429 retry_after, 400 HTML->plain fallback, and multi-chunk delivery
        const sentPayloads: Array<Record<string, unknown>> = [];
        let attempts429 = 0;
        let forceHtml400Once = false;
        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url =
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const body =
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : {};
            if (url.endsWith("/sendMessage")) {
                sentPayloads.push(body);
                if (attempts429 === 0 && body.text === "retry-me") {
                    attempts429 += 1;
                    return jsonRes(
                        {
                            ok: false,
                            error_code: 429,
                            description: "Too Many Requests: retry after 0",
                            parameters: { retry_after: 0 },
                        },
                        429,
                    );
                }
                if (forceHtml400Once && body.parse_mode === "HTML") {
                    forceHtml400Once = false;
                    return jsonRes(
                        {
                            ok: false,
                            error_code: 400,
                            description: "Bad Request: can't parse entities",
                        },
                        400,
                    );
                }
                return jsonRes({ ok: true, result: { message_id: sentPayloads.length } });
            }
            if (url.endsWith("/getMe")) {
                return jsonRes({
                    ok: true,
                    result: { id: 1, is_bot: true, username: "grammy_bot" },
                });
            }
            return jsonRes({ ok: true, result: true });
        }) as typeof fetch;

        const tg = new TelegramChannelAdapter({
            id: "tg-grammy",
            name: "Grammy TG",
            botTokenRef: "TG_TOK",
            apiBaseUrl: "https://tg-mock.local",
            allowedChatIds: ["555"],
            env: { TG_TOK: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
            fetchImpl: mockFetch,
            disablePolling: true,
        });
        await tg.start({ store, dispatchCommand: async () => ({ ok: true }) });

        // 1) 429 retry_after succeeds on retry
        const retryRes = await tg.sendMessage("555", "retry-me");
        eq(retryRes.ok, true);
        eq(attempts429, 1);

        // 2) HTML parse error (400) transparently falls back to plain text
        forceHtml400Once = true;
        sentPayloads.length = 0;
        const fallbackRes = await tg.sendMessage("555", "**hello** _world_ foo_bar", "markdown");
        eq(fallbackRes.ok, true);
        deq(
            sentPayloads.map((p) => p.parse_mode),
            ["HTML", undefined],
        );
        eq(sentPayloads[1]?.text, "**hello** _world_ foo_bar");

        // 3) Long message (>4000 chars) splits across multiple messages instead of truncating
        sentPayloads.length = 0;
        const longRes = await tg.sendMessage("555", longText);
        eq(longRes.ok, true);
        ok(sentPayloads.length >= 2);
        for (const p of sentPayloads) ok(String(p.text ?? "").length <= 4_000);
        await tg.stop();

        // 4) Grammy long-polling loop delivers updates and stops cleanly
        const dispatched: HarnessCommand[] = [];
        let getUpdatesCount = 0;
        const pollFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url =
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/getMe")) {
                return jsonRes({ ok: true, result: { id: 2, is_bot: true, username: "poll_bot" } });
            }
            if (url.endsWith("/deleteWebhook")) {
                return jsonRes({ ok: true, result: true });
            }
            if (url.endsWith("/getUpdates")) {
                getUpdatesCount += 1;
                if (getUpdatesCount === 1) {
                    return jsonRes({
                        ok: true,
                        result: [
                            {
                                update_id: 10,
                                message: {
                                    message_id: 100,
                                    date: 1700000000,
                                    chat: { id: 777, type: "private" },
                                    from: { id: 42, is_bot: false, first_name: "Alice" },
                                    text: "hello from polling",
                                },
                            },
                        ],
                    });
                }
                // Wait until aborted by stop()
                return await new Promise<Response>((resolve) => {
                    const sig = init?.signal;
                    const done = () => resolve(jsonRes({ ok: true, result: [] }));
                    if (sig?.aborted) done();
                    else sig?.addEventListener("abort", done, { once: true });
                });
            }
            return jsonRes({ ok: true, result: { message_id: 1 } });
        }) as typeof fetch;

        const pollingTg = new TelegramChannelAdapter({
            id: "tg-poll",
            name: "Polling TG",
            botTokenRef: "TG_TOK",
            apiBaseUrl: "https://tg-poll.local",
            allowedChatIds: ["777"],
            defaultProjectId: "p-poll",
            env: { TG_TOK: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
            fetchImpl: pollFetch,
            disablePolling: false,
            pollTimeoutSeconds: 1,
        });
        await pollingTg.start({
            store: {
                ...store,
                getThread: () => undefined,
                listProjects: () => [{ id: "p-poll" }],
                listItems: () => [],
            } as unknown as EventStore,
            dispatchCommand: async (cmd): Promise<JsonValue> => {
                dispatched.push(cmd);
                if (cmd.type === "thread.create") return { threadId: "poll-t1" };
                return { ok: true };
            },
        });
        await waitFor(() => dispatched.some((c) => c.type === "thread.send"));
        eq(
            (
                dispatched.find((c) => c.type === "thread.send") as Extract<
                    HarnessCommand,
                    { type: "thread.send" }
                >
            ).message,
            "hello from polling",
        );
        await pollingTg.stop();
        eq(pollingTg.getStatus().connected, false);
    });
});
