import type { DiffFileStatus, MemoryScope } from "./Primitives.js";

export interface MemoryRecord {
    id: string;
    scope: MemoryScope;
    projectId?: string;
    threadId?: string;
    key: string;
    title: string;
    content: string;
    tags: readonly string[];
    sourceThreadPath?: string;
    createdAt: string;
    updatedAt: string;
}

export interface BoardPostRecord {
    id: string;
    sid: string;
    authorPath: string;
    title: string;
    content: string;
    createdAt: string;
}

export interface DiffFileRecord {
    path: string;
    status: DiffFileStatus;
    additions: number;
    deletions: number;
    patch: string;
    readonly staged?: boolean;
}

export interface DiffCommentRecord {
    id: string;
    threadId: string;
    filePath: string;
    line: number;
    body: string;
    resolved: boolean;
    createdAt: string;
}
