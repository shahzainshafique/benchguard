import { createHash } from "node:crypto";
import { appendFileSync, closeSync, openSync, readFileSync } from "node:fs";
import Module from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promiseHooks } from "node:v8";
import { types } from "node:util";
import vm from "node:vm";
import { isMainThread, threadId } from "node:worker_threads";
import { busiest, countAt, countExactly, describe, lineOfCall, lineOfBlock, patchWalks, startCounting, takeCounts, toPath, viteGetters } from "./count.js";
import { guard, installGuard, onPromise } from "./guard.js";
import { TEST_PATH } from "./paths.js";

/**
 * Loaded into the project's own test run by `benchguard scan`. It records the
 * lists the tests pass to the project's functions, and after each test file
 * calls those functions again with longer lists, counting the steps.
 *
 * This file is loaded into every Node process the test command starts, so it
 * does nothing until Jest, Vitest or a test file shows up.
 */

export interface Finding {
  line: string;
  code?: string;
  steps: number;
  size: number;
  input: string;
  fn: string;
  /** Which function and which lists, written the same way in any copy of the project. */
  id: string;
  /** The project files that ran during this call. */
  files: string[];
}

/** One line of the results file. */
export type Row =
  | { finding: Finding }
  | { checked: string }
  | { skipped: string }
  | { unfinished: string }
  /** In the old version of the code: this function exists, and this is what the same call took there. */
  | { exists: string }
  | { was: string; slow: boolean; steps: number }
  /** A test runner this could follow, or one it couldn't. */
  | { watching: true; vitest?: true }
  | { unsupported: string };

const SIZES = [50, 100, 200];
/** A line has to take this many steps at the largest size to be worth showing. */
const MIN_STEPS = 5000;
/** How many calls to count in one go. */
const BATCH = 32;
/** A call that takes longer than this isn't worth finishing before it's known whether it grows. */
const QUICK_MS = 25;
/** Calls to keep with lists in the same places: per process, and in all of them together. */
const MAX_SAME_SHAPE = 3;
const MAX_SAME_SHAPE_TOGETHER = 12;
/** Calls to keep per function. */
const MAX_SAMPLES = 12;
/** Calls to look at per function. Something called a million times would make the tests crawl. */
const MAX_LOOKS = 3000;
/** Skip calls whose data is bigger than this many values. Copying them would take longer than the tests. */
const MAX_COPIED = 20_000;
const CALL_TIMEOUT_MS = 1200;
/** Time to spend replaying per test file. */
const FILE_BUDGET_MS = Number(process.env.BENCHGUARD_FILE_BUDGET_MS ?? 10_000);
/** Time to spend on a closer look at one function, so a slow one can't use up everyone's. */
const FUNCTION_BUDGET_MS = 1500;
/** Most runners load every test file into one process and replay once at the end. */
const MAX_BUDGET_MS = 60_000;

const root = process.cwd();
const outDir = process.env.BENCHGUARD_SCAN_OUT ?? root;
const outFile = join(outDir, `${process.pid}-${threadId}.jsonl`);
// Kept from before the tests can replace them or take them away.
const { Reflect } = globalThis;
const clock = performance.now.bind(performance);
const { now } = Date;
const runInThisContext = vm.runInThisContext;
/** The process that hands the test files out to others. */
const isVitestItself = isMainThread && /[\\/]vitest(\.mjs)?$/.test(process.argv[1] ?? "");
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
  /** The lists it ran out of time on. */
  slow: Path[][];
  /** Time spent looking at it closely, in ms. */
  spent: number;
  /** There was no time left for it. */
  late?: boolean;
  looks: number;
  samples: Sample[];
  /** Stop recording. It has seen enough, and watching a function that runs a million times makes the tests crawl. */
  unwatch(): void;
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

/** Set when this runs an old version of the code, to see how it did on calls that are slow in the new one. */
const watched = process.env.BENCHGUARD_SCAN_WATCH
  ? new Set(JSON.parse(readFileSync(process.env.BENCHGUARD_SCAN_WATCH, "utf8")) as string[])
  : undefined;
const existing = new Set<string>();

/** Calls kept so far per function and shape. */
const kept = new Map<string, number>();

/**
 * Keep this call? Some runners give every test file its own process, and most files call the same functions.
 * So the processes share a folder, and each kept call puts a file there that only one of them can create.
 */
function claim(shape: string): boolean {
  const mine = kept.get(shape) ?? 0;
  if (mine >= MAX_SAME_SHAPE) return false;
  const name = createHash("sha1").update(shape).digest("hex");
  for (let i = 0; i < MAX_SAME_SHAPE_TOGETHER; i++)
    try {
      closeSync(openSync(join(outDir, `${name}-${i}`), "wx"));
      kept.set(shape, mine + 1);
      return true;
    } catch {
      // Taken.
    }
  kept.set(shape, MAX_SAME_SHAPE);
  return false;
}
/** Functions and lists already reported by this process. */
const reported = new Set<string>();

// --- recording ---

const isPlain = (x: unknown): x is Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  // Jest gives each test file its own Object, so compare shapes, not identity.
  const proto = Object.getPrototypeOf(x);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

let copied = 0;
/** Too big to copy, or reading it would run the project's code, which a test may notice. */
class CantCopy extends Error {}

/** An object's own values, without calling getters or going through a Proxy. */
function valuesOf(x: object, keys: string[]): unknown[] {
  if (types.isProxy(x)) throw new CantCopy();
  return keys.map((k) => {
    const d = Object.getOwnPropertyDescriptor(x, k)!;
    if (d.get || d.set) throw new CantCopy();
    return d.value;
  });
}

function copy(x: unknown, realm: Realm, depth = 0): unknown {
  if (depth > 6) return x;
  if (++copied > MAX_COPIED || (typeof x === "object" && types.isProxy(x))) throw new CantCopy();
  if (Array.isArray(x)) return realm.Array.from(x.slice(0, 200), (y) => copy(y, realm, depth + 1));
  if (!isPlain(x)) return x;
  const out: Record<string, unknown> = new realm.Object() as Record<string, unknown>;
  const keys = Object.keys(x).slice(0, 200);
  valuesOf(x, keys).forEach((v, i) => { out[keys[i]] = copy(v, realm, depth + 1); });
  return out;
}

type Path = (string | number)[];

/** Where the non-empty lists are, up to three levels deep: ["0", "appointments"] is args[0].appointments. */
function listsIn(x: unknown, at: Path = []): Path[] {
  if (types.isProxy(x) && typeof x === "object") throw new CantCopy();
  const found: Path[] = at.length && Array.isArray(x) && x.length ? [at] : [];
  if (at.length > 3) return found;
  if (Array.isArray(x)) for (const k of at.length ? [0] : x.keys()) found.push(...listsIn(x[k], [...at, k]));
  else if (isPlain(x)) {
    const keys = Object.keys(x).slice(0, 30);
    valuesOf(x, keys).forEach((v, i) => found.push(...listsIn(v, [...at, keys[i]])));
  }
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
  if (replaying || entry.async || entry.samples.length >= MAX_SAMPLES || args.length > 6 || entry.looks++ >= MAX_LOOKS) {
    if (!replaying && args.length <= 6) entry.unwatch();
    return Reflect.apply(entry.fn, self, args);
  }
  let sample: Sample | undefined;
  try {
    const found = inputsOf(entry, self, args);
    const growable = [...found.lists, ...found.fields];
    copied = 0;
    if (growable.length && claim(`${entry.key} ${growable.map((p) => p.join(".")).join()}`))
      sample = { ...found, self, inputs: found.inputs.map((x) => copy(x, realm)) };
  } catch (e) {
    // Whatever a test passes in, looking at it must never fail the test.
    if (process.env.BENCHGUARD_DEBUG && !(e instanceof CantCopy)) console.error(e);
  }
  if (!sample) return Reflect.apply(entry.fn, self, args);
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

/** One way to grow one recorded call. */
interface Job {
  entry: Recorded;
  sample: Sample;
  /** Which lists to grow, and which way to vary the text in them. */
  lists: Path[];
  how: number;
  /** The same for every `how`. */
  id: string;
}
/** What a call did. Missing when it threw, ran too long, or started something async. */
interface Ran {
  ms: number;
  walked: number;
  result: unknown;
}

/** A function that ran out of time on some lists will do it again on those, however the text in them varies. */
const isTooSlow = ({ entry, lists }: Job) => entry.slow.some((slow) => slow.every((p) => lists.some((q) => q.join() === p.join())));

type Scripts = ReturnType<typeof takeCounts>;
/** Reading the counters is by far the slowest part, and also resets them. True when there's something to reset. */
let counted = true;
function readCounts(): Scripts {
  counted = false;
  return takeCounts().filter((s) => isProjectCode(toPath(s.url)));
}

/** Run these one after another on lists of n items, with everything blocked and a time limit. */
function run(
  jobs: Job[],
  n: number,
  realm: Realm,
  { limit = CALL_TIMEOUT_MS, onLong = (job: Job) => void job.entry.slow.push(job.lists), onWalk }: {
    limit?: number;
    onLong?: (job: Job) => void;
    onWalk?: (steps: number, caller: () => string) => void;
  } = {},
): Map<Job, Ran> {
  const ran = new Map<Job, Ran>();
  let i = 0;
  let walked = 0;
  let started = false;
  let since = 0;
  const g = globalThis as { __benchguardRun?: () => void };
  g.__benchguardRun = () => {
    for (; i < jobs.length; i++) {
      const job = jobs[i];
      if (job.entry.async || isTooSlow(job)) continue;
      const { self, args } = grownCall(job.sample, job.lists, n, job.how, realm);
      walked = 0;
      started = false;
      let ok = true;
      let result: unknown;
      since = clock();
      try {
        result = Reflect.apply(job.entry.fn, self, args);
      } catch {
        ok = false;
      }
      const ms = clock() - since;
      if (started) job.entry.async = true;
      else if (ok) {
        job.entry.ran = true;
        ran.set(job, { ms, walked, result });
      }
    }
  };
  const stop = onPromise(() => { started = true; });
  const undo = patchWalks(realm.Array.prototype, onWalk ?? ((steps) => { walked += steps; }));
  replaying = true;
  counted = true;
  try {
    while (i < jobs.length) {
      const first = i;
      try {
        guard(() => runInThisContext("globalThis.__benchguardRun()", { timeout: limit }));
      } catch {
        // Out of time. Unless the ones before it used most of that up: then it goes again, with all the time to itself.
        if (i < jobs.length && (i === first || clock() - since >= limit)) onLong(jobs[i++]);
      }
    }
  } finally {
    replaying = false;
    undo();
    stop();
    delete g.__benchguardRun;
  }
  return ran;
}

const isCheap = (scripts: Scripts) => (busiest(scripts)?.count ?? 0) < MIN_STEPS;
interface Count {
  scripts: Scripts;
  walked: number;
  made: number;
}

/** How much a call gave back: the items in its lists and the letters in its texts, however deep. */
function sizeOf(result: unknown): number {
  const todo = [result];
  const seen = new Set<unknown>();
  let size = 0;
  while (todo.length && size < 1_000_000) {
    const x = todo.pop();
    size += typeof x === "string" ? x.length : 1;
    if (!x || typeof x !== "object" || seen.has(x)) continue;
    seen.add(x);
    const inside = Array.isArray(x) || types.isSet(x) ? x : types.isMap(x) ? x.values() : isPlain(x) ? Object.values(x) : [];
    for (const y of inside as Iterable<unknown>) todo.push(y);
  }
  return size;
}

/** Quadratic or worse over a doubling. At small sizes the fixed costs still show. */
const grows = (small: number, big: number) => Math.log2(big / small) >= 1.7;
const growsEarly = (small: number, big: number) => Math.log2(big / small) >= 1.6;

/** Count one call's steps at each size, and find the line behind them if they grow too fast. */
function look(job: Job, realm: Realm, long: boolean): { ran: boolean; steps: number; finding?: Finding } {
  const { entry, sample, lists } = job;
  const result: ReturnType<typeof look> = { ran: false, steps: 0 };
  const [small, middle, big] = SIZES;
  const counts = new Map<number, Count>();
  /** False when there's no answer, or already a clear one. */
  const count = (n: number): boolean => {
    if (counted) readCounts();
    const ran = run([job], n, realm).get(job);
    if (!ran) return false;
    counts.set(n, { scripts: readCounts(), walked: ran.walked, made: sizeOf(ran.result) });
    result.ran = true;
    if (n === big) result.steps = Math.max(ran.walked, busiest(counts.get(n)!.scripts)?.count ?? 0);
    const [s, m, b] = SIZES.map((size) => counts.get(size));
    if (b && b.walked < MIN_STEPS && isCheap(b.scripts)) return false;
    if (m && b) {
      const block = busiest(b.scripts);
      if (!(block && grows(countAt(m.scripts, block), block.count)) && !grows(m.walked, b.walked)) return false;
    }
    if (s && m && !b) {
      const isGrowing = (script: Scripts[number], r: { startOffset: number; count: number }) =>
        r.count >= MIN_STEPS / 16 && growsEarly(countAt(s.scripts, { script, offset: r.startOffset, count: r.count }), r.count);
      if (!growsEarly(s.walked, m.walked) && !m.scripts.some((x) => x.functions.some((f) => f.ranges.some((r) => isGrowing(x, r))))) return false;
    }
    return true;
  };
  // Biggest first: most code turns out cheap even then. But smallest first when a big call takes long, or when it
  // leaves something behind in an object that can't be copied, which would hide the growth.
  if (!(long || isShared(job) ? SIZES : [...SIZES].reverse()).every(count)) return result;

  const runs = [small, middle, big].map((n) => counts.get(n)!);
  // Every pair of two lists, or a table of rows and columns: that much work is what was asked for.
  if (growsEarly(runs[0].made, runs[1].made) && grows(runs[1].made, runs[2].made)) return result;
  const isSteep = (steps: number[]) => steps[2] >= MIN_STEPS && growsEarly(steps[0], steps[1]) && grows(steps[1], steps[2]);
  const block = busiest(runs[2].scripts);
  const steps = runs.map((r) => (block ? countAt(r.scripts, block) : 0));
  let where = "";
  let total = 0;
  if (block && isSteep(steps)) {
    where = lineOfBlock(block);
    total = steps[2];
  } else if (isSteep(runs.map((r) => r.walked))) {
    const sites = new Map<string, number>();
    const onWalk = (n: number, caller: () => string) => {
      const from = caller();
      sites.set(from, (sites.get(from) ?? 0) + n);
    };
    run([job], big, realm, { onWalk });
    const [key, steps] = [...sites].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    [where, total] = [lineOfCall(key, runs[2].scripts), steps];
    if (!isProjectCode(where.replace(/:\d+$/, "")) || total < MIN_STEPS) return result;
  }
  const { line, code } = describe(where);
  if (!line) return result;
  const input = lists.map((p) => label(entry.fn, p, sample)).join(" and ");
  const files = runs[2].scripts.map((s) => relative(root, toPath(s.url)).replace(/\\/g, "/"));
  return { ...result, finding: { line, code, steps: total, size: big, input, fn: entry.id, id: job.id, files } };
}

/** A real object that can't be copied, so every call changes it. */
const isShared = ({ entry, sample }: Job) => !!entry.method && !sample.shell;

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

/**
 * The least time MIN_STEPS steps can take here, in ms. A call that took less can't have done that many, so
 * there's no need to count. A busy machine only makes calls look slower, which costs a count but hides nothing.
 */
function leastTime(): number {
  const loop = runInThisContext("(n) => { let i = 0; while (i < n) i++; }", { filename: "benchguard-loop" }) as (n: number) => void;
  let least = Infinity;
  for (let i = 0; i < 40; i++) {
    const t = clock();
    loop(MIN_STEPS);
    least = Math.min(least, clock() - t);
  }
  return least * 0.7;
}

function replayAll(entries: Recorded[], realm: Realm, budget = FILE_BUDGET_MS): void {
  if (!entries.some((entry) => entry.samples.length)) return;
  // Only now, so the tests themselves run at full speed.
  countExactly(true);
  try {
    replayEach(entries, realm, now() + budget);
  } finally {
    // This is a setting of the whole process, and another thread may be counting right now.
    if (isMainThread) countExactly(false);
  }
  for (const entry of entries)
    if ((entry.late || entry.slow.length) && !entry.async) write({ unfinished: entry.id });
    else if (entry.async || (entry.samples.length && !entry.ran)) write({ skipped: entry.id });
    else if (entry.samples.length) write({ checked: entry.id });
}

function jobsOf(entry: Recorded): Job[] {
  return entry.samples.flatMap((sample) => {
    // Each list on its own, then all of them together: comparing two lists is only slow when both are long.
    const choices = sample.lists.map((p) => [p]);
    const outer = sample.lists.filter((p) => !sample.lists.some((q) => q !== p && q.length < p.length && q.every((k, i) => k === p[i])));
    if (outer.length > 1) choices.push(outer);
    choices.push(...sample.fields.map((p) => [p]));
    if (outer.length) choices.push(...sample.fields.map((p) => [...outer, p]));
    return choices.flatMap((lists) => {
      const id = `${entry.key} ${lists.map((p) => p.join(".")).join()}`;
      const ways = lists.some((p) => hasText(at(sample.inputs, p))) ? RENAME.length : 1;
      return Array.from({ length: ways }, (_, how) => ({ entry, sample, lists, how, id }));
    });
  });
}

/** This is the old version of the code. Count the calls that are slow in the new one, whatever they take here. */
function compare(jobs: Job[], realm: Realm): void {
  const was = new Map<string, { slow: boolean; steps: number }>();
  // All of them, for the most steps: which call was slow in the new version isn't known, only the function and the lists.
  for (const job of jobs) {
    if (job.entry.async) continue;
    const { ran, steps, finding } = look(job, realm, false);
    if (finding) write({ finding });
    const slow = !!finding || job.entry.slow.length > 0;
    const so = was.get(job.id);
    if (ran || slow) was.set(job.id, { slow: slow || !!so?.slow, steps: Math.max(steps, so?.steps ?? 0) });
  }
  for (const [id, so] of was) write({ was: id, ...so });
}

/**
 * Reading the counters after every call is what used to make this slow, and nearly every call is cheap even on
 * a long list. So the clock rules out most of them, and the rest are counted a batch at a time. The clock and the
 * batches only decide what gets a closer look. What's reported always comes from counting that one call.
 */
function replayEach(entries: Recorded[], realm: Realm, deadline: number): void {
  const [, , big] = SIZES;
  const found = new Set<string>();
  /** The jobs still worth running. Notes the ones there's no time for. */
  const left = (jobs: Job[]) => {
    const isOver = now() >= deadline;
    return jobs.filter(({ entry, id }) => {
      if (entry.async || reported.has(id)) return false;
      if (!isOver && entry.spent < FUNCTION_BUDGET_MS) return true;
      entry.late = true;
      return false;
    });
  };
  const inspect = (jobs: Job[], long = false) => {
    for (const job of jobs) {
      if (!left([job]).length) continue;
      const start = clock();
      const { finding } = look(job, realm, long);
      job.entry.spent += clock() - start;
      if (!finding) continue;
      reported.add(job.id);
      if (!found.has(finding.line)) write({ finding });
      found.add(finding.line);
    }
  };
  const countBatch = (batch: Job[]): void => {
    const jobs = left(batch);
    if (!jobs.length) return;
    if (counted) readCounts();
    const ran = [...run(jobs, big, realm)];
    const nothing = isCheap(readCounts());
    inspect(ran.filter(([, r]) => r.walked >= MIN_STEPS).map(([job]) => job));
    if (nothing) return;
    // One of them ran something often, most likely one that took long. Look at those, and count the others again.
    const rest = ran.filter(([, r]) => r.walked < MIN_STEPS).sort((a, b) => b[1].ms - a[1].ms).map(([job]) => job);
    const likely = Math.ceil(rest.length / 4);
    inspect(rest.slice(0, likely));
    countBatch(rest.slice(likely));
  };

  // One from each function in turn, so a slow function can't use up everyone's time.
  const queues = entries.map(jobsOf);
  const jobs: Job[] = [];
  for (let i = 0; queues.some((q) => i < q.length); i++) for (const q of queues) if (i < q.length) jobs.push(q[i]);

  if (watched) compare(jobs.filter(({ id }) => watched.has(id)), realm);

  const least = leastTime();
  const slow: Job[] = [];
  const long: Job[] = [];
  const quick = { limit: QUICK_MS, onLong: (job: Job) => void long.push(job) };
  const own = jobs.filter((job) => !isShared(job) && !watched?.has(job.id));
  for (let i = 0; i < own.length; i += BATCH)
    for (const [job, { ms, walked }] of run(left(own.slice(i, i + BATCH)), big, realm, quick))
      if (ms >= least || walked >= MIN_STEPS) slow.push(job);
  for (let i = 0; i < slow.length; i += BATCH) countBatch(slow.slice(i, i + BATCH));
  inspect(jobs.filter((job) => isShared(job) && !watched?.has(job.id)));
  inspect(long, true);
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
    const watch: ProxyHandler<Fn> = { apply: (_, self, args) => record(entry, realm, self, args) };
    // Without this the proxy passes calls straight on. It has to stay in place: a test may compare functions.
    const unwatch = () => void delete watch.apply;
    const entry: Recorded = { fn, id, key: `${relative(root, path)}#${id}`, async: false, method, slow: [], spent: 0, looks: 0, samples: [], unwatch };
    const wrapped = new Proxy(fn, watch);
    if (watched && !existing.has(entry.key) && [...watched].some((w) => w.startsWith(`${entry.key} `))) {
      existing.add(entry.key);
      write({ exists: entry.key });
    }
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
  if (jest || isVitestItself || testFiles.has(path)) return;
  testFiles.add(path);
  if (testFiles.size > 1) return;
  begin();
  // When the process ends, so nothing the replay starts can carry on after it.
  process.on("exit", () => replayQuietly(Math.min(MAX_BUDGET_MS, testFiles.size * FILE_BUDGET_MS)));
}

/** Before any project code loads. See startCounting() for what goes wrong otherwise. */
function begin(vitest?: true): void {
  startCounting();
  installGuard();
  write({ watching: true, vitest });
}

function replayQuietly(budget: number): void {
  const { log, info, warn, error, debug } = console;
  const quiet = () => {};
  Object.assign(console, { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet });
  try {
    replayAll(entriesOf(known), globalThis, budget);
  } catch (e) {
    if (process.env.BENCHGUARD_DEBUG) error(e);
  } finally {
    // Some runners, tape for one, print their summary after this.
    Object.assign(console, { log, info, warn, error, debug });
  }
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
/** Which tests import a file, and how they write its path. */
const importers = new Map<string, Map<string, string>>();

const DEFAULT = /\bexport\s*(?:default\b|=)|\bas\s+default\b|\{[^{}]*\bdefault\b[^{}]*\}\s*from\b/;

const nameList = (inside: string, side: 0 | 1) =>
  inside.split(",").flatMap((part) => {
    if (/^\s*type\s/.test(part)) return [];
    const [from, to = from] = part.trim().split(/\s+as\s+/);
    return [side ? to : from].filter((name) => new RegExp(`^${NAME}$`, "u").test(name));
  });

/**
 * What a module exports, as far as its text tells. The stand-in must not add anything: some tests check the list.
 * Names it misses pass through unwatched, except the default one, which would go missing. So that one is a yes when unsure.
 */
function exportsOf(path: string): { names: string[]; hasDefault: boolean } {
  const source = readFileSync(path, "utf8");
  const names = [...source.matchAll(new RegExp(String.raw`^\s*export\s+(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s+(${NAME})`, "gmu"))].map((m) => m[1]);
  for (const [, inside] of source.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) names.push(...nameList(inside, 1));
  // These come from another file, through `export *`. What a test imports by name has to be there.
  for (const [test, request] of importers.get(path) ?? [])
    for (const [, inside, from] of readFileSync(test, "utf8").matchAll(/\bimport\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g))
      if (from === request) names.push(...nameList(inside, 0));
  const isCommonJs = !/^\s*export\b/m.test(source);
  return { names: [...new Set(names)].filter((n) => n !== "default" && !changes(source, n)), hasDefault: isCommonJs || DEFAULT.test(source) };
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
    importers.set(path, (importers.get(path) ?? new Map()).set(parent, request));
    return { url: found.url + TAG, format: "module", shortCircuit: true };
  },
  load(url: string, context: object, next: Function) {
    if (!url.endsWith(TAG)) return next(url, context);
    const real = JSON.stringify(url.slice(0, -TAG.length));
    const path = toPath(url);
    const { names, hasDefault } = exportsOf(path);
    const source = [
      `export * from ${real};`,
      `import * as real from ${real};`,
      `const wrap = (name) => globalThis.${WRAP}(${JSON.stringify(path)}, name, real[name]);`,
      ...(hasDefault ? [`export default wrap("default");`] : []),
      ...names.map((n, i) => `const v${i} = wrap(${JSON.stringify(n)}); export { v${i} as ${n} };`),
    ].join("\n");
    return { source, format: "module", shortCircuit: true };
  },
});
(globalThis as Record<string, unknown>)[WRAP] = (path: string, name: string, value: unknown) =>
  wrapExports(value, path, name === "default" ? basename(path).replace(/\.\w+$/, "") : name, known, globalThis);

// --- Vitest ---

/** Vitest runs every project file as `async (names) => {{ the code }}`, through vm.runInThisContext(). */
const VITEST_FILE = /^'use strict';async \(([^)]*)\)=>\{\{/;
const VITE_GETTER =
  /(?<=__vite_ssr_exportName__\("[^"]*", )\(\) => \{|(?<=Object\.defineProperty\(__vite_ssr_exports__, "[^"]*", \{ enumerable: true, configurable: true, )get ?\(\)/g;
type VitestHooks = { afterAll(run: () => void, timeout: number): void };
type VitestWorker = {
  filepath?: string;
  config?: { testTimeout?: number; hookTimeout?: number };
  evaluatedModules?: { getModulesByFile?(file: string): Iterable<{ meta?: { sourceMap?: string } }> | undefined };
};
const vitest = globalThis as { __vitest_index__?: VitestHooks; __vitest_worker__?: VitestWorker };

vm.runInThisContext = function (code: string, options?: vm.RunningCodeOptions | string) {
  const names = VITEST_FILE.exec(code)?.[1].split(",");
  const file = typeof options === "string" ? options : options?.filename;
  const path = names && file ? toPath(file) : "";
  if (!names || !isOurs(path)) return runInThisContext(code, options);
  if (!testFiles.size) begin(true);
  allowSlowTests();
  const isRunning = toPath(vitest.__vitest_worker__?.filepath ?? "") === path;
  testFiles.add(path);
  viteGetters.set(path, new Set([...code.matchAll(VITE_GETTER)].map((m) => m.index)));
  const body = runInThisContext(code + separateMap(file as string, code), options) as (...values: unknown[]) => Promise<void>;
  return async (...values: unknown[]) => {
    // First in line to be last: hooks at the end of a test file run in reverse. A worker is stopped without an
    // "exit" event, so there's no later chance.
    if (isRunning) vitest.__vitest_index__?.afterAll(replayFile, MAX_BUDGET_MS);
    await body(...values);
    const exports = values[names.indexOf("__vite_ssr_exports__")];
    if (!isRunning && !isTest(path) && exports && typeof exports === "object") wrapVitest(exports, path);
  };
} as typeof vm.runInThisContext;

/** Vitest 5 keeps the source map apart from the code. This is how it puts it back for a debugger. */
function separateMap(file: string, code: string): string {
  if (code.includes("//# sourceMappingURL=")) return "";
  for (const { meta } of vitest.__vitest_worker__?.evaluatedModules?.getModulesByFile?.(file) ?? []) {
    if (meta?.sourceMap) return `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(meta.sourceMap).toString("base64")}`;
  }
  return "";
}

/** Counting makes everything slower, and a test that takes too long would fail. */
function allowSlowTests(): void {
  const config = vitest.__vitest_worker__?.config;
  if (config?.testTimeout) config.testTimeout = Math.max(config.testTimeout, 60_000);
  if (config?.hookTimeout) config.hookTimeout = Math.max(config.hookTimeout, 60_000);
}

function replayFile(): void {
  replayQuietly(FILE_BUDGET_MS);
  // With `isolate: false` the next test file goes on with the same functions.
  for (const { entry } of known.values()) entry.samples = [];
}

/** What a module exports are getters here, and everyone who imports it asks them again each time. */
function wrapVitest(exports: object, path: string): void {
  const file = basename(path).replace(/\.\w+$/, "");
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(exports))) {
    if (!d.configurable || !d.enumerable) continue;
    const real = d.get ?? (() => d.value as unknown);
    let from: unknown;
    let to: unknown;
    const get = () => {
      const value = real();
      if (value !== from) {
        from = value;
        // Only classes from this very file. The others could be a library's.
        to = isClass(value) && !isWrittenIn(path, value) ? value : wrapExports(value, path, key === "default" ? file : key, known, globalThis);
      }
      return to;
    };
    try {
      get(); // now, so methods are recorded from the first call
      if (d.get) Object.defineProperty(exports, key, { ...d, get });
      else Object.defineProperty(exports, key, { ...d, value: to });
    } catch {
      // A value that isn't there yet.
    }
  }
}

if (isVitestItself) {
  const [node, script, ...args] = process.argv;
  if (args[0] === "watch" || args[0] === "dev") args[0] = "run";
  // `--coverage.reporter text` is two arguments. `--coverage some.test.ts` is not.
  const isDropped = (a: string) => /^(-w|--watch|--coverage)(=|$)|^--coverage\./.test(a);
  const isValue = (a: string, before = "") => /^--coverage\.\w+$/.test(before) && !a.startsWith("-");
  process.argv = [
    node,
    script,
    ...args.filter((a, i) => !isDropped(a) && !isValue(a, args[i - 1])),
    // Before version 3, Vitest waits for changes after the tests even when nobody is there to make them.
    "--watch=false",
    // Coverage reads the same counters, and both would end up with half of them.
    "--no-coverage",
  ];
}
