import { readFileSync } from "node:fs";
import { Session, type Profiler } from "node:inspector";
import { SourceMap } from "node:module";
import { normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { fitGrowth, type BenchFn, type Work } from "./index.js";

/** Tests can take the global one away. */
const { Reflect } = globalThis;

/**
 * Counts how many steps code takes instead of timing it. The answer is the same
 * on a busy laptop, a CI runner, Linux or Windows.
 *
 * The idea of finding growth by counting comes from trend-prof (Goldsmith,
 * Aiken and Wilkerson, 2007), which did it for C programs.
 */

/** Read once: tests sometimes move to another folder. */
const root = process.cwd();

let session: Session | undefined;
let debugging = false;

function post<T>(method: string, params?: object): T {
  let out: T | undefined;
  // Inspector calls run synchronously when the session is in the same thread.
  session!.post(method, params, (err: Error | null, result?: object) => {
    if (err) throw err;
    out = result as T;
  });
  return out as T;
}

/**
 * Must run before the code being counted runs for the first time. V8 compiles
 * step counters into a function when it's first called: start late and it
 * reports far too few steps, with no error.
 *
 * Those counters stay in the compiled code and make it several times slower,
 * so never time anything in a process that has counted.
 */
export function startCounting(): void {
  if (session) return;
  session = new Session();
  session.connect();
  post("Profiler.enable");
  // Never stop it: V8 reuses compiled code, which has lost its counters by then.
  post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
}

/**
 * V8 no longer counts calls to a small function once it has optimised it, so
 * `(user) => user.id` drops to zero after a few thousand calls. This keeps it
 * from optimising. Turned off again, code runs at full speed but may miscount.
 */
export function countExactly(on: boolean): void {
  setFlagsFromString(`--max-optimized-bytecode-size=${on ? 0 : 61_440}`); // 61,440 is V8's own default
  // Starting again also drops what's already optimised. Without a stop in between, the counters stay.
  if (on) post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
}

// The CLI loads this file with --import, ahead of the bench file and everything it imports.
if (process.env.BENCHGUARD_COUNT_OUT) startCounting();

// V8 can't see inside built-ins, so these are wrapped to add up the items they walk.
type Walk = (list: ArrayLike<unknown>, args: unknown[], result: any) => number;
const whole: Walk = (list) => list.length;
const WALKS: Record<string, Walk> = {
  includes: (list, args, found) => (found ? Math.max(1, indexOf.call(list, args[0]) + 1) : list.length),
  indexOf: (list, _, at) => (at < 0 ? list.length : at + 1),
  lastIndexOf: (list, _, at) => (at < 0 ? list.length : list.length - at),
  slice: (_, __, copy) => copy.length,
  concat: (_, __, copy) => copy.length,
  splice: whole,
  shift: whole,
  unshift: whole,
  reverse: whole,
  join: whole,
};
const indexOf = Array.prototype.indexOf;

/**
 * Wrap the built-ins on an Array.prototype and report the items each call walks.
 * Returns the undo. `caller()` finds the place that asked, for lineOfCall(). It's slow.
 */
export function patchWalks(prototype: unknown[], onWalk: (steps: number, caller: () => string) => void): () => void {
  let busy = false; // finding the caller uses these same array methods
  const proto = prototype as unknown as Record<string, Function>;
  const originals = Object.keys(WALKS).map((name) => [name, proto[name]] as const);
  const define = (name: string, value: Function) =>
    Object.defineProperty(proto, name, { value, configurable: true, writable: true, enumerable: false });
  for (const [name, original] of originals) {
    const wrapper = function (this: ArrayLike<unknown>, ...args: unknown[]) {
      const result = Reflect.apply(original, this, args);
      if (busy) return result;
      const steps = WALKS[name](this, args, result);
      if (steps > 0) {
        busy = true;
        try {
          onWalk(steps, () => callerOf(wrapper));
        } finally {
          busy = false;
        }
      }
      return result;
    };
    define(name, wrapper);
  }
  return () => {
    for (const [name, original] of originals) define(name, original);
  };
}

/** Run fn once and add up the items walked inside built-ins. With `sites`, also note which line asked. */
async function walk(fn: BenchFn, sites?: Map<string, number>): Promise<number> {
  let total = 0;
  const undo = patchWalks(Array.prototype, (steps, caller) => {
    total += steps;
    if (!sites) return;
    const where = caller();
    sites.set(where, (sites.get(where) ?? 0) + steps);
  });
  try {
    await fn();
  } finally {
    undo();
  }
  return total;
}

/** A place in the code as it runs, and as "file:line" the way this process shows it in errors. */
const places = new Map<string, { path: string; line: number; column: number; shown: string }>();

/** The key in `places` of the code that called `wrapper`, skipping frames inside Node itself. */
function callerOf(wrapper: Function): string {
  const trace: { stack?: unknown } = {};
  const { prepareStackTrace } = Error;
  Error.prepareStackTrace = (_, sites) => sites;
  Error.captureStackTrace(trace, wrapper);
  const sites = trace.stack as NodeJS.CallSite[];
  Error.prepareStackTrace = prepareStackTrace;
  const site = sites.find((x) => /^(file:|\/|[A-Za-z]:[\\/])/.test(x.getFileName() ?? ""));
  if (!site) return "";
  const path = toPath(site.getFileName()!);
  const [line, column] = [site.getLineNumber() ?? 1, site.getColumnNumber() ?? 1];
  const key = `${path}:${line}:${column}`;
  if (!places.has(key)) {
    const shown: { stack?: string } = {};
    Error.captureStackTrace(shown, wrapper);
    const frames = String(shown.stack).split("\n").map((f) => /((?:file:\/\/|\/|[A-Za-z]:[\\/]).*?):(\d+):\d+\)?$/.exec(f));
    const frame = frames.find(Boolean);
    places.set(key, { path, line, column, shown: frame ? `${toPath(frame[1])}:${frame[2]}` : `${path}:${line}` });
  }
  return key;
}

export function toPath(url: string): string {
  // Vitest writes C:/like/this on Windows.
  return url.startsWith("file:") ? fileURLToPath(url.replace(/[?#].*$/, "")) : normalize(url);
}

interface Block {
  script: Profiler.ScriptCoverage;
  offset: number;
  count: number;
}

export const takeCounts = () =>
  post<Profiler.TakePreciseCoverageReturnType>("Profiler.takePreciseCoverage").result.filter(
    (s) => /^(file:|\/|[A-Za-z]:[\\/])/.test(s.url) && s.url !== import.meta.url,
  );

/**
 * Where the small functions start that Vite adds to a file, by path. One runs on every use of something imported, so
 * without this they'd come out as the busiest line all the time.
 */
export const viteGetters = new Map<string, Set<number>>();

/**
 * The block that ran most. When that's a small function called from a loop,
 * like a getter, the loop is what needs fixing. So prefer code inside another
 * function, a loop or a callback, if it ran about as often.
 */
export function busiest(all: Profiler.ScriptCoverage[]): Block | undefined {
  // Coverage tools (nyc, Jest) add a call to a counter of their own, cov_1a2b3c(), to every statement.
  const scripts = all.map((s) => {
    const getters = viteGetters.size ? viteGetters.get(toPath(s.url)) : undefined;
    return { ...s, functions: s.functions.filter((f) => !/^cov_\w+$/.test(f.functionName) && !getters?.has(f.ranges[0].startOffset)) };
  });
  const most = (a: Block | undefined, b: Block) => (a && a.count >= b.count ? a : b);
  let top: Block | undefined;
  for (const script of scripts)
    for (const f of script.functions)
      for (const r of f.ranges) top = most(top, { script, offset: r.startOffset, count: r.count });
  if (!top) return;
  let inner: Block | undefined;
  for (const script of scripts)
    for (const f of script.functions)
      for (const [i, r] of f.ranges.entries()) {
        if (r.count * 4 < top.count) continue;
        const isInside = i > 0 || script.functions.some(({ ranges: [g] }) => g.startOffset < r.startOffset && r.endOffset <= g.endOffset);
        if (isInside) inner = most(inner, { script, offset: r.startOffset, count: r.count });
      }
  return inner ?? top;
}

/** V8 folds a block into its parent when both ran equally often, so look up the innermost range around it. */
export function countAt(scripts: Profiler.ScriptCoverage[], block: Block): number {
  let size = Infinity;
  let count = 0;
  for (const f of scripts.find((s) => s.scriptId === block.script.scriptId)?.functions ?? [])
    for (const r of f.ranges)
      if (r.startOffset <= block.offset && block.offset < r.endOffset && r.endOffset - r.startOffset <= size) {
        size = r.endOffset - r.startOffset;
        count = r.count;
      }
  return count;
}

/** The line in the original source, if there's a way to tell: tsx, Jest and ts-node add a source map to the script. */
function originalLine(source: string, line: number, column: number, path: string): number | undefined {
  // The last one: a tool that changes the file once more adds its own after the one that was there.
  const map = [...source.matchAll(/\/\/# sourceMappingURL=data:application\/json[^,]*;base64,([\w+/=]+)/g)].pop();
  if (map) {
    const entry = new SourceMap(JSON.parse(Buffer.from(map[1], "base64").toString())).findEntry(line - 1, column - 1);
    return "originalLine" in entry ? entry.originalLine + 1 : undefined;
  }
  // Older versions of nyc put the whole file on one line without a map. But they count every statement,
  // cov_1a2b3c.s[7]++, and keep where each one was.
  const covered = (globalThis as { __coverage__?: Record<string, { statementMap: Record<string, { start: { line: number } }> }> }).__coverage__?.[path];
  if (!covered) return;
  const next = source.split("\n").slice(line - 1).join("\n").slice(column - 1);
  const statement = /\bcov_\w+(?:\(\))?\.s\[(\d+)\]/.exec(next);
  return statement ? covered.statementMap[statement[1]]?.start.line : undefined;
}

function sourceOf(script: Profiler.ScriptCoverage): string {
  // Stays on once enabled: turning it off wipes the step counters, with no error.
  if (!debugging) {
    post("Debugger.enable");
    post("Debugger.setSkipAllPauses", { skip: true });
    debugging = true;
  }
  return post<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId: script.scriptId }).scriptSource;
}

/** "file:line" of a block in the original source. */
export function lineOfBlock(block: Block): string {
  const source = sourceOf(block.script);
  // What comes after an `if` starts right behind its closing brace. Name the next line that does something.
  const gap = /^(?:[\s;]|\/\/.*|\/\*[^]*?\*\/)*/.exec(source.slice(block.offset, block.offset + 2000))![0].length;
  const before = source.slice(0, block.offset + gap).split("\n");
  // Vitest puts `async (...) => {{` in front of the first line, and its source map doesn't know.
  const added = before.length === 1 ? (/^'use strict';async \([^)]*\)=>\{\{/.exec(source)?.[0].length ?? 0) : 0;
  const column = Math.max(1, before[before.length - 1].length + 1 - added);
  const line = originalLine(source, before.length, column, toPath(block.script.url)) ?? before.length;
  return `${toPath(block.script.url)}:${line}`;
}

/**
 * "file:line" of a call found by patchWalks(). Errors usually show the original
 * line already, but not in Jest on Node 18, so go by the script's own map first.
 */
export function lineOfCall(key: string, scripts: Profiler.ScriptCoverage[]): string {
  const place = places.get(key);
  if (!place) return "";
  const script = scripts.find((s) => toPath(s.url) === place.path);
  const line = script && originalLine(sourceOf(script), place.line, place.column, place.path);
  return line ? `${place.path}:${line}` : place.shown;
}

/** Turn an absolute "file:line" into a short one plus the code on that line. */
export function describe(where: string): { line?: string; code?: string } {
  const m = /^(.*):(\d+)$/.exec(where);
  if (!m) return {};
  const line = `${relative(root, m[1]).replace(/\\/g, "/")}:${m[2]}`;
  try {
    return { line, code: readFileSync(m[1], "utf8").split("\n")[Number(m[2]) - 1]?.trim().slice(0, 100) };
  } catch {
    return { line };
  }
}

/**
 * Run a scale() benchmark once per size and count the steps of its busiest
 * line. Call startCounting() first, in a process that won't time anything.
 */
export async function countWork(setup: (n: number) => BenchFn, sizes: number[]): Promise<Work> {
  countExactly(true);
  const runs: { scripts: Profiler.ScriptCoverage[]; walked: number }[] = [];
  for (const n of sizes) {
    const fn = setup(n);
    takeCounts(); // reading the counters also resets them, which drops the setup work
    const walked = await walk(fn);
    runs.push({ scripts: takeCounts(), walked });
  }
  const last = runs[runs.length - 1];
  const block = busiest(last.scripts);
  const inBuiltins = last.walked > (block?.count ?? 0);
  const steps = runs.map((r) => (inBuiltins ? r.walked : block ? countAt(r.scripts, block) : 0));

  let where = "";
  if (inBuiltins) {
    // Finding the caller is slow, so only do it once the built-ins are known to matter.
    const sites = new Map<string, number>();
    await walk(setup(sizes[sizes.length - 1]), sites);
    let top = 0;
    for (const [at, n] of sites) if (n > top) [top, where] = [n, lineOfCall(at, last.scripts)];
  } else if (block) {
    where = lineOfBlock(block);
  }
  return {
    ...fitGrowth(sizes.map((n, i) => ({ n, t: Math.max(1, steps[i]) }))),
    steps,
    ...describe(where),
  };
}
