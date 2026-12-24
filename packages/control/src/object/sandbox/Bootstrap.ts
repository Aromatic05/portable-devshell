import type { CodeObjectDescriptor } from "../Api.js";
import { formatMethodSignature } from "../schema/Emit.js";

interface CodeBootstrapMethodInfo {
    readonly name: string;
    readonly requiresWorkspace: boolean;
    readonly signature: string;
}

export interface CodeBootstrapCatalog {
    readonly activeInstance?: string;
    readonly activeWorkspace?: string;
    readonly audience: "model" | "native";
    readonly autoRemote?: boolean;
    readonly objects: readonly {
        readonly callable: boolean;
        readonly handleMethods?: readonly CodeBootstrapMethodInfo[];
        readonly id: string;
        readonly methods: readonly CodeBootstrapMethodInfo[];
        readonly requiresWorkspace: boolean;
        readonly scopeLevel: "control" | "instance";
        readonly summary: string;
    }[];
}

export function buildBootstrapCatalog(options: {
    activeInstance?: string;
    activeWorkspace?: string;
    audience: "model" | "native";
    autoRemote?: boolean;
    objects: readonly CodeObjectDescriptor[];
}): CodeBootstrapCatalog {
    return {
        ...(options.activeInstance === undefined ? {} : { activeInstance: options.activeInstance }),
        ...(options.activeWorkspace === undefined
            ? {}
            : { activeWorkspace: options.activeWorkspace }),
        audience: options.audience,
        ...(options.autoRemote === true ? { autoRemote: true } : {}),
        objects: options.objects.map((object) => {
            const objReqWs = object.requiresWorkspace !== false;
            const mapMethods = (
                methods: CodeObjectDescriptor["methods"],
                prefix?: string,
            ): CodeBootstrapMethodInfo[] =>
                methods.map((method) => ({
                    name: method.name,
                    requiresWorkspace: method.requiresWorkspace ?? objReqWs,
                    signature: formatMethodSignature(method, prefix),
                }));
            return {
                callable: object.callable === true,
                ...(object.handleMethods === undefined
                    ? {}
                    : { handleMethods: mapMethods(object.handleMethods) }),
                id: object.id,
                methods: mapMethods(object.methods, `devshell.${object.id}`),
                requiresWorkspace: objReqWs,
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
    return `
(() => {
  const host = globalThis.__devshell_host__;
  delete globalThis.__devshell_host__;
  const _ArrayFrom = Array.from, _Error = Error, _IsArray = Array.isArray, _Map = Map;
  const _parse = JSON.parse, _Number = Number, _ObjectFreeze = Object.freeze, _Proxy = Proxy;
  const _getOwnDesc = Reflect.getOwnPropertyDescriptor, _ownKeys = Reflect.ownKeys;
  const _Set = Set, _String = String, _TypeError = TypeError;
  const stringify = JSON.stringify, finite = Number.isFinite;
  const prototypeOf = Object.getPrototypeOf, plain = Object.prototype;
  const sameValue = Object.is, keys = Object.keys;
  const catalog = ${JSON.stringify(catalog)};

  const serialize = (value) => stringify(value, function (key, item) {
    const original = _getOwnDesc(this, key);
    if (!original || !sameValue(original.value, item)) {
      throw new _TypeError("Code value contains a non-JSON conversion.");
    }
    const kind = typeof item;
    if (item === null || kind === "string" || kind === "boolean" || finite(item)) return item;
    if (kind === "object") {
      const arr = _IsArray(item);
      const count = _ownKeys(item).length;
      if (arr && count === item.length + 1) return item;
      if (!arr && (prototypeOf(item) === plain || prototypeOf(item) === null) && count === keys(item).length) return item;
    }
    throw new _TypeError("Code value contains a non-JSON value (" + kind + ").");
  });

  const makeProxy = (base, tag, exposedKeys, onGet) => new _Proxy(base, {
    get(_t, prop) {
      if (prop === Symbol.toStringTag) return tag;
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return onGet(prop);
    },
    ownKeys: (t) => _ArrayFrom(new _Set([..._ownKeys(t), ...exposedKeys])),
    getOwnPropertyDescriptor: (t, prop) =>
      _getOwnDesc(t, prop) ??
      (typeof prop === "string" && exposedKeys.includes(prop) ? { configurable: true, enumerable: true } : undefined),
  });

  const formatSigs = (list) =>
    !list || list.length === 0 ? "  (no methods)" : list.map((m) => "  " + m.signature).join("\\n");

  const targetString = (value, field) => {
    if (typeof value !== "string" || !value.trim() || value.includes("\\0")) {
      throw new _TypeError(field + " must be a non-empty string.");
    }
    return value;
  };

  const targetFields = (target) => {
    const instance = target && (target.handle || target.instance);
    const workspace = target && target.workspace;
    return { ...(instance === undefined ? {} : { instance }), ...(workspace === undefined ? {} : { workspace }) };
  };

  const assertBoundTarget = (obj, target, label, methodInfo) => {
    if (obj.scopeLevel !== "instance") return;
    const hasTarget = target && (target.instance || target.handle);
    const reqWs = methodInfo !== undefined ? methodInfo.requiresWorkspace !== false : obj.requiresWorkspace !== false;
    const needsWs = reqWs && !(catalog.audience === "model" && (catalog.autoRemote || target.handle));
    if (!hasTarget || (needsWs && !target.workspace)) {
      throw new _Error(
        "No active instance/workspace is bound for " + label +
        '. Pass --instance and --workspace to "devshell code", or use devshell.instance({ name, workspace }).'
      );
    }
  };

  const makeHandleFactory = (obj, boundTarget) => {
    const typed = _IsArray(obj.handleMethods);
    const methodMap = typed ? new _Map(obj.handleMethods.map((m) => [m.name, m])) : undefined;
    const handleKeys = typed ? _ArrayFrom(new _Set([...obj.handleMethods.map((m) => m.name), "help"])) : ["help", "tools"];
    return (target) => {
      if (target === null) throw new _TypeError("Handle target must not be null.");
      const openReq = serialize({ objectId: obj.id, target: target === undefined ? {} : target, ...targetFields(boundTarget) });
      let openedPromise, openedId;
      const ensureOpen = (methodInfo, label) => {
        if (openedPromise === undefined) {
          assertBoundTarget(obj, boundTarget, label || ("devshell." + obj.id + "()"), methodInfo);
          openedPromise = host.openHandle(openReq);
        }
        return openedPromise;
      };
      return makeProxy({}, "DevShellHandle(" + obj.id + ")", handleKeys, (prop) => {
        if (typed && !methodMap.has(prop)) {
          if (prop === "help") {
            return (filter) => host.help(obj.id, filter, boundTarget && (boundTarget.handle || boundTarget.instance), openedId);
          }
          throw new _TypeError(
            "Unknown method on devshell." + obj.id + "(...) handle: " + _String(prop) +
            "\\nAvailable handle methods:\\n" + formatSigs(obj.handleMethods)
          );
        }
        return async (input) => {
          const methodInfo = methodMap ? methodMap.get(prop) : undefined;
          const label = "devshell." + obj.id + "(...)." + _String(prop) + "()";
          if (methodInfo !== undefined) assertBoundTarget(obj, boundTarget, label, methodInfo);
          const req = serialize({ objectId: obj.id, method: _String(prop), input: input === undefined ? {} : input });
          openedId = await ensureOpen(methodInfo, label);
          return await host.invokeHandle(req, openedId);
        };
      });
    };
  };

  const makeNamespaceProxy = (obj, target, callableFn) => {
    const methodMap = new _Map(obj.methods.map((m) => [m.name, m]));
    return makeProxy(callableFn || {}, "DevShellNamespace(" + obj.id + ")", [...obj.methods.map((m) => m.name), "help"], (prop) => {
      if (prop === "help") return (filter) => host.help(obj.id, filter, target && (target.handle || target.instance));
      if (methodMap.has(prop)) {
        return (input) => {
          assertBoundTarget(obj, target, "devshell." + obj.id + "." + prop + "()", methodMap.get(prop));
          return host.invoke(serialize({ objectId: obj.id, method: prop, input: input === undefined ? {} : input, ...targetFields(target) }));
        };
      }
      throw new _TypeError(
        "Unknown method: devshell." + obj.id + "." + _String(prop) +
        "\\nAvailable on devshell." + obj.id + ":\\n" + formatSigs(obj.methods)
      );
    });
  };

  const makeScopeProxy = (tag, target, namespaces, isRoot) => {
    const extra = isRoot ? ["name", "workspace", "withWorkspace", "ready", "help"] : ["name", "workspace", "withWorkspace", "ready"];
    const exposed = [...namespaces.keys(), ...extra];
    return makeProxy({}, tag, exposed, (prop) => {
      if (prop === "name") return target.handle || target.instance || "";
      if (prop === "workspace") return target.workspace || "";
      if (prop === "withWorkspace") {
        return (nextWs) => {
          if (isRoot && !target.instance) {
            throw new _Error("No active instance is bound; use devshell.instance({ name, workspace }).");
          }
          return createInstanceHandle({ ...target, workspace: targetString(nextWs, "workspace") });
        };
      }
      if (prop === "ready") return () => host.ready(serialize({ instance: target.handle || target.instance, workspace: target.workspace }));
      if (isRoot && prop === "help") {
        return (t, opts) => host.help(t, typeof opts === "object" && opts !== null && typeof opts.filter === "string" ? opts.filter : undefined);
      }
      if (namespaces.has(prop)) return namespaces.get(prop);
      throw new _TypeError(
        (isRoot ? "Unknown namespace on devshell: " : "Unknown property on InstanceHandle: ") + _String(prop) +
        "\\nAvailable: " + (isRoot ? [...namespaces.keys()].join(", ") + "\\nUse devshell.help() to inspect signatures." : exposed.join(", "))
      );
    });
  };

  function createInstanceHandle(target, requireWorkspace = false) {
    const bound = _ObjectFreeze({ instance: target.instance, handle: target.handle, workspace: target.workspace });
    const objects = _parse(host.instanceObjects(bound.handle || bound.instance));
    if (
      requireWorkspace &&
      !objects.some((o) =>
        o.requiresWorkspace === false ||
        o.methods.some((m) => m.requiresWorkspace === false) ||
        (_IsArray(o.handleMethods) && o.handleMethods.some((m) => m.requiresWorkspace === false))
      )
    ) {
      throw new _TypeError("devshell.instance(target) requires a non-empty workspace path.");
    }
    const namespaces = new _Map(objects.map((o) => [o.id, makeNamespaceProxy(o, bound, o.callable ? makeHandleFactory(o, bound) : undefined)]));
    return makeScopeProxy("DevShellInstanceHandle", bound, namespaces, false);
  }

  const rootTarget = { instance: catalog.activeInstance, workspace: catalog.activeWorkspace };
  const rootNamespaces = new _Map();
  for (const obj of catalog.objects) {
    if (obj.scopeLevel === "instance") {
      rootNamespaces.set(obj.id, makeNamespaceProxy(obj, rootTarget, obj.callable ? makeHandleFactory(obj, rootTarget) : undefined));
    } else if (obj.id === "instance") {
      const instanceFactory = (spec) => {
        const s = typeof spec === "string" && spec.length > 0 ? { name: spec } : spec;
        if (typeof s !== "object" || s === null || (prototypeOf(s) !== plain && prototypeOf(s) !== null)) {
          throw new _TypeError("devshell.instance(target) requires an instance name or object: { name?: string, handle?: string, workspace?: string }");
        }
        for (const k of _ownKeys(s)) {
          if (k !== "name" && k !== "handle" && k !== "workspace") throw new _TypeError("Unknown instance target field: " + _String(k));
        }
        const name = "name" in s ? targetString(s.name, "name") : undefined;
        const handle = "handle" in s ? targetString(s.handle, "handle") : undefined;
        if (name && handle) throw new _TypeError("Specify only one of name and handle.");
        if (handle && (catalog.audience !== "model" || catalog.autoRemote || handle === "current")) {
          throw new _TypeError("Expected an opaque handle from the manual instance list.");
        }
        const resolvedName = name || (handle ? undefined : catalog.activeInstance);
        const isRemote = handle !== undefined || (resolvedName !== catalog.activeInstance && !(catalog.audience === "model" && resolvedName === "current"));
        const resolvedWs = "workspace" in s
          ? targetString(s.workspace, "workspace")
          : isRemote
            ? (catalog.audience === "native" && resolvedName ? (host.defaultWorkspace(resolvedName) || undefined) : undefined)
            : catalog.activeWorkspace;
        if (!resolvedName && !handle) {
          throw new _TypeError('devshell.instance(target) requires "name" (or "handle" in model mode) when no active instance is bound.');
        }
        return createInstanceHandle({ instance: resolvedName, handle, workspace: resolvedWs }, !resolvedWs && !(catalog.audience === "model" && isRemote));
      };
      rootNamespaces.set(obj.id, makeNamespaceProxy(obj, undefined, instanceFactory));
    } else {
      rootNamespaces.set(obj.id, makeNamespaceProxy(obj, undefined, obj.callable ? makeHandleFactory(obj, rootTarget) : undefined));
    }
  }

  const MAX_LOG_CHARS = 16384;
  const MAX_ERR_CHARS = 8192;
  const formatSafe = (value, maxChars, maxDepth, seen = new _Set(), depth = 0) => {
    const kind = typeof value;
    if (value === null) return "null";
    if (kind === "string") return depth === 0 ? value.slice(0, maxChars) : stringify(value.slice(0, maxChars));
    if (kind === "number" || kind === "boolean" || kind === "undefined" || kind === "bigint") return _String(value);
    if (kind === "symbol") return _String(value);
    if (kind === "function") return "[Function]";
    if (seen.has(value)) return "[Circular]";
    if (depth >= maxDepth) return _IsArray(value) ? "[Array]" : "[Object]";
    seen.add(value);
    try {
      let out = _IsArray(value) ? "[" : "{";
      const limit = 32;
      if (_IsArray(value)) {
        const len = Math.min(value.length, limit);
        for (let i = 0; i < len; i++) {
          if (i > 0) out += ", ";
          const desc = _getOwnDesc(value, i);
          out += desc && "value" in desc ? formatSafe(desc.value, maxChars - out.length, maxDepth, seen, depth + 1) : "[Getter]";
          if (out.length >= maxChars) return out.slice(0, maxChars) + "...";
        }
        if (value.length > limit) out += ", ... " + (value.length - limit) + " more";
        return out + "]";
      }
      const own = keys(value);
      const len = Math.min(own.length, limit);
      for (let i = 0; i < len; i++) {
        if (i > 0) out += ", ";
        const k = own[i];
        const desc = _getOwnDesc(value, k);
        const rendered = desc && "value" in desc ? formatSafe(desc.value, maxChars - out.length, maxDepth, seen, depth + 1) : "[Getter]";
        out += k + ": " + rendered;
        if (out.length >= maxChars) return out.slice(0, maxChars) + "...";
      }
      if (own.length > limit) out += ", ... " + (own.length - limit) + " more";
      return out + "}";
    } finally {
      seen.delete(value);
    }
  };

  const formatError = (err) => {
    if (typeof err === "object" && err !== null) {
      const nDesc = _getOwnDesc(err, "name");
      const mDesc = _getOwnDesc(err, "message");
      const sDesc = _getOwnDesc(err, "stack");
      const proto = prototypeOf(err);
      const pNameDesc = proto && typeof proto === "object" ? _getOwnDesc(proto, "name") : undefined;
      const name = nDesc && typeof nDesc.value === "string"
        ? nDesc.value.slice(0, 128)
        : pNameDesc && typeof pNameDesc.value === "string"
          ? pNameDesc.value.slice(0, 128)
          : "Error";
      const message = mDesc && typeof mDesc.value === "string"
        ? mDesc.value.slice(0, MAX_ERR_CHARS)
        : formatSafe(err, MAX_ERR_CHARS, 4);
      const stack = sDesc && typeof sDesc.value === "string" && sDesc.value.trim().length > 0
        ? "\\n" + sDesc.value.trim().slice(0, MAX_ERR_CHARS)
        : "";
      return (name + ": " + message + stack).slice(0, MAX_ERR_CHARS);
    }
    return formatSafe(err, MAX_ERR_CHARS, 4);
  };

  const devshell = makeScopeProxy("DevShellRoot", rootTarget, rootNamespaces, true);
  let logsOpen = true;
  const log = (level) => (...args) => {
    if (!logsOpen) return;
    let out = "";
    for (let i = 0; i < args.length; i++) {
      if (i > 0) out += " ";
      const rem = MAX_LOG_CHARS - out.length;
      if (rem <= 0) { out += "..."; break; }
      out += formatSafe(args[i], rem, 6);
    }
    if (host.log(level, out) === false) logsOpen = false;
  };
  const consoleObj = _ObjectFreeze({ log: log("log"), info: log("info"), warn: log("warn"), error: log("error") });
  for (const [k, value] of [["devshell", devshell], ["console", consoleObj], ["sleep", (ms) => host.sleep(_Number(ms))]]) {
    Object.defineProperty(globalThis, k, { value, writable: false, enumerable: true, configurable: false });
  }
  return { formatError, serialize };
})();
`;
}
