import { useEffect } from "react";

export function useUnsavedChangesGuard(dirty: boolean): void {
    useEffect(() => {
        if (!dirty || typeof window === "undefined") return;
        const onBeforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => window.removeEventListener("beforeunload", onBeforeUnload);
    }, [dirty]);
}

const leaveWarnings = new Map<symbol, string>();

export function useLeaveGuard(active: boolean, message: string): void {
    useUnsavedChangesGuard(active);
    useEffect(() => {
        if (!active) return;
        const id = Symbol();
        leaveWarnings.set(id, message);
        return () => { leaveWarnings.delete(id); };
    }, [active, message]);
}

export function confirmLeave(): boolean {
    return leaveWarnings.size === 0 || window.confirm([...leaveWarnings.values()].join("\n"));
}
