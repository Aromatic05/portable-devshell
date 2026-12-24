import { useEffect, useState } from "react";
import { useToolCallDisplay } from "./Preferences.js";
import { record } from "./ToolCallModel.js";
import {
    ToolCallCard,
    readToolCallResult,
    readToolCallWidgetPayload,
    restoreToolCallInput,
    restoreToolCallResult,
    type ToolCallImage,
    type ToolCallResult,
} from "./ToolCall.js";

declare const __MCPAPP_VERSION__: string;

/** A tool result is immutable. It must not subscribe to the Context's live
 * Workspace or render unrelated approvals, waits or task output. */
export function ToolCallInline() {
    const initialName = document.documentElement.getAttribute("data-tool-name") ?? undefined;
    const matchesInitialName = (candidate: ToolCallResult | undefined): boolean =>
        candidate !== undefined &&
        (!initialName || !candidate.name || candidate.name === initialName);
    const [input, setInput] = useState<unknown>(() => {
        const restored = restoreToolCallResult();
        if (restored && !matchesInitialName(restored)) return undefined;
        return restoreToolCallInput();
    });
    const [result, setResult] = useState<ToolCallResult | undefined>(() => {
        const restored = restoreToolCallResult();
        return matchesInitialName(restored) ? restored : undefined;
    });
    const [enabled, setEnabled] = useToolCallDisplay();

    useEffect(() => {
        let active = true;
        let closeSdk: (() => void) | undefined;
        let stopSize: (() => void) | undefined;
        const refresh = (globals?: unknown) => {
            if (!active) return;
            const restored = restoreToolCallResult(globals);
            if (restored && !matchesInitialName(restored)) return;
            if (restored)
                setResult((previous) => {
                    // Host globals can update after a native tool-result event.
                    // Keep images only for the exact same content-addressed result.
                    const restoredImages = resultImages(restored);
                    const prevImages = resultImages(previous);
                    const refs = outputImageRefs(restored.output);
                    return restoredImages.length === 0 &&
                        prevImages.length > 0 &&
                        refs.length > 0 &&
                        restored.name === previous?.name &&
                        sameRefList(refs, outputImageRefs(previous?.output))
                        ? { ...restored, image: prevImages[0], images: prevImages }
                        : restored;
                });
            const restoredInput = restoreToolCallInput(globals);
            if (restoredInput !== undefined) setInput(restoredInput);
        };
        const onGlobals = (event: Event) => {
            // ChatGPT can publish new globals on the event before window.openai
            // is updated. Use the event data itself (as CatDesk does).
            const detail = record((event as CustomEvent).detail);
            refresh(detail?.globals);
        };
        window.addEventListener("openai:set_globals", onGlobals);
        // ChatGPT exposes the immutable Tool Result as Widget globals. No
        // MCP SDK, Context bearer or Live HTTP stream is needed to show it.
        const fromHost = (event: MessageEvent) => {
            if (!active || event.source !== window.parent) return;
            const message = record(event.data);
            const params = record(message?.params);
            if (message?.method === "ui/notifications/tool-input" && params)
                setInput(params.arguments);
            if (message?.method === "ui/notifications/tool-result" && params) {
                refresh();
                const globalMeta = record(
                    record((window as Window & { openai?: unknown }).openai)?.toolResponseMetadata,
                );
                const rawResult = record(params.result) ?? params;
                const payloadFromParams = readToolCallWidgetPayload(record(rawResult._meta));
                const globalWidget = readToolCallWidgetPayload(globalMeta)?.result;
                const widget =
                    globalWidget && matchesInitialName(globalWidget) ? globalWidget : undefined;
                const next = readToolCallResult(rawResult);
                if (next && !matchesInitialName(next)) return;
                if (
                    payloadFromParams?.input !== undefined &&
                    matchesInitialName(payloadFromParams.result)
                ) {
                    setInput(payloadFromParams.input);
                }
                const nextImages = resultImages(next);
                if (
                    nextImages.length > 0 &&
                    (!widget?.name || !next?.name || widget.name === next.name)
                ) {
                    const nativeRefs = outputImageRefs(next?.output);
                    const widgetRefs = outputImageRefs(widget?.output);
                    const current =
                        widget && (nativeRefs.length === 0 || sameRefList(nativeRefs, widgetRefs))
                            ? widget
                            : next!;
                    setResult({ ...current, image: nextImages[0], images: nextImages });
                } else if (!widget && next) setResult(next);
            }
        };
        window.addEventListener("message", fromHost);
        refresh();
        // Other MCP Hosts may omit ChatGPT globals. In that case use the
        // standard protocol, but lazy-load the SDK instead of bundling it with
        // every high-frequency ToolCall card.
        if (!(window as Window & { openai?: unknown }).openai) {
            void import("@modelcontextprotocol/ext-apps/app-with-deps")
                .then((sdk) => {
                    if (!active) return;
                    const app = new sdk.App(
                        { name: "portable-devshell-toolcall", version: __MCPAPP_VERSION__ },
                        { availableDisplayModes: ["inline"] },
                        { autoResize: false },
                    );
                    closeSdk = () => {
                        void (app as typeof app & { close(): Promise<void> }).close();
                    };
                    const theme = () => {
                        const context = app.getHostContext();
                        if (context?.theme === "light" || context?.theme === "dark")
                            sdk.applyDocumentTheme(context.theme);
                        if (context?.styles?.variables)
                            sdk.applyHostStyleVariables(context.styles.variables);
                        if (context?.styles?.css?.fonts)
                            sdk.applyHostFonts(context.styles.css.fonts);
                    };
                    app.onhostcontextchanged = theme;
                    app.ontoolinput = (value) => {
                        if (active) setInput(value.arguments);
                    };
                    app.ontoolresult = (value) => {
                        if (!active) return;
                        const payload = readToolCallWidgetPayload(record(value._meta));
                        const next = readToolCallResult(value);
                        if (next && !matchesInitialName(next)) return;
                        if (payload?.input !== undefined && matchesInitialName(payload.result))
                            setInput(payload.input);
                        if (next) setResult(next);
                    };
                    void app
                        .connect()
                        .then(() => {
                            if (!active) return;
                            theme();
                            stopSize = app.setupSizeChangedNotifications();
                        })
                        .catch(() => {
                            /* Static result rendering remains available. */
                        });
                })
                .catch(() => {
                    /* Do not remount or retry this static result. */
                });
        }
        return () => {
            active = false;
            stopSize?.();
            window.removeEventListener("openai:set_globals", onGlobals);
            window.removeEventListener("message", fromHost);
            closeSdk?.();
        };
    }, []);

    return (
        <ToolCallCard
            name={initialName}
            input={input}
            result={result}
            enabled={enabled}
            onEnabledChange={setEnabled}
        />
    );
}

function resultImages(result: ToolCallResult | undefined): readonly ToolCallImage[] {
    if (result?.images && result.images.length > 0) return result.images;
    return result?.image ? [result.image] : [];
}

function outputImageRefs(output: unknown): string[] {
    const root = record(output);
    if (typeof root?.imageRef === "string" && root.imageRef.length > 0) {
        return [root.imageRef];
    }
    if (!Array.isArray(root?.files)) return [];
    const refs: string[] = [];
    for (const fileEntry of root.files) {
        const file = record(fileEntry);
        if (!Array.isArray(file?.images)) continue;
        for (const imageEntry of file.images) {
            const ref = record(imageEntry)?.imageRef;
            if (typeof ref === "string" && ref.length > 0) refs.push(ref);
        }
    }
    return refs;
}

function sameRefList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}
