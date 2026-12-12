import { useEffect } from "react";

const leaveWarnings = new Map<symbol, string>();

export function useUnsavedChangesGuard(dirty: boolean, message = "Discard unsaved changes?"): void {
    useEffect(() => {
        if (!dirty) return;
        const id = Symbol();
        leaveWarnings.set(id, message);
        const onBeforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => {
            leaveWarnings.delete(id);
            window.removeEventListener("beforeunload", onBeforeUnload);
        };
    }, [dirty, message]);
}

export function confirmLeave(): boolean {
    return leaveWarnings.size === 0 || window.confirm([...leaveWarnings.values()].join("\n"));
}
