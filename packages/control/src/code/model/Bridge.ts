import type { CodeObjectDescriptor } from "../Api.js";
import { formatMethodSignature } from "../schema/DtsEmitter.js";

export interface CodeBootstrapObjectInfo {
    readonly callable: boolean;
    readonly id: string;
    readonly methods: readonly { readonly name: string; readonly signature: string }[];
    readonly scopeLevel: "control" | "instance";
    readonly summary: string;
}

export interface CodeBootstrapCatalog {
    readonly activeInstance?: string;
    readonly activeWorkspace?: string;
    readonly audience: "model" | "native";
    readonly autoRemote?: boolean;
    readonly objects: readonly CodeBootstrapObjectInfo[];
}

export function buildBootstrapCatalog(options: {
    activeInstance?: string;
    activeWorkspace?: string;
    audience: "model" | "native";
    autoRemote?: boolean;
    objects: readonly CodeObjectDescriptor[];
}): CodeBootstrapCatalog {
    return {
        ...(options.activeInstance === undefined
            ? {}
            : { activeInstance: options.activeInstance }),
        ...(options.activeWorkspace === undefined
            ? {}
            : { activeWorkspace: options.activeWorkspace }),
        audience: options.audience,
        ...(options.autoRemote === true ? { autoRemote: true } : {}),
        objects: options.objects.map((object) => ({
            callable: object.callable === true,
            id: object.id,
            methods: object.methods.map((method) => ({
                name: method.name,
                signature: formatMethodSignature(method, `devshell.${object.id}`),
            })),
            scopeLevel: object.scopeLevel,
            summary: object.summary,
        })),
    };
}

/**
 * Generates the frozen QuickJS bootstrap script that exposes `devshell`,
 * `console`, and `sleep`, backed by the injected `__devshell_host__` primitive.
 * The host primitive is immediately deleted from globalThis after capture.
 */
export function buildBootstrapScript(catalog: CodeBootstrapCatalog): string {
    const serializedCatalog = JSON.stringify(catalog);
    return `
(() => {
  const host = globalThis.__devshell_host__;
  delete globalThis.__devshell_host__;
  const _ArrayFrom = Array.from;
  const _Error = Error;
  const _IsArray = Array.isArray;
  const _Map = Map;
  const _Number = Number;
  const _ObjectFreeze = Object.freeze;
  const _Proxy = Proxy;
  const _ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
  const _ReflectOwnKeys = Reflect.ownKeys;
  const _Set = Set;
  const _String = String;
  const _TypeError = TypeError;
  const catalog = ${serializedCatalog};

  const controlObjects = new _Map();
  const instanceObjects = new _Map();
  for (const obj of catalog.objects) {
    if (obj.scopeLevel === "instance") instanceObjects.set(obj.id, obj);
    else controlObjects.set(obj.id, obj);
  }

  function formatAvailableMethods(obj) {
    if (!obj || obj.methods.length === 0) return "  (no methods)";
    return obj.methods.map((m) => "  " + m.signature).join("\\n");
  }

  function makeNamespaceProxy(obj, target, callableFn) {
    const methodMap = new _Map(obj.methods.map((m) => [m.name, m]));
    const base = callableFn || {};
    const extraKeys = [...obj.methods.map((m) => m.name), "help"];
    return new _Proxy(base, {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return "DevShellNamespace(" + obj.id + ")";
        if (prop === "then") return undefined;
        if (typeof prop === "symbol") return undefined;
        if (prop === "help") {
          return (filter) => host.help(obj.id, filter);
        }
        if (methodMap.has(prop)) {
          return (input) => {
            if (obj.scopeLevel === "instance") {
              const hasTarget = target && (target.instance || target.handle);
              const needsWorkspace = !(catalog.autoRemote === true && hasTarget);
              if (!hasTarget || (needsWorkspace && !target.workspace)) {
                throw new _Error(
                  "No active instance/workspace is bound for devshell." + obj.id + "." + prop +
                  "(). Pass --instance and --workspace to \\"devshell code\\", or use devshell.instance({ name, workspace })."
                );
              }
            }
            return host.invoke({
              objectId: obj.id,
              method: prop,
              input: input === undefined ? {} : input,
              instance: target && (target.instance || target.handle),
              workspace: target && target.workspace,
            });
          };
        }
        throw new _TypeError(
          "Unknown method: devshell." + obj.id + "." + _String(prop) +
          "\\nAvailable on devshell." + obj.id + ":\\n" + formatAvailableMethods(obj)
        );
      },
      ownKeys(t) {
        return _ArrayFrom(new _Set([..._ReflectOwnKeys(t), ...extraKeys]));
      },
      getOwnPropertyDescriptor(t, prop) {
        const own = _ReflectGetOwnPropertyDescriptor(t, prop);
        if (own !== undefined) return own;
        if (typeof prop === "string" && (methodMap.has(prop) || prop === "help")) {
          return { configurable: true, enumerable: true };
        }
        return undefined;
      },
    });
  }

  function createInstanceHandle(target) {
    const bound = _ObjectFreeze({
      instance: target.instance,
      handle: target.handle,
      workspace: target.workspace,
    });
    const namespaces = new _Map();
    for (const [id, obj] of instanceObjects.entries()) {
      namespaces.set(id, makeNamespaceProxy(obj, bound));
    }
    const availableNames = [...instanceObjects.keys(), "name", "workspace", "withWorkspace", "ready"];
    return new _Proxy({}, {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return "DevShellInstanceHandle";
        if (prop === "then") return undefined;
        if (typeof prop === "symbol") return undefined;
        if (prop === "name") return bound.handle || bound.instance || "";
        if (prop === "workspace") return bound.workspace || "";
        if (prop === "withWorkspace") {
          return (nextWorkspace) => {
            if (typeof nextWorkspace !== "string" || nextWorkspace.length === 0) {
              throw new _TypeError("withWorkspace(workspace) requires a non-empty path string.");
            }
            return createInstanceHandle({ ...bound, workspace: nextWorkspace });
          };
        }
        if (prop === "ready") {
          return () => host.ready({
            instance: bound.handle || bound.instance,
            workspace: bound.workspace,
          });
        }
        if (namespaces.has(prop)) return namespaces.get(prop);
        throw new _TypeError(
          "Unknown property on InstanceHandle: " + _String(prop) +
          "\\nAvailable: " + availableNames.join(", ")
        );
      },
      ownKeys() {
        return availableNames;
      },
      getOwnPropertyDescriptor(_t, prop) {
        if (typeof prop === "string" && availableNames.includes(prop)) {
          return { configurable: true, enumerable: true };
        }
        return undefined;
      },
    });
  }

  const rootTarget = {
    instance: catalog.activeInstance,
    workspace: catalog.activeWorkspace,
  };

  const rootNamespaces = new _Map();
  for (const [id, obj] of instanceObjects.entries()) {
    rootNamespaces.set(id, makeNamespaceProxy(obj, rootTarget));
  }
  for (const [id, obj] of controlObjects.entries()) {
    if (id === "instance") {
      const instanceFactory = (spec) => {
        const targetSpec =
          typeof spec === "string" && spec.length > 0 ? { name: spec } : spec;
        if (typeof targetSpec !== "object" || targetSpec === null || _IsArray(targetSpec)) {
          throw new _TypeError(
            "devshell.instance(target) requires an instance name or object: { name?: string, handle?: string, workspace?: string }"
          );
        }
        const name = typeof targetSpec.name === "string" && targetSpec.name.length > 0 ? targetSpec.name : undefined;
        const handle = typeof targetSpec.handle === "string" && targetSpec.handle.length > 0 ? targetSpec.handle : undefined;
        const resolvedName = name || (handle ? undefined : catalog.activeInstance);
        const explicitWorkspace =
          typeof targetSpec.workspace === "string" && targetSpec.workspace.length > 0
            ? targetSpec.workspace
            : undefined;
        const isRemoteTarget =
          handle !== undefined ||
          (resolvedName !== undefined &&
            resolvedName !== "current" &&
            resolvedName !== catalog.activeInstance);
        const resolvedWorkspace =
          explicitWorkspace ??
          (catalog.autoRemote === true && isRemoteTarget
            ? undefined
            : catalog.activeWorkspace);
        if (!resolvedName && !handle) {
          throw new _TypeError(
            "devshell.instance(target) requires \\"name\\" (or \\"handle\\" in model mode) when no active instance is bound."
          );
        }
        if (!resolvedWorkspace && !(catalog.autoRemote === true && isRemoteTarget)) {
          throw new _TypeError(
            "devshell.instance(target) requires a non-empty \\"workspace\\" path."
          );
        }
        return createInstanceHandle({
          instance: resolvedName,
          handle,
          workspace: resolvedWorkspace,
        });
      };
      rootNamespaces.set(id, makeNamespaceProxy(obj, undefined, instanceFactory));
    } else if (obj.callable) {
      const handleFactory = (target) => {
        let openedPromise;
        const ensureOpen = () => {
          if (openedPromise === undefined) {
            openedPromise = host.openHandle({
              objectId: obj.id,
              target: target === undefined ? {} : target,
              instance: rootTarget.instance,
              workspace: rootTarget.workspace,
            });
          }
          return openedPromise;
        };
        const handleKeys = ["help", "tools"];
        return new _Proxy({}, {
          get(_t, methodProp) {
            if (methodProp === Symbol.toStringTag) return "DevShellHandle(" + obj.id + ")";
            if (methodProp === "then") return undefined;
            if (typeof methodProp === "symbol") return undefined;
            return async (input) => {
              const handleId = await ensureOpen();
              return await host.invokeHandle({
                objectId: obj.id,
                handleId,
                method: _String(methodProp),
                input: input === undefined ? {} : input,
              });
            };
          },
          ownKeys() {
            return handleKeys;
          },
          getOwnPropertyDescriptor(_t, prop) {
            if (typeof prop === "string" && handleKeys.includes(prop)) {
              return { configurable: true, enumerable: true };
            }
            return undefined;
          },
        });
      };
      rootNamespaces.set(id, makeNamespaceProxy(obj, undefined, handleFactory));
    } else {
      rootNamespaces.set(id, makeNamespaceProxy(obj, undefined));
    }
  }

  const rootKeys = [...rootNamespaces.keys(), "name", "workspace", "withWorkspace", "ready", "help"];
  const devshell = new _Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.toStringTag) return "DevShellRoot";
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      if (prop === "name") return rootTarget.instance || "";
      if (prop === "workspace") return rootTarget.workspace || "";
      if (prop === "withWorkspace") {
        return (nextWorkspace) => {
          if (!rootTarget.instance) {
            throw new _Error("No active instance is bound; use devshell.instance({ name, workspace }).");
          }
          return createInstanceHandle({ instance: rootTarget.instance, workspace: nextWorkspace });
        };
      }
      if (prop === "ready") {
        return () => host.ready({ instance: rootTarget.instance, workspace: rootTarget.workspace });
      }
      if (prop === "help") {
        return (target, options) => {
          const filter =
            typeof options === "object" && options !== null && typeof options.filter === "string"
              ? options.filter
              : undefined;
          return host.help(target, filter);
        };
      }
      if (rootNamespaces.has(prop)) return rootNamespaces.get(prop);
      throw new _TypeError(
        "Unknown namespace on devshell: " + _String(prop) +
        "\\nAvailable: " + [...rootNamespaces.keys()].join(", ") +
        "\\nUse devshell.help() to inspect signatures."
      );
    },
    ownKeys() {
      return rootKeys;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && rootKeys.includes(prop)) {
        return { configurable: true, enumerable: true };
      }
      return undefined;
    },
  });

  const makeLogger = (level) => (...args) => host.log(level, args);
  const consoleObj = _ObjectFreeze({
    log: makeLogger("log"),
    info: makeLogger("info"),
    warn: makeLogger("warn"),
    error: makeLogger("error"),
  });

  Object.defineProperty(globalThis, "devshell", {
    value: devshell,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, "console", {
    value: consoleObj,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, "sleep", {
    value: (ms) => host.sleep(_Number(ms)),
    writable: false,
    enumerable: true,
    configurable: false,
  });
})();
`;
}
