import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
const sharedCatalog = resolve(extensionRoot, "../../packages/shared/dist/skill/Catalog.js");
const vendoredCatalog = resolve(extensionRoot, "dist/builtin/_shared/SkillCatalogCore.js");
const builtCatalog = resolve(extensionRoot, "dist/builtin/SkillCatalog.js");

await mkdir(dirname(vendoredCatalog), { recursive: true });
await copyFile(sharedCatalog, vendoredCatalog);

const source = await readFile(builtCatalog, "utf8");
const rewritten = source.replaceAll(
    '"@portable-devshell/shared"',
    '"./_shared/SkillCatalogCore.js"',
);
if (rewritten === source) {
    throw new Error("Expected dist/builtin/SkillCatalog.js to import @portable-devshell/shared.");
}
await writeFile(builtCatalog, rewritten, "utf8");
