import type { TestContext } from "node:test";

import { ObjectRegistry } from "../../src/object/Public.ts";

export function createTestObjectRegistry(t: TestContext, database = ":memory:"): ObjectRegistry {
    const registry = new ObjectRegistry(database);
    t.after(() => registry.dispose());
    return registry;
}
