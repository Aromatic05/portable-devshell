import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { killProcessGroup, spawnProcessGroup } from "../src/index.js";

describe("driver-core process group cleanup regressions (R11 / R12)", () => {
    it("R12: killProcessGroup terminates parent and grandchild without hanging", async () => {
        // Spawn a parent node process that spawns a long-lived child and prints grandchild PID
        const script = [
            "const { spawn } = require('node:child_process');",
            "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
            "process.stdout.write(String(c.pid) + '\\n');",
            "setInterval(() => {}, 1000);",
        ].join(" ");

        const child = spawnProcessGroup({
            command: process.execPath,
            args: ["-e", script],
        });

        const grandchildPid = await new Promise<number>((resolve, reject) => {
            let buf = "";
            const timer = setTimeout(
                () => reject(new Error("timed out waiting for grandchild pid")),
                5000,
            );
            child.stdout.on("data", (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                const line = buf.split("\n")[0]?.trim();
                if (line && /^\d+$/.test(line)) {
                    clearTimeout(timer);
                    resolve(Number.parseInt(line, 10));
                }
            });
            child.once("error", (err) => {
                clearTimeout(timer);
                reject(err);
            });
        });

        await killProcessGroup(child, 500);
        assert.ok(
            child.exitCode !== null || child.signalCode !== null,
            "parent process must exit after killProcessGroup",
        );

        // Give OS a brief moment to reap grandchild in the same process group
        await new Promise((r) => setTimeout(r, 100));
        let grandchildAlive = false;
        try {
            process.kill(grandchildPid, 0);
            grandchildAlive = true;
        } catch {
            grandchildAlive = false;
        }
        assert.equal(grandchildAlive, false, "grandchild process must not leak as an orphan");
    });
});
