import { useLayoutEffect, useRef } from "react";

interface CallbackBox<TArgs extends readonly unknown[], TResult> {
    current: (...args: TArgs) => TResult;
}

function createStableInvoker<TArgs extends readonly unknown[], TResult>(
    box: CallbackBox<TArgs, TResult>,
): (...args: TArgs) => TResult {
    return (...args: TArgs): TResult => box.current(...args);
}

/**
 * Prevents V8 closure scope retention in long-lived chat components by keeping
 * only a module-level stable wrapper that reads the latest callback from a ref.
 */
export function useStableCallback<TArgs extends readonly unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
    const callbackRef = useRef<(...args: TArgs) => TResult>(fn);
    useLayoutEffect(() => {
        callbackRef.current = fn;
    });

    const stableRef = useRef<((...args: TArgs) => TResult) | null>(null);
    if (stableRef.current === null) {
        stableRef.current = createStableInvoker(callbackRef);
    }

    return stableRef.current;
}
