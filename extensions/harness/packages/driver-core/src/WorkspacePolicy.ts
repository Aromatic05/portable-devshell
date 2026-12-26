import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { WorkspaceScope } from "@portable-devshell/harness-contracts";

import { isRecord } from "./JsonUtils.js";

function getErrorCode(error: unknown): unknown {
    return isRecord(error) ? error.code : undefined;
}

export function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(resolvedRoot, candidatePath);
    const rel = relative(resolvedRoot, resolvedCandidate);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function canonicalizePathReal(targetPath: string): Promise<string | undefined> {
    let candidate = resolve(targetPath);
    const missingSuffix: string[] = [];

    for (;;) {
        try {
            const realBase = await realpath(candidate);
            return missingSuffix.length > 0 ? join(realBase, ...missingSuffix) : realBase;
        } catch (error) {
            if (getErrorCode(error) !== "ENOENT") return undefined;
        }

        // Fail closed on dangling symlinks (realpath -> ENOENT, lstat -> exists).
        try {
            await lstat(candidate);
            return undefined;
        } catch (error) {
            if (getErrorCode(error) !== "ENOENT") return undefined;
        }

        const parent = dirname(candidate);
        if (parent === candidate) return undefined;
        missingSuffix.unshift(basename(candidate));
        candidate = parent;
    }
}

export function canonicalizePathRealSync(targetPath: string): string | undefined {
    let candidate = resolve(targetPath);
    const missingSuffix: string[] = [];

    for (;;) {
        try {
            const realBase = realpathSync.native(candidate);
            return missingSuffix.length > 0 ? resolve(realBase, ...missingSuffix) : realBase;
        } catch (error) {
            if (getErrorCode(error) !== "ENOENT") return undefined;
        }

        try {
            lstatSync(candidate);
            return undefined;
        } catch (error) {
            if (getErrorCode(error) !== "ENOENT") return undefined;
        }

        const parent = dirname(candidate);
        if (parent === candidate) return undefined;
        missingSuffix.unshift(basename(candidate));
        candidate = parent;
    }
}

export async function isPathWithinRootReal(
    rootPath: string,
    candidatePath: string,
): Promise<boolean> {
    if (!isPathWithinRoot(rootPath, candidatePath)) return false;
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(resolvedRoot, candidatePath);
    const [realRoot, realCandidate] = await Promise.all([
        canonicalizePathReal(resolvedRoot),
        canonicalizePathReal(resolvedCandidate),
    ]);
    if (!realRoot || !realCandidate) return false;
    return isPathWithinRoot(realRoot, realCandidate);
}

export function isPathWithinRootRealSync(rootPath: string, candidatePath: string): boolean {
    if (!isPathWithinRoot(rootPath, candidatePath)) return false;
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(resolvedRoot, candidatePath);
    const realRoot = canonicalizePathRealSync(resolvedRoot);
    const realCandidate = canonicalizePathRealSync(resolvedCandidate);
    if (!realRoot || !realCandidate) return false;
    return isPathWithinRoot(realRoot, realCandidate);
}

export interface EvaluateWorkspaceAutoPathOptions {
    readonly rootPath: string;
    readonly candidatePaths: readonly string[];
    readonly workspaceScope?: WorkspaceScope;
}

export async function evaluateWorkspaceAutoPath(
    options: EvaluateWorkspaceAutoPathOptions,
): Promise<"allow" | "ask"> {
    if (options.candidatePaths.length === 0) return "ask";
    if (options.workspaceScope === "unrestricted") return "allow";
    for (const candidate of options.candidatePaths) {
        if (!(await isPathWithinRootReal(options.rootPath, candidate))) {
            return "ask";
        }
    }
    return "allow";
}
