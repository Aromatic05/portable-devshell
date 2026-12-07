import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** A release archive can be much larger than the packager needs in memory. */
export async function sha256File(path) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) {
        hash.update(chunk);
    }
    return hash.digest("hex");
}
