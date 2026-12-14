import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const repoSkillSource = new URL(
    "../../../.agents/skills/devshell-admin/",
    import.meta.url,
);
const builtinSkillTarget = new URL(
    "../src/builtin/skills/devshell-admin/",
    import.meta.url,
);

export async function syncAdminSkill() {
    await rm(builtinSkillTarget, { force: true, recursive: true });
    await mkdir(builtinSkillTarget, { recursive: true });
    await cp(repoSkillSource, builtinSkillTarget, { recursive: true });
}

if (
    process.argv[1] !== undefined &&
    fileURLToPath(import.meta.url) === process.argv[1]
) {
    await syncAdminSkill();
}
