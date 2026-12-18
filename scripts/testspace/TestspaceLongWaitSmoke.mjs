import { randomUUID } from "node:crypto";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const TESTSPACE_LONG_WAIT_TASK_DURATION_MS = 190_000;
export const TESTSPACE_LONG_WAIT_TOOL_TIMEOUT_MS = 220_000;
export const TESTSPACE_LONG_WAIT_REQUEST_TIMEOUT_MS = 240_000;
const MINIMUM_EXPECTED_DETACH_MS = 170_000;
const FINAL_READ_TIMEOUT_MS = 45_000;

export async function runTestspaceLongWaitSmoke({ endpoint, workspace }) {
    const client = new Client(
        {
            name: "portable-devshell-testspace-long-wait-smoke",
            version: "0.0.0",
        },
        { versionNegotiation: { mode: "auto" } },
    );
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
        const environment = await client.callTool({
            arguments: { workspace },
            name: "environ_info",
        });
        assertToolSuccess(environment, "long wait environ_info");
        const ctxId = resultText(environment).match(/^ctxId=([^\s]+)$/mu)?.[1];
        if (typeof ctxId !== "string" || ctxId.length === 0) {
            throw new Error("long wait environ_info did not return a ctxId");
        }

        const marker = `testspace-long-wait-${randomUUID()}`;
        const command =
            process.platform === "win32"
                ? `Start-Sleep -Milliseconds ${TESTSPACE_LONG_WAIT_TASK_DURATION_MS}; Write-Output '${marker}'`
                : `sleep ${TESTSPACE_LONG_WAIT_TASK_DURATION_MS / 1000}; printf '%s\\n' '${marker}'`;
        const startedAt = Date.now();
        const launched = await client.callTool(
            {
                arguments: {
                    command,
                    ctxId,
                    waitMs: TESTSPACE_LONG_WAIT_TOOL_TIMEOUT_MS,
                },
                name: "bash_run",
            },
            {
                maxTotalTimeout: TESTSPACE_LONG_WAIT_REQUEST_TIMEOUT_MS,
                timeout: TESTSPACE_LONG_WAIT_REQUEST_TIMEOUT_MS,
            },
        );
        const detachedAfterMs = Date.now() - startedAt;
        assertToolSuccess(launched, "long wait bash_run");
        const launch = resultText(launched);
        const taskId = launch.match(/^task=([^\s]+)$/mu)?.[1];
        const encodedCursor = launch.match(/^cursor=(".*")$/mu)?.[1];
        const cursor = encodedCursor === undefined ? undefined : JSON.parse(encodedCursor);
        if (
            typeof taskId !== "string" ||
            typeof cursor !== "string" ||
            !/\bdetached=true\b/u.test(launch) ||
            /\bexitCode=/u.test(launch)
        ) {
            throw new Error(
                `long wait bash_run did not hand off a running task: ${JSON.stringify(launch)}`,
            );
        }
        if (
            detachedAfterMs < MINIMUM_EXPECTED_DETACH_MS ||
            detachedAfterMs >= TESTSPACE_LONG_WAIT_TASK_DURATION_MS
        ) {
            throw new Error(
                `long wait bash_run detached outside the expected 180s boundary: ${detachedAfterMs}ms`,
            );
        }

        const readStartedAt = Date.now();
        const completed = await client.callTool(
            {
                arguments: {
                    ctxId,
                    cursor,
                    untilExit: true,
                    task: taskId,
                    waitMs: FINAL_READ_TIMEOUT_MS,
                },
                name: "task_input",
            },
            {
                maxTotalTimeout: FINAL_READ_TIMEOUT_MS + 15_000,
                timeout: FINAL_READ_TIMEOUT_MS + 15_000,
            },
        );
        const finalReadMs = Date.now() - readStartedAt;
        assertToolSuccess(completed, "long wait task_input");
        const completion = resultText(completed);
        if (!/\bexitCode=0\b/u.test(completion)) {
            throw new Error(
                `long wait task_input did not return a successful task: ${JSON.stringify(completion)}`,
            );
        }
        const stdout = completion.match(/^stdout(?: \([^\n]*\))?:\r?\n([^\r\n]*)/mu)?.[1];
        if (typeof stdout !== "string" || !stdout.includes(marker)) {
            throw new Error(
                `long wait task_input missed the completion marker: ${JSON.stringify(completion)}`,
            );
        }

        return {
            detached: true,
            detachedAfterMs,
            finalReadMs,
            task: { id: taskId, status: "0" },
        };
    } finally {
        await client.close().catch(() => undefined);
    }
}

function assertToolSuccess(result, label) {
    if (result.isError === true) {
        throw new Error(`${label} failed: ${JSON.stringify(result)}`);
    }
}

function resultText(result) {
    return (result.content ?? [])
        .filter((entry) => entry.type === "text" && typeof entry.text === "string")
        .map((entry) => entry.text)
        .join("\n");
}
