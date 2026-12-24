import { useState } from "react";
import { renderQrSvg, type ControlMobilePairResult } from "@portable-devshell/shared";

import { useWebDomains } from "../../app/domain/Context.js";
import { isAndroidHost } from "../../app/android/Bridge.js";
import { copyToClipboard } from "../../app/Clipboard.js";

export function MobilePairCard({ onCreated }: { onCreated?: () => void } = {}) {
    const domains = useWebDomains();
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string>();
    const [pair, setPair] = useState<ControlMobilePairResult>();
    const [copied, setCopied] = useState(false);

    // Only show mobile QR generator in desktop/non-Android browsers
    if (isAndroidHost()) return null;

    async function generatePair(): Promise<void> {
        setLoading(true);
        setError(undefined);
        setCopied(false);
        try {
            const next = await domains.serverTransport.createMobilePair();
            setPair(next);
            setOpen(true);
            onCreated?.();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            setOpen(true);
        } finally {
            setLoading(false);
        }
    }

    async function copyPairUri(): Promise<void> {
        if (pair === undefined) return;
        const ok = await copyToClipboard(pair.pairUri);
        if (ok) {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2_500);
        }
    }

    return (
        <section className="mobile-pair-panel">
            <div className="mobile-pair-header">
                <div>
                    <h3>Pair Android App</h3>
                    <p className="hint">
                        Scan a one-time QR code with the Portable DevShell Android app to connect
                        automatically (or run <code>devshell mobile</code>).
                    </p>
                </div>
                <button disabled={loading} onClick={() => void generatePair()} type="button">
                    {loading ? "Generating…" : open ? "Regenerate QR" : "Show QR Code"}
                </button>
            </div>
            {open && error !== undefined ? (
                <p className="error" role="alert">
                    {error}
                </p>
            ) : null}
            {open && pair !== undefined ? (
                <div className="mobile-pair-body">
                    <div
                        aria-label="Mobile pairing QR code"
                        className="mobile-pair-qr"
                        dangerouslySetInnerHTML={{
                            __html: renderQrSvg(pair.pairUri, { border: 3, ecLevel: "M" }),
                        }}
                    />
                    <div className="mobile-pair-meta">
                        <p>
                            <strong>Web URL:</strong> <code>{pair.url}</code>
                        </p>
                        <p>
                            <strong>Endpoint:</strong>{" "}
                            {pair.source === "public"
                                ? "Public (auto WebRTC Direct / P2P / Relay)"
                                : pair.source === "lan"
                                  ? "LAN"
                                  : "Local loopback"}
                        </p>
                        {pair.expiresAt !== undefined ? (
                            <p>
                                <strong>Expires:</strong>{" "}
                                {new Date(pair.expiresAt).toLocaleTimeString()} (single-use)
                            </p>
                        ) : null}
                        <div className="mobile-pair-actions">
                            <button onClick={() => void copyPairUri()} type="button">
                                {copied ? "Copied Pair URI" : "Copy Pair URI"}
                            </button>
                            <button onClick={() => setOpen(false)} type="button">
                                Hide
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}
        </section>
    );
}
