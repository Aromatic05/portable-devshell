---
name: devshell-browser
description: Operate Playwright browser sessions on the current DevShell instance via `devshell browser`. Use when opening web pages, inspecting DOM snapshots, clicking or filling interactive elements by ref, capturing screenshots, or exporting downloaded browser files to the workspace.
metadata:
  devshell-extension: browser
---

# DevShell Browser Workflow

Operate managed or attached Playwright browser sessions on the current DevShell instance.

- **In Code Mode (`code_eval` / `devshell code`)**: use the injected `devshell.browser` object directly (or a scoped profile handle via `const b = devshell.browser("work")`) rather than shelling out to `devshell browser ...`.
  ```js
  const b = devshell.browser("default");
  await b.open({ url: "https://example.com" });
  const snap = await b.snapshot();
  await b.click({ ref: "e12" });
  const title = await b.eval({ expression: "document.title" });
  ```
- **Outside Code Mode (CLI via `bash_run`)**: use the `devshell browser` model command below (including Playwright's `eval` / `run-code` for multi-step page JS).

## Core Loop

1. **Open (or reuse) a session**
   ```bash
   devshell browser [--profile <name>] open https://example.com
   ```
   - Omit `--profile` to use the `default` profile.
   - Inspect or create profiles with `devshell browser profile list` and `devshell browser profile create <name>`.

2. **Snapshot before interacting**
   ```bash
   devshell browser [--profile <name>] snapshot
   ```
   - Read element `<ref>` identifiers from the snapshot output.
   - Re-run `snapshot` after navigation or major DOM changes so refs stay fresh.

3. **Interact using snapshot refs**
   ```bash
   devshell browser [--profile <name>] click <ref>
   devshell browser [--profile <name>] fill <ref> "<text>"
   devshell browser [--profile <name>] goto <url>
   ```

4. **Verify & export artifacts**
   ```bash
   devshell browser [--profile <name>] screenshot
   devshell browser [--profile <name>] files list
   devshell browser [--profile <name>] files export <file> ./output.png
   ```
   - Exported files land at the workspace-relative destination path so you can inspect them or hand them back to the user.

5. **Close when finished**
   ```bash
   devshell browser [--profile <name>] close
   ```

## Constraints & Tips

- The model command automatically binds to your current instance; do not pass `--instance`.
- `devshell browser credential list` lists available credential names; importing/clearing credentials and deleting profiles are user-only operations.
- Users can share control of the same browser session in the DevShell WebUI (e.g. for logins or CAPTCHAs).
- Run `devshell browser --help` if you need additional Playwright subcommands.
