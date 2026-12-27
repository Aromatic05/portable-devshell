import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { HarnessClient, HarnessClientState } from "@portable-devshell/harness-client-runtime";

import { VtInputParser, type TuiInputEvent } from "../interaction/InputParser.js";

function structChanged(a: HarnessClientState, b: HarnessClientState): boolean {
    const id = a.activeThreadId;
    if (id !== b.activeThreadId) return true;
    const sig = (s: HarnessClientState) => {
        const t = id ? s.threads[id] : undefined;
        return [
            s.connectionState,
            s.connectionError,
            s.shellHydrated,
            s.drivers.length,
            s.instances.length,
            s.bots.length,
            s.triggers.length,
            s.channelBindings.length,
            s.pendingQuestions.length,
            Object.keys(s.pendingApprovals).length,
            Object.keys(s.projects).length,
            Object.keys(s.threads).length,
            t?.runState,
            t?.lifecycle,
            t?.model,
            t?.executionMode,
            t?.approvalProfile,
            t?.pendingApprovalCount,
            t?.isBot,
            t?.isSideChat,
            t?.snoozedUntil,
            t?.promptCacheExpiresAt,
        ].join("|");
    };
    if (sig(a) !== sig(b)) return true;
    if (!id) return false;
    const [da, db] = [a.threadDetails[id], b.threadDetails[id]];
    return (
        a.threads[id]?.planSteps !== b.threads[id]?.planSteps ||
        da?.planSteps !== db?.planSteps ||
        da?.triggers !== db?.triggers ||
        da?.channelBindings !== db?.channelBindings
    );
}

export function useThrottledClientState(client: HarnessClient): HarnessClientState {
    const [snap, setSnap] = useState(() => client.getSnapshot());
    const [lastRef, emitRef, timerRef] = [
        useRef(snap),
        useRef(Date.now()),
        useRef<ReturnType<typeof setTimeout> | null>(null),
    ];
    useEffect(() => {
        const flush = () => {
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = null;
            lastRef.current = client.getSnapshot();
            emitRef.current = Date.now();
            setSnap(lastRef.current);
        };
        const unsub = client.subscribe(() => {
            const dt = Date.now() - emitRef.current;
            if (dt >= 33 || structChanged(lastRef.current, client.getSnapshot())) flush();
            else if (!timerRef.current) timerRef.current = setTimeout(flush, Math.max(1, 33 - dt));
        });
        if (client.getSnapshot() !== lastRef.current) flush();
        return () => (unsub(), void (timerRef.current && clearTimeout(timerRef.current)));
    }, [client]);
    return snap;
}

export function useDebouncedList<TItem>(
    key: string | null,
    fetchFn: () => Promise<readonly TItem[]>,
    cache?: Map<string, readonly TItem[]>,
): readonly TItem[] {
    const [items, setItems] = useState<readonly TItem[]>([]);
    const fnRef = useRef(fetchFn);
    fnRef.current = fetchFn;
    useEffect(() => {
        if (!key) return setItems([]);
        const hit = cache?.get(key);
        if (hit) return setItems(hit);
        let dead = false;
        const timer = setTimeout(() => {
            void fnRef.current().then(
                (r) => !dead && (cache?.set(key, r), setItems(r)),
                () => !dead && setItems([]),
            );
        }, 120);
        return () => ((dead = true), clearTimeout(timer));
    }, [key, cache]);
    return items;
}

export function useRawVtInput(
    stdinProp: NodeJS.ReadStream | undefined,
    editorRef: MutableRefObject<boolean>,
    handlerRef: MutableRefObject<(ev: TuiInputEvent) => void>,
) {
    useEffect(() => {
        const stream = stdinProp ?? process.stdin;
        if (!stream) return;
        const parser = new VtInputParser();
        let escTimer: ReturnType<typeof setTimeout> | null = null;
        let enabledRaw = false;
        if (stream.isTTY && typeof stream.setRawMode === "function" && !stream.isRaw) {
            try {
                stream.setRawMode(true);
                enabledRaw = true;
            } catch {
                // Ignore if TTY raw mode cannot be enabled
            }
        }
        stream.resume?.();
        const onData = (chunk: Buffer | string) => {
            if (editorRef.current) return;
            if (escTimer) clearTimeout(escTimer);
            escTimer = null;
            for (const ev of parser.feed(chunk)) handlerRef.current(ev);
            if (parser.hasPendingEscape) {
                escTimer = setTimeout(() => {
                    escTimer = null;
                    for (const ev of parser.flushPendingEscape()) handlerRef.current(ev);
                }, 25);
            }
        };
        stream.on("data", onData);
        return () => {
            stream.off("data", onData);
            if (escTimer) clearTimeout(escTimer);
            try {
                if (enabledRaw && stream.isTTY) stream.setRawMode?.(false);
                stream.pause?.();
            } catch {
                // Ignore teardown errors when stdin is already closed
            }
        };
    }, [stdinProp, editorRef, handlerRef]);
}
