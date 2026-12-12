export async function copyToClipboard(text: string): Promise<boolean> {
    if (
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.writeText === "function"
    ) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to execCommand fallback (e.g. non-HTTPS LAN origins)
        }
    }
    if (
        typeof document === "undefined" ||
        typeof document.execCommand !== "function"
    ) {
        return false;
    }
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    const selection = document.getSelection();
    const savedRanges: Range[] = [];
    if (selection !== null) {
        for (let i = 0; i < selection.rangeCount; i++) {
            savedRanges.push(selection.getRangeAt(i));
        }
    }
    textarea.focus();
    textarea.select();
    let copied = false;
    try {
        copied = document.execCommand("copy");
    } catch {
        copied = false;
    } finally {
        document.body.removeChild(textarea);
        if (selection !== null) {
            selection.removeAllRanges();
            for (const range of savedRanges) {
                selection.addRange(range);
            }
        }
    }
    return copied;
}
