import type { CodeObjectDescriptor } from "../Api.js";
import { formatMethodSignature } from "../schema/DtsEmitter.js";

export interface CodeBootstrapObjectInfo {
    readonly callable: boolean;
    readonly handleMethods?: readonly {
        readonly name: string;
        readonly requiresWorkspace: boolean;
        readonly signature: string;
    }[];
    readonly id: string;
    readonly methods: readonly {
        readonly name: string;
        readonly requiresWorkspace: boolean;
        readonly signature: string;
    }[];
    readonly requiresWorkspace: boolean;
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
        objects: options.objects.map((object) => {
            const objectRequiresWorkspace = object.requiresWorkspace !== false;
            return {
                callable: object.callable === true,
                ...(object.handleMethods === undefined
                    ? {}
                    : {
                          handleMethods: object.handleMethods.map((method) => ({
                              name: method.name,
                              requiresWorkspace:
                                  method.requiresWorkspace ??
                                  objectRequiresWorkspace,
                              signature: formatMethodSignature(method),
                          })),
                      }),
                id: object.id,
                methods: object.methods.map((method) => ({
                    name: method.name,
                    requiresWorkspace:
                        method.requiresWorkspace ?? objectRequiresWorkspace,
                    signature: formatMethodSignature(
                        method,
                        `devshell.${object.id}`,
                    ),
                })),
                requiresWorkspace: objectRequiresWorkspace,
                scopeLevel: object.scopeLevel,
                summary: object.summary,
            };
        }),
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
  const _parse = JSON.parse;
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

  function formatAvailableHandleMethods(obj) {
    if (!obj || !obj.handleMethods || obj.handleMethods.length === 0) return "  (no methods)";
    return obj.handleMethods.map((m) => "  " + m.signature).join("\\n");
  }

  function assertBoundTarget(obj, target, label, methodInfo) {
    if (obj.scopeLevel !== "instance") return;
    const hasTarget = target && (target.instance || target.handle);
    const effectiveRequiresWorkspace =
      methodInfo !== undefined ? methodInfo.requiresWorkspace !== false : obj.requiresWorkspace !== false;
    const needsWorkspace = effectiveRequiresWorkspace && !(catalog.audience === "model" && (catalog.autoRemote || target.handle));
    if (!hasTarget || (needsWorkspace && !target.workspace)) {
      throw new _Error(
        "No active instance/workspace is bound for " + label +
        ". Pass --instance and --workspace to \\"devshell code\\", or use devshell.instance({ name, workspace })."
      );
    }
  }

  function targetFields(target) {
    const instance = target && (target.handle || target.instance);
    const workspace = target && target.workspace;
    return {
      ...(instance === undefined ? {} : { instance }),
      ...(workspace === undefined ? {} : { workspace }),
    };
  }

  function makeHandleFactory(obj, boundTarget) {
    const typedHandle = _IsArray(obj.handleMethods);
    const handleMethodMap = typedHandle
      ? new _Map(obj.handleMethods.map((m) => [m.name, m]))
      : undefined;
    const handleKeys = typedHandle
      ? _ArrayFrom(new _Set([...obj.handleMethods.map((m) => m.name), "help"]))
      : ["help", "tools"];

    return (target) => {
      if (target === null) throw new _TypeError("Handle target must not be null.");
      const openRequest = serialize({
        objectId: obj.id,
        target: target === undefined ? {} : target,
        ...targetFields(boundTarget),
      });
      let openedPromise;
      let openedId;
      const ensureOpen = (methodInfo, label) => {
        if (openedPromise === undefined) {
          assertBoundTarget(
            obj,
            boundTarget,
            label || ("devshell." + obj.id + "()"),
            methodInfo,
          );
          openedPromise = host.openHandle(openRequest);
        }
        return openedPromise;
      };
      return new _Proxy({}, {
        get(_t, methodProp) {
          if (methodProp === Symbol.toStringTag) return "DevShellHandle(" + obj.id + ")";
          if (methodProp === "then") return undefined;
          if (typeof methodProp === "symbol") return undefined;
          if (typedHandle && !handleMethodMap.has(methodProp)) {
            if (methodProp === "help") {
              return (filter) => host.help(obj.id, filter, boundTarget && (boundTarget.handle || boundTarget.instance), openedId);
            }
            throw new _TypeError(
              "Unknown method on devshell." + obj.id + "(...) handle: " + _String(methodProp) +
              "\\nAvailable handle methods:\\n" + formatAvailableHandleMethods(obj)
            );
          }
          return async (input) => {
            const methodInfo = handleMethodMap ? handleMethodMap.get(methodProp) : undefined;
            const callLabel = "devshell." + obj.id + "(...)." + _String(methodProp) + "()";
            if (methodInfo !== undefined) {
              assertBoundTarget(obj, boundTarget, callLabel, methodInfo);
            }
            const request = serialize({
              objectId: obj.id,
              method: _String(methodProp),
              input: input === undefined ? {} : input,
            });
            openedId = await ensureOpen(methodInfo, callLabel);
            return await host.invokeHandle(request, openedId);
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
          return (filter) => host.help(obj.id, filter, target && (target.handle || target.instance));
        }
        if (methodMap.has(prop)) {
          return (input) => {
            assertBoundTarget(obj, target, "devshell." + obj.id + "." + prop + "()", methodMap.get(prop));
            return host.invoke(serialize({
              objectId: obj.id,
              method: prop,
              input: input === undefined ? {} : input,
              ...targetFields(target),
            }));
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

  function targetString(value, field) {
    if (typeof value !== "string" || !value.trim() || value.includes("\\0")) {
      throw new _TypeError(field + " must be a non-empty string.");
    }
    return value;
  }

  function createInstanceHandle(target, requireWorkspace = false) {
    const bound = _ObjectFreeze({
      instance: target.instance,
      handle: target.handle,
      workspace: target.workspace,
    });
    const label = bound.handle || bound.instance;
    const objects = _parse(host.instanceObjects(label));
    if (
      requireWorkspace &&
      !objects.some(
        (obj) =>
          obj.requiresWorkspace === false ||
          obj.methods.some((m) => m.requiresWorkspace === false) ||
          (_IsArray(obj.handleMethods) &&
            obj.handleMethods.some((m) => m.requiresWorkspace === false)),
      )
    ) {
      throw new _TypeError("devshell.instance(target) requires a non-empty workspace path.");
    }
    const namespaces = new _Map();
    for (const obj of objects) {
      const id = obj.id;
      const callableFn = obj.callable ? makeHandleFactory(obj, bound) : undefined;
      namespaces.set(id, makeNamespaceProxy(obj, bound, callableFn));
    }
    const availableNames = [...namespaces.keys(), "name", "workspace", "withWorkspace", "ready"];
    return new _Proxy({}, {
      get(_t, prop) {
        if (prop === Symbol.toStringTag) return "DevShellInstanceHandle";
        if (prop === "then") return undefined;
        if (typeof prop === "symbol") return undefined;
        if (prop === "name") return bound.handle || bound.instance || "";
        if (prop === "workspace") return bound.workspace || "";
        if (prop === "withWorkspace") {
          return (nextWorkspace) => createInstanceHandle({
            ...bound, workspace: targetString(nextWorkspace, "workspace"),
          });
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
    const callableFn = obj.callable ? makeHandleFactory(obj, rootTarget) : undefined;
    rootNamespaces.set(id, makeNamespaceProxy(obj, rootTarget, callableFn));
  }
  for (const [id, obj] of controlObjects.entries()) {
    if (id === "instance") {
      const instanceFactory = (spec) => {
        const targetSpec =
          typeof spec === "string" && spec.length > 0 ? { name: spec } : spec;
        if (typeof targetSpec !== "object" || targetSpec === null ||
            (prototypeOf(targetSpec) !== plain && prototypeOf(targetSpec) !== null)) {
          throw new _TypeError(
            "devshell.instance(target) requires an instance name or object: { name?: string, handle?: string, workspace?: string }"
          );
        }
        for (const key of _ReflectOwnKeys(targetSpec)) {
          if (key !== "name" && key !== "handle" && key !== "workspace") {
            throw new _TypeError("Unknown instance target field: " + _String(key));
          }
        }
        const name = "name" in targetSpec ? targetString(targetSpec.name, "name") : undefined;
        const handle = "handle" in targetSpec ? targetString(targetSpec.handle, "handle") : undefined;
        if (name && handle) throw new _TypeError("Specify only one of name and handle.");
        if (handle && (catalog.audience !== "model" || catalog.autoRemote || handle === "current")) {
          throw new _TypeError("Expected an opaque handle from the manual instance list.");
        }
        const resolvedName = name || (handle ? undefined : catalog.activeInstance);
        const isRemoteTarget = handle !== undefined ||
          (resolvedName !== catalog.activeInstance && !(catalog.audience === "model" && resolvedName === "current"));
        const resolvedWorkspace = "workspace" in targetSpec
          ? targetString(targetSpec.workspace, "workspace")
          : isRemoteTarget
            ? (catalog.audience === "native" && resolvedName
                ? (host.defaultWorkspace(resolvedName) || undefined)
                : undefined)
            : catalog.activeWorkspace;
        if (!resolvedName && !handle) {
          throw new _TypeError(
            "devshell.instance(target) requires \\"name\\" (or \\"handle\\" in model mode) when no active instance is bound."
          );
        }
        return createInstanceHandle({
          instance: resolvedName,
          handle,
          workspace: resolvedWorkspace,
        }, !resolvedWorkspace && !(catalog.audience === "model" && isRemoteTarget));
      };
      rootNamespaces.set(id, makeNamespaceProxy(obj, undefined, instanceFactory));
    } else if (obj.callable) {
      rootNamespaces.set(id, makeNamespaceProxy(obj, undefined, makeHandleFactory(obj, rootTarget)));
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
          return createInstanceHandle({ instance: rootTarget.instance, workspace: targetString(nextWorkspace, "workspace") });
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

  // Keep the serializer private and capture intrinsics before running guest code.
  const stringify = JSON.stringify;
  const finite = Number.isFinite;
  const prototypeOf = Object.getPrototypeOf;
  const plain = Object.prototype;
  const sameValue = Object.is;
  const keys = Object.keys;
  const serialize = (value) => stringify(value, function (key, item) {
    // JSON.stringify calls toJSON before its replacer, and silently skips hidden fields.
    const original = _ReflectGetOwnPropertyDescriptor(this, key);
    if (!original || !sameValue(original.value, item)) {
      throw new _TypeError("Code value contains a non-JSON conversion.");
    }
    const kind = typeof item;
    if (item === null || kind === "string" || kind === "boolean" || finite(item)) return item;
    if (kind === "object") {
      const array = _IsArray(item);
      const count = _ReflectOwnKeys(item).length;
      if (array && count === item.length + 1) return item;
      if (!array && (prototypeOf(item) === plain || prototypeOf(item) === null) && count === keys(item).length) return item;
    }
    throw new _TypeError("Code value contains a non-JSON value (" + kind + ").");
  });
  return serialize;
})();
`;
}
