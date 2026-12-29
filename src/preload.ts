import { appendFileSync, readFileSync } from "node:fs";
import Module from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promiseHooks } from "node:v8";
import { types } from "node:util";
import vm from "node:vm";
import { busiest, countAt, countExactly, describe, lineOfBlock, patchWalks, startCounting, takeCounts, toPath } from "./count.js";
import { guard, installGuard } from "./guard.js";

/**
 * Loaded into the project's own test run by `benchguard scan`. It records the
 * lists the tests pass to the project's functions, and after each test file
 * calls those functions again with longer lists, counting the steps.
 *
 * This file is loaded into every Node process the test command starts, so it
 * does nothing until Jest or a test file shows up.
 */

export interface Finding {
  line: string;
  code?: string;
  steps: number;
  size: number;
  input: string;
  fn: string;
}

/** One line of the results file. */
export type Row =
  | { finding: Finding }
  | { checked: string }
  | { skipped: string }
  | { unfinished: string }
  /** A test runner this could follow, or one it couldn't. */
  | { watching: true }
  | { unsupported: string };

const SIZES = [25, 50, 100, 200];
/** A line has to take this many steps at the largest size to be worth showing. */
const MIN_STEPS = 5000;
/** Calls to keep per function: this many with lists in the same places, and this many in all. */
const MAX_SAME_SHAPE = 3;
const MAX_SAMPLES = 12;
/** Calls to look at per function. Something called a million times would make the tests crawl. */
const MAX_LOOKS = 3000;
/** Skip calls whose data is bigger than this many values. Copying them would take longer than the tests. */
const MAX_COPIED = 20_000;
const CALL_TIMEOUT_MS = 1200;
/** Time to spend replaying per test file. */
const FILE_BUDGET_MS = Number(process.env.BENCHGUARD_FILE_BUDGET_MS ?? 10_000);
/** Most runners load every test file into one process and replay once at the end. */
const MAX_BUDGET_MS = 60_000;

const root = process.cwd();
const outFile = join(process.env.BENCHGUARD_SCAN_OUT ?? root, `${process.pid}.jsonl`);
const TEST_PATH = /(^|[\\/])((tests?|__tests__|__mocks__|specs?|e2e)[\\/]|tests?\.[cm]?[jt]sx?$)|[.\-_](test|spec)\.[cm]?[jt]sx?$/i;
const isOurs = (path: string) => path.startsWith(root) && !path.includes("node_modules");
const isTest = (path: string) => isOurs(path) && TEST_PATH.test(relative(root, path));
const isProjectCode = (path: string) => isOurs(path) && !isTest(path);

type Fn = (...args: unknown[]) => unknown;
type Realm = { Array: ArrayConstructor; Object: ObjectConstructor };
interface Recorded {
  fn: Fn;
  id: string;
  /** Module path and name, the same in every test file. */
  key: string;
  async: boolean;
  /** Belongs to a class, so a call can leave something behind for the next one. */
  method?: boolean;
  /** It ran on a long list at least once without failing. */
  ran?: boolean;
  looks: number;
  samples: Sample[];
}
interface Sample {
  self: unknown;
  /** Copies of the arguments. When there is a `shell`, the object's own fields come last. */
  inputs: unknown[];
  /** Builds an object like the one the method was called on, with these fields. */
  shell?: (fields: object) => object;
  /** The lists that can be grown: in the arguments, and in the object's fields. */
  lists: Path[];
  fields: Path[];
}

/** Calls already kept per function and shape. Shared by every test file in this process, so each isn't replayed 20 times. */
const kept = new Map<string, number>();

// --- recording ---

const isPlain = (x: unknown): x is Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  // Jest gives each test file its own Object, so compare shapes, not identity.
  const proto = Object.getPrototypeOf(x);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

let copied = 0;
class TooBig extends Error {}

function copy(x: unknown, realm: Realm, depth = 0): unknown {
  if (depth > 6) return x;
  if (++copied > MAX_COPIED) throw new TooBig();
  if (Array.isArray(x)) return realm.Array.from(x.slice(0, 200), (y) => copy(y, realm, depth + 1));
  if (!isPlain(x)) return x;
  const out: Record<string, unknown> = new realm.Object() as Record<string, unknown>;
  for (const [k, v] of Object.entries(x).slice(0, 200)) out[k] = copy(v, realm, depth + 1);
  return out;
}

type Path = (string | number)[];

/** Where the non-empty lists are, up to three levels deep: ["0", "appointments"] is args[0].appointments. */
function listsIn(x: unknown, at: Path = []): Path[] {
  const found: Path[] = at.length && Array.isArray(x) && x.length ? [at] : [];
  if (at.length > 3) return found;
  const keys = Array.isArray(x) ? (at.length ? [0] : [...x.keys()]) : isPlain(x) ? Object.keys(x).slice(0, 30) : [];
  for (const k of keys) found.push(...listsIn((x as Record<string | number, unknown>)[k], [...at, k]));
  return found;
}

/** Objects whose data isn't in their fields, so a copy of the fields wouldn't work. */
const isSealed = (x: object): boolean => {
  if (Array.isArray(x) || types.isMap(x) || types.isSet(x) || types.isDate(x) || types.isPromise(x) || ArrayBuffer.isView(x)) return true;
  for (let p = Object.getPrototypeOf(x); p; p = Object.getPrototypeOf(p)) {
    const c = Object.hasOwn(p, "constructor") ? p.constructor : undefined;
    if (typeof c === "function" && /#[\w$]|__classPrivateField|WeakMap/.test(Function.prototype.toString.call(c))) return true;
  }
  return false;
};

/** The arguments, plus the object's own fields when it can be copied. */
function inputsOf(entry: Recorded, self: unknown, args: unknown[]): Omit<Sample, "self"> {
  const lists = listsIn(args);
  if (!entry.method || !self || typeof self !== "object" || isSealed(self)) return { inputs: args, lists, fields: [] };
  const proto = Object.getPrototypeOf(self);
  const fields: Record<string, unknown> = {};
  const hidden: PropertyDescriptorMap = {};
  for (const key of Reflect.ownKeys(self)) {
    const d = Object.getOwnPropertyDescriptor(self, key)!;
    if (typeof key === "string" && d.enumerable && "value" in d) fields[key] = d.value;
    else (hidden as Record<PropertyKey, PropertyDescriptor>)[key] = d;
  }
  return {
    inputs: [...args, fields],
    shell: (values) => Object.create(proto, { ...hidden, ...Object.getOwnPropertyDescriptors(values) }),
    lists,
    // Only lists the object holds itself. Those further down are mostly settings, which don't grow.
    fields: Object.keys(fields).filter((k) => Array.isArray(fields[k]) && (fields[k] as unknown[]).length).map((k) => [args.length, k]),
  };
}

/** True while a recorded function is running, so only the outermost call pays for watching promises. */
let watching = false;
let replaying = false;

function record(entry: Recorded, realm: Realm, self: unknown, args: unknown[]): unknown {
  if (replaying || entry.async || entry.samples.length >= MAX_SAMPLES || args.length > 6 || entry.looks++ >= MAX_LOOKS) return Reflect.apply(entry.fn, self, args);
  const found = inputsOf(entry, self, args);
  const growable = [...found.lists, ...found.fields];
  const shape = `${entry.key} ${growable.map((p) => p.join(".")).join()}`;
  const same = kept.get(shape) ?? 0;
  if (!growable.length || same >= MAX_SAME_SHAPE) return Reflect.apply(entry.fn, self, args);
  kept.set(shape, same + 1);
  let sample: Sample;
  try {
    copied = 0;
    sample = { ...found, self, inputs: found.inputs.map((x) => copy(x, realm)) };
  } catch (e) {
    if (!(e instanceof TooBig)) throw e;
    return Reflect.apply(entry.fn, self, args);
  }
  if (watching) {
    entry.samples.push(sample);
    return Reflect.apply(entry.fn, self, args);
  }
  watching = true;
  // Anything that touches a promise could carry on after the replay, when nothing is blocked any more.
  const stop = promiseHooks.onInit(() => { entry.async = true; }) as unknown as () => void;
  try {
    return Reflect.apply(entry.fn, self, args);
  } finally {
    stop();
    watching = false;
    if (!entry.async) entry.samples.push(sample);
  }
}

// --- replaying ---

/** Ways to make a copied text different from the others, because code often expects a certain format. */
const RENAME: ((s: string, i: number) => string)[] = [
  (s, i) => s + i,
  (s, i) => i + s,
  (s, i) => s.replace(/[A-Za-z0-9]+/, (m) => m + i),
];

/** Without text in a list, every way of varying it comes out the same. */
const hasText = (x: unknown, depth = 0): boolean =>
  typeof x === "string" ||
  (depth < 3 && ((Array.isArray(x) && x.some((y) => hasText(y, depth + 1))) || (isPlain(x) && Object.values(x).some((y) => hasText(y, depth + 1)))));
const at = (inputs: unknown[], path: Path) => path.reduce((x: unknown, k) => (x as Record<string | number, unknown>)[k], inputs);

function vary(x: unknown, i: number, how: number, realm: Realm, depth = 0): unknown {
  if (typeof x === "string") return RENAME[how](x, i);
  if (typeof x === "number") return i;
  if (depth >= 2) return x;
  if (Array.isArray(x)) return realm.Array.from(x, (y) => vary(y, i, how, realm, depth + 1));
  if (!isPlain(x)) return x;
  const out = new realm.Object() as Record<string, unknown>;
  for (const [k, v] of Object.entries(x)) out[k] = vary(v, i, how, realm, depth + 1);
  return out;
}

/** A fresh `this` and arguments, with these lists grown to n items. */
function grownCall(sample: Sample, lists: Path[], n: number, how: number, realm: Realm): { self: unknown; args: unknown[] } {
  copied = 0;
  const out = sample.inputs.map((x) => copy(x, realm));
  for (const path of lists) {
    let owner = out as unknown as Record<string | number, unknown>;
    for (const k of path.slice(0, -1)) owner = owner[k] as Record<string | number, unknown>;
    const key = path[path.length - 1];
    const list = owner[key] as unknown[];
    owner[key] = realm.Array.from({ length: n }, (_, i) => vary(list[i % list.length], i, how, realm));
  }
  if (!sample.shell) return { self: sample.self, args: out };
  return { self: sample.shell(out.pop() as object), args: out };
}

/** Reading the counters is by far the slowest part of a replay, and also resets them. True when there's something to reset. */
let counted = true;
function readCounts(): ReturnType<typeof takeCounts> {
  counted = false;
  return takeCounts();
}

/** Call it once, with everything blocked and a time limit. False if it threw or ran too long. */
function call(fn: Fn, { self, args }: { self: unknown; args: unknown[] }): boolean {
  if (counted) readCounts();
  counted = true;
  const g = globalThis as { __benchguardCall?: () => unknown };
  g.__benchguardCall = () => Reflect.apply(fn, self, args);
  replaying = true;
  try {
    guard(() => vm.runInThisContext("globalThis.__benchguardCall()", { timeout: CALL_TIMEOUT_MS }));
    return true;
  } catch {
    return false;
  } finally {
    replaying = false;
    delete g.__benchguardCall;
  }
}

/** Quadratic or worse over the last two doublings. Smaller sizes are mostly fixed costs. */
const isSteep = (steps: number[]) =>
  steps[3] >= MIN_STEPS && Math.log2(steps[2] / steps[1]) >= 1.6 && Math.log2(steps[3] / steps[2]) >= 1.7;

function replay(entry: Recorded, sample: Sample, lists: Path[], how: number, realm: Realm): Finding | undefined {
  const runs: { scripts: ReturnType<typeof takeCounts>; walked: number }[] = [];
  // Biggest first: most code is cheap even then, and needs no second look. The exception is an object that
  // can't be copied: what a big call leaves behind in it would make the small ones look slow and hide the growth.
  const shared = entry.method && !sample.shell;
  for (const n of shared ? SIZES : [...SIZES].reverse()) {
    const input = grownCall(sample, lists, n, how, realm);
    let walked = 0;
    let started = false;
    const stop = promiseHooks.onInit(() => { started = true; }) as unknown as () => void;
    const undo = patchWalks(realm.Array.prototype, (steps) => { walked += steps; });
    const ok = call(entry.fn, input);
    undo();
    stop();
    if (started) entry.async = true;
    if (!ok || started) return;
    entry.ran = true;
    const scripts = readCounts().filter((s) => isProjectCode(toPath(s.url)));
    if (n === SIZES[3] && walked < MIN_STEPS && (busiest(scripts)?.count ?? 0) < MIN_STEPS) return;
    if (shared) runs.push({ scripts, walked });
    else runs.unshift({ scripts, walked });
  }
  const block = busiest(runs[3].scripts);
  const steps = runs.map((r) => (block ? countAt(r.scripts, block) : 0));
  const walked = runs.map((r) => r.walked);
  let where = "";
  let total = 0;
  if (block && isSteep(steps)) {
    where = lineOfBlock(block);
    total = steps[3];
  } else if (isSteep(walked)) {
    const sites = new Map<string, number>();
    const undo = patchWalks(realm.Array.prototype, (n, caller) => {
      const at = caller();
      sites.set(at, (sites.get(at) ?? 0) + n);
    });
    call(entry.fn, grownCall(sample, lists, SIZES[3], how, realm));
    undo();
    [where, total] = [...sites].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    if (!isProjectCode(where.replace(/:\d+$/, "")) || total < MIN_STEPS) return;
  }
  const { line, code } = describe(where);
  if (!line) return;
  return { line, code, steps: total, size: SIZES[3], input: lists.map((p) => label(entry.fn, p, sample)).join(" and "), fn: entry.id };
}

/** "doctor.appointments", using the function's own parameter names when they're simple. */
function label(fn: Fn, [index, ...rest]: Path, sample: Sample): string {
  const source = Function.prototype.toString.call(fn);
  const params = /^(?:function\b)?\s*[\w$]*\s*\(([^()]*)\)|^([\w$]+)\s*=>/.exec(source);
  const name = (params?.[1] ?? params?.[2] ?? "").split(",")[Number(index)]?.split("=")[0].trim();
  const isField = sample.shell && index === sample.inputs.length - 1;
  const start = isField ? "this" : name && /^[\w$]+$/.test(name) ? name : `argument ${Number(index) + 1}`;
  return start + rest.map((k) => (typeof k === "number" ? "[]" : `.${k}`)).join("");
}

const write = (row: Row) => appendFileSync(outFile, JSON.stringify(row) + "\n");

function replayAll(entries: Recorded[], realm: Realm, budget = FILE_BUDGET_MS): void {
  // Only now, so the tests themselves run at full speed.
  countExactly(true);
  counted = true;
  try {
    replayEach(entries, realm, budget);
  } finally {
    countExactly(false);
  }
}

function replayEach(entries: Recorded[], realm: Realm, budget: number): void {
  const deadline = Date.now() + budget;
  const late = new Set<Recorded>();
  const found = new Set<string>();
  // One call per function, then a second one each, so a slow function can't use up everyone's time.
  for (let round = 0; round < MAX_SAMPLES; round++)
    for (const entry of entries) {
      const sample = entry.samples[round];
      if (!sample) continue;
      const { lists, fields } = sample;
      // Each list on its own, then all of them together: comparing two lists is only slow when both are long.
      const choices = lists.map((p) => [p]);
      const outer = lists.filter((p) => !lists.some((q) => q !== p && q.length < p.length && q.every((k, i) => k === p[i])));
      if (outer.length > 1) choices.push(outer);
      choices.push(...fields.map((p) => [p]));
      if (outer.length) choices.push(...fields.map((p) => [...outer, p]));
      for (const choice of choices)
        for (let how = 0; how < (choice.some((p) => hasText(at(sample.inputs, p))) ? RENAME.length : 1); how++) {
          if (entry.async) continue;
          if (Date.now() >= deadline) {
            late.add(entry);
            continue;
          }
          const finding = replay(entry, sample, choice, how, realm);
          if (!finding) continue;
          if (!found.has(finding.line)) write({ finding });
          found.add(finding.line);
          break;
        }
    }
  for (const entry of entries)
    if (late.has(entry) && !entry.async) write({ unfinished: entry.id });
    else if (entry.async || (entry.samples.length && !entry.ran)) write({ skipped: entry.id });
    else if (entry.samples.length) write({ checked: entry.id });
}

// --- wrapping the project's functions ---

type Known = Map<Fn, { entry: Recorded; wrapped: Fn }>;

/** Plain functions only. Classes, mocks, and functions carrying properties (an Express app, a model) are left alone. */
const isWrappable = (f: unknown): f is Fn =>
  typeof f === "function" &&
  Object.keys(f).length === 0 &&
  Object.keys(f.prototype ?? {}).length === 0 &&
  !/^class\b/.test(Function.prototype.toString.call(f));

/** What packages and Node itself export. A project that passes on a library's class shouldn't get the library changed. */
const foreign = new WeakSet<object>();
function noteForeign(exports: unknown): void {
  if (!exports || (typeof exports !== "object" && typeof exports !== "function")) return;
  if (foreign.has(exports) || types.isProxy(exports)) return;
  foreign.add(exports);
  for (const d of Object.values(Object.getOwnPropertyDescriptors(exports))) if (typeof d.value === "function") foreign.add(d.value);
}

type Class = { new (): object; prototype: object; name: string };
const methodsOf = (owner: object) =>
  Object.entries(Object.getOwnPropertyDescriptors(owner)).filter(([key, d]) => key !== "constructor" && d.writable && typeof d.value === "function");

/** The project's own classes, including the older kind: a function with methods on its prototype. */
function isClass(f: unknown): f is Class {
  if (typeof f !== "function" || foreign.has(f) || types.isProxy(f) || "_isMockFunction" in f || !f.prototype) return false;
  const source = Function.prototype.toString.call(f);
  if (source.includes("[native code]")) return false;
  // A function that inherits from something is usually built by a library, like a Mongoose model.
  const top = Object.getPrototypeOf(Object.getPrototypeOf(Object.getPrototypeOf(f)) ?? {});
  return /^class\b/.test(source) || (methodsOf(f.prototype).length > 0 && top === null);
}

/** Is this class written in this file? Goes by name, because TypeScript and Babel change the code itself. */
function isWrittenIn(path: string, c: Class): boolean {
  if (!/^[\w$]+$/.test(c.name)) return false;
  // Jest passes the path as the test wrote it, usually without an extension.
  for (const end of ["", ".js", ".ts", ".jsx", ".tsx", ".cjs", ".mjs", "/index.js", "/index.ts"])
    try {
      return new RegExp(String.raw`\b(?:class|function)\s+${c.name.replaceAll("$", "\\$")}(?![\w$])`).test(readFileSync(path + end, "utf8"));
    } catch {
      // Not this one.
    }
  return false;
}

/** Make what a module exports record its calls. `name` is for a module that is a single function. */
function wrapExports(exports: unknown, path: string, name: string, known: Known, realm: Realm): unknown {
  try {
    return wrapAll(exports, path, name, known, realm);
  } catch (e) {
    // Whatever a module exports, looking at it must never fail the project's tests.
    if (process.env.BENCHGUARD_DEBUG) console.error(e);
    return exports;
  }
}

function wrapAll(exports: unknown, path: string, name: string, known: Known, realm: Realm): unknown {
  const wrap = (fn: Fn, id: string, method = false): Fn => {
    const seen = known.get(fn);
    if (seen) return seen.wrapped;
    const entry: Recorded = { fn, id, key: `${path}#${id}`, async: false, method, looks: 0, samples: [] };
    const wrapped = new Proxy(fn, { apply: (_, self, args) => record(entry, realm, self, args) });
    known.set(fn, { entry, wrapped });
    known.set(wrapped, { entry, wrapped });
    return wrapped;
  };
  // On the class itself, so `new`, `instanceof` and subclasses all keep working.
  const wrapClass = (c: Class, id: string) => {
    for (const owner of [c.prototype, c])
      for (const [key, d] of methodsOf(owner))
        if (!isClass(d.value)) (owner as Record<string, unknown>)[key] = wrap(d.value, `${c.name || id}.${key}`, true);
  };
  if (isWrappable(exports)) return wrap(exports, exports.name || name);
  if (isClass(exports)) wrapClass(exports, name);
  if (!exports || typeof exports !== "object") return exports;
  const made = Object.getPrototypeOf(exports)?.constructor;
  // module.exports = new Service(). An object made by a library could come from a class the library doesn't export.
  if (isClass(made) && isWrittenIn(path, made)) wrapClass(made, name);
  for (const d of Object.values(Object.getOwnPropertyDescriptors(exports))) if (isClass(d.value)) wrapClass(d.value, name);
  if (types.isModuleNamespaceObject(exports)) {
    // require() of an ES module. Its exports can't be replaced, so hand out a view of them.
    const module = exports as Record<string, unknown>;
    const view = Object.create(null) as object;
    for (const key of Object.keys(module))
      Object.defineProperty(view, key, {
        enumerable: true,
        get: () => (isWrappable(module[key]) ? wrap(module[key], key === "default" ? module[key].name || name : key) : module[key]),
      });
    return view;
  }
  // Replaced on the module's own exports, so everyone sees the same function and spies still work.
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(exports)))
    if (d.writable && isWrappable(d.value))
      (exports as Record<string, unknown>)[key] = wrap(d.value, key === "default" ? d.value.name || name : key);
  return exports;
}

const entriesOf = (known: Known) => [...new Set([...known.values()].map((k) => k.entry))];

// --- Jest ---

interface JestRuntime {
  requireModuleOrMock(from: string, name: string): unknown;
  teardown?(): void;
  _environment: { global: Realm; teardown(): Promise<void> };
  __benchguard?: Known;
}

function hookJest(proto: JestRuntime, old: boolean): void {
  const load = proto.requireModuleOrMock;
  const teardown = proto.teardown;
  const finish = (runtime: JestRuntime) => {
    try {
      replayAll(entriesOf(runtime.__benchguard ?? new Map()), runtime._environment.global);
    } catch (e) {
      if (process.env.BENCHGUARD_DEBUG) console.error(e);
    }
  };
  proto.requireModuleOrMock = function (from, name) {
    const exports = load.call(this, from, name);
    const path = resolve(dirname(from), name);
    if (!/^[./]/.test(name) || !isProjectCode(path)) {
      noteForeign(exports);
      return exports;
    }
    if (old && !this.__benchguard) {
      // Jest 26 and older take the test file's globals away before the runtime hears about it.
      const env = this._environment;
      const end = env.teardown;
      env.teardown = () => {
        finish(this);
        return end.call(env);
      };
    }
    return wrapExports(exports, path, name, (this.__benchguard ??= new Map()), this._environment.global);
  };
  if (old) return;
  proto.teardown = function () {
    finish(this);
    return teardown?.call(this);
  };
}

// --- runners that load tests the normal way: Mocha, Jasmine, tape, AVA, node --test ---

const known: Known = new Map();
const testFiles = new Set<string>();
let jest = false;

function sawTest(path: string): void {
  // The same file comes past more than once: when it's looked up, and again when it's loaded.
  if (jest || testFiles.has(path)) return;
  testFiles.add(path);
  if (testFiles.size > 1) return;
  // Before any project code loads. See startCounting() for what goes wrong otherwise.
  startCounting();
  installGuard();
  write({ watching: true });
  // When the process ends, so nothing the replay starts can carry on after it.
  process.on("exit", () => {
    const { log, info, warn, error, debug } = console;
    const quiet = () => {};
    Object.assign(console, { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet });
    try {
      replayAll(entriesOf(known), globalThis, Math.min(MAX_BUDGET_MS, testFiles.size * FILE_BUDGET_MS));
    } catch (e) {
      if (process.env.BENCHGUARD_DEBUG) error(e);
    } finally {
      // Some runners, tape for one, print their summary after this.
      Object.assign(console, { log, info, warn, error, debug });
    }
  });
}

const loader = Module as unknown as {
  _load(request: string, parent: unknown, isMain?: boolean): unknown;
  _resolveFilename(request: string, parent: unknown, isMain?: boolean): string;
  registerHooks?(hooks: object): void;
};
const load = loader._load;
loader._load = function (request, parent, isMain) {
  if (jest) return load.call(this, request, parent, isMain);
  let path = "";
  if (isMain || testFiles.size || isAbsolute(request)) {
    try {
      path = Module.isBuiltin(request) ? "" : loader._resolveFilename(request, parent, isMain);
    } catch {
      // The real load below reports it.
    }
  }
  if (path && isTest(path)) sawTest(path);
  const exports = load.call(this, request, parent, isMain);
  if (testFiles.size && isProjectCode(path) && !path.endsWith(".json"))
    return wrapExports(exports, path, basename(path).replace(/\.\w+$/, ""), known, globalThis);
  if (testFiles.size && !isOurs(path)) noteForeign(exports);
  if (/jest-runtime/.test(request)) {
    const m = exports as { default?: { prototype?: JestRuntime }; prototype?: JestRuntime } | undefined;
    const proto = m?.default?.prototype ?? m?.prototype;
    if (proto) {
      jest = true;
      if (typeof proto.requireModuleOrMock === "function") {
        startCounting();
        installGuard();
        hookJest(proto, !m?.default);
        write({ watching: true });
      } else write({ unsupported: "this version of Jest" });
    }
  }
  return exports;
};

/**
 * ES modules can't be changed once loaded, so a test that imports one gets a
 * stand-in that passes everything through and wraps the functions. The real
 * module still loads at the same point as before: a test may import something
 * that picks the test database first.
 */
const TAG = "?benchguard";
const WRAP = "__benchguardWrap";
const NAME = String.raw`[\p{ID_Start}$_][\p{ID_Continue}$]*`;
const importers = new Map<string, Set<string>>();

/** Names a file seems to export, or import in braces. Wrong guesses are harmless: the rest passes through untouched. */
function namesIn(path: string): string[] {
  const source = readFileSync(path, "utf8");
  const names = [...source.matchAll(new RegExp(String.raw`\bexport\s+(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s+(${NAME})`, "gu"))].map((m) => m[1]);
  for (const [, , inside] of source.matchAll(/\b(import|export)\b[^{}"';]*\{([^}]*)\}/g))
    for (const part of inside.split(",")) {
      const [from, to] = part.trim().split(/\s+as\s+/);
      for (const name of [from, to]) if (name && new RegExp(`^${NAME}$`, "u").test(name)) names.push(name);
    }
  return names;
}

/** A variable other than a function can change later, and the stand-in would keep showing its old value. */
const changes = (source: string, name: string) =>
  new RegExp(String.raw`\b(?:let|var)\s+${name.replaceAll("$", "\\$")}(?![\p{ID_Continue}$])(?!\s*=\s*(?:async\b|function\b|\(|[\w$]+\s*=>))`, "u").test(source);

loader.registerHooks?.({
  resolve(request: string, context: { parentURL?: string; conditions?: string[] }, next: Function) {
    const found = next(request, context) as { url: string };
    if (jest || !found.url.startsWith("file:")) return found;
    const path = toPath(found.url);
    if (isTest(path)) sawTest(path);
    const parent = context.parentURL?.startsWith("file:") ? toPath(context.parentURL) : "";
    if (!isTest(parent) || context.conditions?.includes("require")) return found;
    if (!isProjectCode(path) || !/\.[cm]?[jt]sx?$/.test(path) || found.url.includes("?")) return found;
    importers.set(path, (importers.get(path) ?? new Set()).add(parent));
    return { url: found.url + TAG, format: "module", shortCircuit: true };
  },
  load(url: string, context: object, next: Function) {
    if (!url.endsWith(TAG)) return next(url, context);
    const real = JSON.stringify(url.slice(0, -TAG.length));
    const path = toPath(url);
    const code = readFileSync(path, "utf8");
    const names = [...new Set([path, ...(importers.get(path) ?? [])].flatMap(namesIn))].filter(
      (n) => n !== "default" && !changes(code, n),
    );
    const source = [
      `export * from ${real};`,
      `import * as real from ${real};`,
      `const wrap = (name) => globalThis.${WRAP}(${JSON.stringify(path)}, name, real[name]);`,
      `export default wrap("default");`,
      ...names.map((n, i) => `const v${i} = wrap(${JSON.stringify(n)}); export { v${i} as ${n} };`),
    ].join("\n");
    return { source, format: "module", shortCircuit: true };
  },
});
(globalThis as Record<string, unknown>)[WRAP] = (path: string, name: string, value: unknown) =>
  wrapExports(value, path, name === "default" ? basename(path).replace(/\.\w+$/, "") : name, known, globalThis);
