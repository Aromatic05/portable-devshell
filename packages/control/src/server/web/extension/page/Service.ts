import { pages, type WebPageRequest } from "@portable-devshell/extension/web";
import type { WebPageSnapshot } from "@portable-devshell/shared";
import type { ExtensionRuntime } from "../../../../extension/Api.js";
import { ExtensionPageService } from "../../../../extension/Public.js";
import { validateWebPageSnapshot } from "./Snapshot.js";

export class WebExtensionPageService extends ExtensionPageService<WebPageRequest, WebPageSnapshot> {
    constructor(extensions: Pick<ExtensionRuntime, "acquireRegistration" | "listDeclarations">) {
        super(extensions, pages.id, "Web", validateWebPageSnapshot);
    }
}
