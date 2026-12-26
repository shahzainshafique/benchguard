import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { countWork } from "./count.js";
import { bold, cyan, dim, green, red, yellow } from "./color.js";

export interface MeasureOptions {
  /** Total time to spend sampling one benchmark (ms). Default 500. */
  timeBudgetMs?: number;
  /** Minimum samples to collect regardless of budget. Default 10. */
  minSamples?: number;
  /** Hard cap on samples. Default 200. */
  maxSamples?: number;
  /** Time to run the fn untimed before sampling, to let the JIT warm up (ms). Default 100. */
  warmupMs?: number;
  /** Minimum nanoseconds per timed batch. Bigger = less timer-resolution error. Default 1e6 (1ms). */
  minBatchNs?: number;
}

export interface Stats {
  /** Median time per operation, in nanoseconds. This is the value we compare. */
  median: number;
  mean: number;
  min: number;
  /** Sample standard deviation (n-1). */
  stddev: number;
  /** 95% margin of error on the mean, in ns. */
  moe: number;
  /** Relative margin of error, as a percent of the mean. The "how noisy is this" number. */
  rme: number;
  /** Number of sample batches collected. */
  samples: number;
  /** Operations per timed batch. */
  batch: number;
  /** Median ns of the built-in reference workload, timed alongside. Tracks machine speed. */
  ref?: number;
  /** Median of (your time / reference time) per sample. Cancels out machine speed. */
  norm?: number;
  /** Relative margin of error of norm, in percent. */
  normRme?: number;
  /** Set for scale() benchmarks. The other fields then describe the largest size. */
  growth?: Growth;
}

export interface Growth {
  /** Input sizes measured, smallest first. */
  sizes: number[];
  /** k in "time grows like n^k". 1 is linear, 2 is quadratic. */
  exponent: number;
  /** How cleanly the times follow that curve, 0 to 1. Below 0.8 the exponent is a guess. */
  r2: number;
  /** The same thing measured by counting steps, which doesn't wobble. Set when run through the CLI. */
  work?: Work;
}

export interface Work {
  /** k in "steps grow like n^k". */
  exponent: number;
  r2: number;
  /** Steps taken by the busiest line at each size. */
  steps: number[];
  /** The busiest line, as "file:line", and the code on it. */
  line?: string;
  code?: string;
}

export type BenchFn = () => unknown | Promise<unknown>;

type Benchmark =
  | { name: string; fn: BenchFn }
  | { name: string; setup: (n: number) => BenchFn; sizes: number[] };

const registry: Benchmark[] = [];

function register(b: Benchmark): void {
  if (registry.some((r) => r.name === b.name)) {
    throw new Error(`benchguard: duplicate benchmark name "${b.name}"`);
  }
  registry.push(b);
}

/** Register a benchmark. Sync or async functions both work. */
export function bench(name: string, fn: BenchFn): void {
  register({ name, fn });
}

/**
 * Register a benchmark that runs at several input sizes and works out how the
 * time grows: O(n), O(n²) and so on. `setup(n)` builds data of size n (not
 * timed) and returns the function to time. A change that turns O(n) into O(n²)
 * fails the check even when it's barely slower on your test data, because it
 * will be much slower on real data.
 */
export function scale(
  name: string,
  setup: (n: number) => BenchFn,
  opts: { sizes?: number[] } = {},
): void {
  const sizes = [...(opts.sizes ?? [500, 1000, 2000, 4000])].sort((a, b) => a - b);
  if (sizes.length < 3 || sizes.some((n) => !(n > 0)) || sizes[sizes.length - 1] < sizes[0] * 4) {
    throw new Error(
      `benchguard: scale("${name}") needs at least 3 positive sizes, the largest at least 4x the smallest`,
    );
  }
  register({ name, setup, sizes });
}

/** Fit time = c * n^k on a log-log scale. Returns k and how well it fits. */
export function fitGrowth(points: { n: number; t: number }[]): { exponent: number; r2: number } {
  const xs = points.map((p) => Math.log(p.n));
  const ys = points.map((p) => Math.log(p.t));
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return { exponent: sxy / sxx, r2: syy === 0 ? 1 : (sxy * sxy) / (sxx * syy) };
}

/**
 * Name a growth exponent. n log n measures as about 1.1 over a typical size
 * range, too close to 1 to tell apart reliably, so it reads as O(n).
 */
export function bigO(exponent: number): string {
  if (exponent < 0.3) return "O(1)";
  if (exponent < 1.45) return "O(n)";
  if (exponent < 2.45) return "O(n²)";
  if (exponent < 3.45) return "O(n³)";
  return "worse than O(n³)";
}

function growthLabel(g: Growth): string {
  return bigO((g.work ?? g).exponent);
}

async function measureScale(
  b: { setup: (n: number) => BenchFn; sizes: number[] },
  opts: MeasureOptions,
): Promise<Stats> {
  const timeBudgetMs = (opts.timeBudgetMs ?? 500) / 2;
  const points: { n: number; t: number }[] = [];
  let last: Stats | undefined;
  for (const n of b.sizes) {
    last = await measure(b.setup(n), { ...opts, timeBudgetMs });
    points.push({ n, t: last.norm ?? last.median });
  }
  return { ...last!, growth: { sizes: b.sizes, ...fitGrowth(points) } };
}

/** Clear the registry. Mainly for tests. */
export function reset(): void {
  registry.length = 0;
}

/** Ceiling on operations per timed batch. Hitting it means the fn is too fast to time. */
const MAX_BATCH = 1e8;

// Assigned inside the hot loop so V8 can't dead-code-eliminate the benchmark body.
let _sink: unknown;

async function detectAsync(fn: BenchFn): Promise<boolean> {
  const r = fn();
  if (r && typeof (r as PromiseLike<unknown>).then === "function") {
    await r;
    return true;
  }
  return false;
}

async function timeBatch(fn: BenchFn, batch: number, isAsync: boolean): Promise<number> {
  if (isAsync) {
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < batch; i++) _sink = await fn();
    return Number(process.hrtime.bigint() - t0);
  }
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < batch; i++) _sink = fn();
  return Number(process.hrtime.bigint() - t0);
}

export function computeStats(perOp: number[], batch: number): Stats {
  const n = perOp.length;
  if (n === 0) throw new Error("computeStats: no samples");
  const sorted = [...perOp].sort((a, b) => a - b);
  const mean = sorted.reduce((s, x) => s + x, 0) / n;
  const median =
    n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const min = sorted[0];
  const variance =
    n > 1 ? sorted.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : 0;
  const stddev = Math.sqrt(variance);
  // 1.96 = ~95% z-score. ponytail: z-approximation, swap for a t-table if minSamples drops below ~10.
  const moe = n > 1 ? (1.96 * stddev) / Math.sqrt(n) : 0;
  const rme = mean > 0 ? (moe / mean) * 100 : 0;
  return { median, mean, min, stddev, moe, rme, samples: n, batch };
}

/** Measure one function and return its timing statistics. */
export async function measure(fn: BenchFn, opts: MeasureOptions = {}): Promise<Stats> {
  const timeBudgetNs = (opts.timeBudgetMs ?? 500) * 1e6;
  const minSamples = opts.minSamples ?? 10;
  const maxSamples = opts.maxSamples ?? 200;
  const warmupNs = BigInt(Math.round((opts.warmupMs ?? 100) * 1e6));
  const minBatchNs = opts.minBatchNs ?? 1e6;

  const isAsync = await detectAsync(fn);

  // Warmup: run untimed until warmupNs elapses.
  {
    const t0 = process.hrtime.bigint();
    do {
      if (isAsync) await fn();
      else fn();
    } while (process.hrtime.bigint() - t0 < warmupNs);
  }

  const batch = await calibrate(fn, isAsync, minBatchNs);
  const refBatch = await calibrate(reference, false, minBatchNs);

  // Alternate your code with the reference, so both see the same machine state.
  const perOp: number[] = [];
  const refPerOp: number[] = [];
  const ratios: number[] = [];
  const start = process.hrtime.bigint();
  while (
    perOp.length < maxSamples &&
    (perOp.length < minSamples ||
      process.hrtime.bigint() - start < BigInt(Math.round(timeBudgetNs)))
  ) {
    const t = (await timeBatch(fn, batch, isAsync)) / batch;
    const r = (await timeBatch(reference, refBatch, false)) / refBatch;
    perOp.push(t);
    refPerOp.push(r);
    ratios.push(t / r);
  }

  const norm = computeStats(ratios, batch);
  return {
    ...computeStats(perOp, batch),
    ref: computeStats(refPerOp, refBatch).median,
    norm: norm.median,
    normRme: norm.rme,
  };
}

/** Grow the batch until one timed batch takes at least minBatchNs. */
async function calibrate(fn: BenchFn, isAsync: boolean, minBatchNs: number): Promise<number> {
  let batch = 1;
  while (batch < MAX_BATCH) {
    const t = await timeBatch(fn, batch, isAsync);
    if (t >= minBatchNs) break;
    const grow = Math.ceil((batch * minBatchNs) / Math.max(t, 1));
    batch = Math.min(MAX_BATCH, Math.max(batch * 2, grow));
  }
  return batch;
}

/**
 * A fixed workload timed right alongside yours. When the machine slows down
 * (power saving, heat, a busy CI neighbour) this slows down too, so dividing by
 * it cancels the machine out. Measured: run-to-run spread fell from ~31% to ~4%.
 */
function reference(): number {
  const m = new Map<string, { i: number; v: number }>();
  for (let i = 0; i < 2000; i++) m.set("k" + (i % 700), { i, v: i * 31 });
  return [...m.values()].sort((a, b) => b.v - a.v).length;
}

/**
 * Sanity-check a measurement and report anything that makes it untrustworthy.
 * A benchmark that quietly measures nothing is worse than no benchmark at all:
 * it reports a confident "ok" forever while production gets slower.
 */
export function trustWarnings(s: Stats): string[] {
  const w: string[] = [];
  const noise = s.normRme ?? s.rme;
  if (noise > 10) {
    w.push(
      `very noisy (±${noise.toFixed(1)}%): any regression smaller than that is invisible. ` +
        `Raise timeBudgetMs, or close whatever else is running.`,
    );
  }
  if (s.samples < 10) {
    w.push(
      `only ${s.samples} sample(s) collected: the median is shaky. Raise timeBudgetMs.`,
    );
  }
  if (s.median < 1) {
    w.push(
      `${s.median.toFixed(2)}ns per op is suspiciously close to zero: the body may have been ` +
        `optimized away. Make the benchmark return a value that depends on the work.`,
    );
  }
  if (s.growth && !s.growth.work && s.growth.r2 < 0.8) {
    w.push(
      `the times don't follow a clean curve across sizes (fit ${s.growth.r2.toFixed(2)}), so ` +
        `${bigO(s.growth.exponent)} is a guess. Use sizes further apart, or bigger ones.`,
    );
  }
  if (s.batch >= MAX_BATCH) {
    w.push(
      `batch size hit its ceiling: this function is too fast to time on its own. ` +
        `Benchmark a bigger unit of work.`,
    );
  }
  return w;
}

/** Read `--flag value` or `--flag=value` from argv. Returns undefined if absent. */
export function argValue(flag: string, argv: string[] = process.argv): string | undefined {
  const i = argv.indexOf(flag);
  if (i !== -1) {
    const next = argv[i + 1];
    // Guard against `--baseline --update` swallowing the next flag as a value.
    if (next !== undefined && !next.startsWith("--")) return next;
  }
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

/**
 * Split CLI args into bench files and flags to pass through to each file.
 * Flags that take a value keep it, so `--baseline out.json` never gets
 * mistaken for a bench file named out.json.
 */
export function splitArgs(argv: string[]): { files: string[]; flags: string[] } {
  const files: string[] = [];
  const flags: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--baseline" || a === "--threshold") {
      flags.push(a);
      if (argv[i + 1] !== undefined) flags.push(argv[++i]);
    } else if (a.startsWith("-")) {
      flags.push(a);
    } else {
      files.push(a);
    }
  }
  return { files, flags };
}

/**
 * Parse a threshold, rejecting junk. A NaN threshold would silently disable the
 * guard entirely (every comparison against NaN is false), so bad input must throw
 * rather than quietly pass every build.
 */
export function parseThreshold(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(
      `benchguard: invalid threshold ${JSON.stringify(raw)}. Expected a number >= 0, e.g. 0.15 for 15%.`,
    );
  }
  return n;
}

export type Status = "ok" | "regressed" | "improved" | "new";

export interface Comparison {
  name: string;
  /** Baseline median ns, or null if this benchmark is new. */
  baseline: number | null;
  /** Current median ns. */
  current: number;
  /** Relative change as a fraction (+0.2 = 20% slower), or null if new. */
  delta: number | null;
  /** Combined relative measurement noise as a fraction. A change smaller than this is untrustworthy. */
  noiseFloor: number | null;
  status: Status;
  /** How much slower this machine is than when the baseline was recorded (2 = half speed). */
  machine?: number;
  /** For scale() benchmarks: the O() class before and after. */
  growthBefore?: string;
  growthAfter?: string;
  /** For scale() benchmarks: estimated slowdown vs the baseline at 10x the largest size. */
  at10x?: number;
  /** For a growth regression found by counting: the line behind it, and its steps before and after. */
  line?: string;
  code?: string;
  steps?: number;
  stepsBefore?: number;
  /** For a regression: "time" if it's slower now, "growth" if it will be slower as data grows. */
  reason?: "time" | "growth";
}

/** A growth exponent must rise this much to count. Noise moves it by about 0.05. */
const GROWTH_JUMP = 0.5;

/**
 * Compare one current measurement against its baseline.
 * A regression is flagged only when the slowdown clears BOTH the threshold
 * AND the combined measurement noise. This is what stops flaky CI failures.
 */
export function compareOne(
  name: string,
  base: Stats | undefined,
  cur: Stats,
  threshold: number,
): Comparison {
  if (!base) {
    const growthAfter = cur.growth && growthLabel(cur.growth);
    return { name, baseline: null, current: cur.median, delta: null, noiseFloor: null, status: "new", growthAfter };
  }
  // Baselines from 0.3.0 and older have no reference numbers: compare raw times.
  const adjusted =
    base.norm !== undefined && cur.norm !== undefined && base.ref !== undefined && base.normRme !== undefined && cur.normRme !== undefined;
  // Express both in the baseline machine's speed, so the shown times and delta agree.
  const before = adjusted ? base.norm! * base.ref! : base.median;
  const after = adjusted ? cur.norm! * base.ref! : cur.median;
  const delta = after / before - 1;
  const noiseFloor = adjusted ? (base.normRme! + cur.normRme!) / 100 : (base.rme + cur.rme) / 100;
  const out: Comparison = { name, baseline: before, current: after, delta, noiseFloor, status: "ok" };
  if (adjusted) out.machine = cur.ref! / base.ref!;
  if (delta > threshold && delta > noiseFloor) {
    out.status = "regressed";
    out.reason = "time";
  } else if (delta < -threshold && -delta > noiseFloor) {
    out.status = "improved";
  }

  if (base.growth && cur.growth) {
    // Counts decide, because they don't wobble. The timer only gets a say when the
    // time really changed and the counts didn't: that's work the counter can't see,
    // like sorting, regular expressions or copying with a spread.
    const was = base.growth.work;
    const now = cur.growth.work;
    const counted = was && now && (out.status === "ok" || Math.abs(now.exponent - was.exponent) >= GROWTH_JUMP);
    const [from, to] = counted ? [was, now] : [base.growth, cur.growth];
    const jump = to.exponent - from.exponent;
    const trusted = from.r2 >= 0.8 && to.r2 >= 0.8;
    out.growthBefore = bigO(from.exponent);
    out.growthAfter = bigO(to.exponent);
    if (counted && jump >= GROWTH_JUMP) {
      out.line = now.line;
      out.code = now.code;
      out.steps = now.steps[now.steps.length - 1];
      out.stepsBefore = was.steps[was.steps.length - 1];
    }
    // Same size ratio both runs, so 10x more data multiplies today's ratio by 10^jump.
    out.at10x = (1 + delta) * 10 ** jump;
    // A worse growth curve fails even when it's barely slower at test sizes:
    // that's the time bomb that only goes off on production data.
    if (trusted && jump >= GROWTH_JUMP && out.status !== "regressed") {
      out.status = "regressed";
      out.reason = "growth";
    } else if (trusted && jump <= -GROWTH_JUMP && out.status === "ok") {
      out.status = "improved";
    }
  } else if (cur.growth) {
    out.growthAfter = growthLabel(cur.growth);
  }
  return out;
}

/** "16.6x slower" for big changes, "+12.0%" for small ones. */
export function formatChange(delta: number | null): string {
  if (delta === null) return "new";
  const ratio = 1 + delta;
  if (ratio >= 2) return `${ratio.toFixed(1)}x slower`;
  if (ratio <= 0.5) return `${(1 / ratio).toFixed(1)}x faster`;
  return `${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1)}%`;
}

/** "~170x" for a projection: precise enough to sting, not pretending to be exact. */
function formatTimes(x: number): string {
  return x >= 10 ? `~${Math.round(x)}x` : `~${x.toFixed(1)}x`;
}

export interface RunOptions extends MeasureOptions {
  /** Baseline file path. Default "benchguard.baseline.json". */
  baseline?: string;
  /** Fail threshold as a fraction. Default 0.1 (10% slower). */
  threshold?: number;
  /** Write/overwrite the baseline instead of comparing. Defaults to true when process args include --update. */
  update?: boolean;
  /**
   * CPU busy-spin before the first measurement (ms). Ramps CPU turbo/frequency
   * so the first benchmark isn't penalized by cold-start, the single biggest
   * source of phantom regressions between --update and compare. Default 300.
   */
  globalWarmupMs?: number;
}

interface BaselineFile {
  version: 1;
  createdAt: string;
  benchmarks: Record<string, Stats>;
}

export function formatTime(ns: number): string {
  if (ns < 1e3) return `${ns.toFixed(1)} ns`;
  if (ns < 1e6) return `${(ns / 1e3).toFixed(2)} µs`;
  if (ns < 1e9) return `${(ns / 1e6).toFixed(2)} ms`;
  return `${(ns / 1e9).toFixed(2)} s`;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

const GROWTH_ORDER = ["O(1)", "O(n)", "O(n²)", "O(n³)", "worse than O(n³)"];

function growthChanged(r: Comparison): boolean {
  return !!r.growthBefore && !!r.growthAfter && r.growthBefore !== r.growthAfter;
}

/** "At 10x the data: ~170x slower than before." */
function projection(r: Comparison): string {
  const x = r.at10x ?? 1;
  return x >= 1
    ? `At 10x the data: ${formatTimes(x)} slower than before.`
    : `At 10x the data: ${formatTimes(1 / x)} faster than before.`;
}

/** "80,200 steps at the largest size, was 400" */
function stepsText(r: Comparison): string {
  const f = (n?: number) => (n ?? 0).toLocaleString("en-US");
  return `${f(r.steps)} steps at the largest size, was ${f(r.stepsBefore)}`;
}

/** One line per benchmark, plus bars and a projection for anything that got slower. */
function printResults(rows: Comparison[]): void {
  const width = Math.max(...rows.map((r) => r.name.length));
  console.log("");
  for (const r of rows) {
    const icon = r.status === "regressed" ? red("✗") : r.status === "new" ? cyan("+") : green("✓");
    const times =
      r.baseline === null ? formatTime(r.current) : `${formatTime(r.baseline)} → ${formatTime(r.current)}`;
    const change = formatChange(r.delta);
    const shown =
      r.status === "new" ? cyan("new") :
      r.status === "regressed" && r.reason === "time" ? bold(red(change)) :
      r.status === "improved" && !growthChanged(r) ? green(change) :
      dim(change);
    const label = r.growthAfter && !growthChanged(r) ? `  ${dim(r.growthAfter)}` : "";
    console.log(`  ${icon} ${pad(r.name, width)}  ${pad(times, 21)}  ${shown}${label}`);

    if (r.status === "regressed" && r.reason === "time" && r.baseline !== null) {
      const max = Math.max(r.baseline, r.current);
      const bar = (x: number) => "▇".repeat(Math.max(1, Math.round((x / max) * 30)));
      console.log(`      ${dim("before")} ${dim(bar(r.baseline))}`);
      console.log(`      ${dim("after ")} ${red(bar(r.current))}`);
    }
    if (growthChanged(r)) {
      const worse = GROWTH_ORDER.indexOf(r.growthAfter!) > GROWTH_ORDER.indexOf(r.growthBefore!);
      const paint = worse ? (s: string) => bold(red(s)) : green;
      console.log(
        `      ${dim("growth")} ${paint(`${r.growthBefore} → ${r.growthAfter}`)}   ${(worse ? red : green)(projection(r))}`,
      );
      if (r.line) {
        console.log(`      ${bold(r.line)}  ${dim(r.code ?? "")}`);
        console.log(`      ${dim(stepsText(r))}`);
      }
    }
  }

  const machine = rows.find((r) => r.machine !== undefined)?.machine;
  if (machine !== undefined && (machine > 1.15 || machine < 0.87)) {
    const how = machine > 1 ? `${machine.toFixed(1)}x slower` : `${(1 / machine).toFixed(1)}x faster`;
    console.log(dim(`\n  This machine is running ${how} than when the baseline was recorded. The times above are adjusted for that.`));
  }
}

/**
 * Render results as GitHub-flavored markdown. In GitHub Actions this lands on
 * the run's summary page, and in the PR comment, where people actually look.
 */
export function summaryMarkdown(rows: Comparison[], threshold: number, title: string): string {
  const slower = rows.filter((r) => r.status === "regressed").length;
  const pct = (threshold * 100).toFixed(0);
  const result = (r: Comparison) => {
    const word =
      r.status === "regressed" ? "🔴 slower" :
      r.status === "improved" ? "🟢 faster" :
      r.status === "new" ? "new" : "ok";
    if (growthChanged(r)) return `${word}, ${r.growthBefore} → ${r.growthAfter}`;
    return r.growthAfter ? `${word}, ${r.growthAfter}` : word;
  };
  // A "|" in a benchmark name would split the table cell.
  const cell = (s: string) => s.replace(/\|/g, "\\|");
  const warnings = rows
    .filter((r) => r.reason === "growth" || (growthChanged(r) && r.status === "regressed"))
    .map(
      (r) =>
        `> ⚠️ **${cell(r.name)}** went from ${r.growthBefore} to ${r.growthAfter}. ` +
        `At 10x the data it would be **${formatTimes(r.at10x ?? 1)} slower** than before.` +
        (r.line ? `\n>\n> \`${r.line}\`: \`${(r.code ?? "").replace(/`/g, "'")}\`, ${stepsText(r)}.` : ""),
    );
  return [
    `### ${slower ? "🔴" : "✅"} benchguard: ${cell(title)}`,
    "",
    !slower ? `Nothing got more than ${pct}% slower.`
      : warnings.length ? `**${slower} benchmark(s) got slower.**`
      : `**${slower} benchmark(s) got more than ${pct}% slower.**`,
    "",
    "| benchmark | before | after | change | result |",
    "| --- | ---: | ---: | ---: | --- |",
    ...rows.map(
      (r) =>
        `| ${cell(r.name)} | ${r.baseline === null ? "-" : formatTime(r.baseline)} | ` +
        `${formatTime(r.current)} | ${formatChange(r.delta)} | ${result(r)} |`,
    ),
    "",
    ...(warnings.length ? [...warnings, ""] : []),
    "",
  ].join("\n");
}

function readBaseline(path: string): Record<string, Stats> {
  return (JSON.parse(readFileSync(path, "utf8")) as BaselineFile).benchmarks ?? {};
}

function writeBaseline(path: string, benchmarks: Record<string, Stats>): void {
  const file: BaselineFile = { version: 1, createdAt: new Date().toISOString(), benchmarks };
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
}

function printRecorded(current: Record<string, Stats>): void {
  const width = Math.max(...Object.keys(current).map((n) => n.length));
  console.log("");
  for (const [name, s] of Object.entries(current)) {
    const time = formatTime(s.norm !== undefined && s.ref !== undefined ? s.norm * s.ref : s.median);
    const growth = s.growth ? `  ${dim(growthLabel(s.growth))}` : "";
    console.log(`  ${green("●")} ${pad(name, width)}  ${pad(time, 10)}${growth}`);
  }
}

/**
 * Run all registered benchmarks. Compares against the baseline and sets a
 * non-zero exit code on regression, or writes the baseline when update is set.
 */
export async function run(opts: RunOptions = {}): Promise<Comparison[] | undefined> {
  // CLI flag beats env var beats the value hardcoded in the script. This is what
  // lets one benchmark file serve both local runs and CI without being edited.
  const path =
    argValue("--baseline") ??
    process.env.BENCHGUARD_BASELINE ??
    opts.baseline ??
    "benchguard.baseline.json";
  const threshold = parseThreshold(
    argValue("--threshold") ?? process.env.BENCHGUARD_THRESHOLD,
    opts.threshold ?? 0.1,
  );
  const update = opts.update ?? process.argv.includes("--update");
  const ci = !!process.env.CI;
  // Tells the CLI this file loaded and reached run(), as opposed to crashing on import.
  if (process.env.BENCHGUARD_REPORT) appendSummary("");

  if (registry.length === 0) {
    console.error("benchguard: no benchmarks registered (call bench() or scale() before run())");
    process.exitCode = 1;
    return;
  }

  // The CLI's counting pass: count, save, and time nothing. See startCounting() for why it's separate.
  const countOut = process.env.BENCHGUARD_COUNT_OUT;
  if (countOut) {
    const work: Record<string, Work> = {};
    for (const b of registry) if ("setup" in b) work[b.name] = await countWork(b.setup, b.sizes);
    writeFileSync(countOut, JSON.stringify(work));
    return;
  }
  const countsPath = process.env.BENCHGUARD_COUNTS;
  const counts: Record<string, Work> =
    countsPath && existsSync(countsPath) ? JSON.parse(readFileSync(countsPath, "utf8")) : {};

  // Spin the CPU to a steady clock before the first real measurement.
  {
    const spinNs = BigInt(Math.round((opts.globalWarmupMs ?? 300) * 1e6));
    const t0 = process.hrtime.bigint();
    let x = 0;
    while (process.hrtime.bigint() - t0 < spinNs) x += Math.sqrt(x + 1);
    _sink = x;
  }

  const tty = !!process.stdout.isTTY;
  const current: Record<string, Stats> = {};
  for (const b of registry) {
    const label = `  measuring ${b.name}${"sizes" in b ? ` at ${b.sizes.length} sizes` : ""}...`;
    if (tty) process.stdout.write(dim(label));
    else console.log(label);
    const s = "setup" in b ? await measureScale(b, opts) : await measure(b.fn, opts);
    if (tty) process.stdout.write("\r\x1b[2K");
    if (s.growth && counts[b.name]) s.growth.work = counts[b.name];
    current[b.name] = s;
    for (const w of trustWarnings(s)) console.log(yellow(`  ! ${b.name}: ${w}`));
  }

  if (update) {
    // Merge, never replace: several bench files share one baseline, and
    // replacing it would silently drop every other file's numbers. Those
    // benchmarks would then show up as "new" and pass no matter how slow.
    let existing: Record<string, Stats> = {};
    if (existsSync(path)) {
      try {
        existing = readBaseline(path);
      } catch {
        console.log(`  note: ${path} was unreadable, starting it fresh`);
      }
    }
    const benchmarks = { ...existing, ...current };
    writeBaseline(path, benchmarks);
    printRecorded(current);
    console.log(
      dim(`\nBaseline written to ${path} (${registry.length} recorded, ${Object.keys(benchmarks).length} total)`),
    );
    return;
  }

  if (!existsSync(path)) {
    if (ci) {
      console.log(`\nNo baseline at ${path}, so there's nothing to compare against yet.`);
      appendSummary(
        "### ✅ benchguard is set up\n\n" +
          "There's no baseline from the base branch yet, so nothing was compared this time. " +
          "Once this merges, every PR gets measured against it.\n\n",
      );
    } else {
      // First local run: this run becomes the baseline, no extra command needed.
      writeBaseline(path, current);
      printRecorded(current);
      console.log(`\nNo baseline yet, so this run is now the baseline ${dim(`(${path})`)}.`);
      console.log("Change some code and run it again to compare.");
    }
    return;
  }

  let baseline: Record<string, Stats>;
  try {
    baseline = readBaseline(path);
  } catch (e) {
    console.error(`benchguard: could not read baseline ${path}: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  const comparisons = registry.map((b) =>
    compareOne(b.name, baseline[b.name], current[b.name], threshold),
  );
  printResults(comparisons);

  // A benchmark added since the baseline was recorded joins it on its first local run.
  const added = registry.filter((b) => !baseline[b.name]);
  if (added.length && !ci) {
    writeBaseline(path, { ...baseline, ...Object.fromEntries(added.map((b) => [b.name, current[b.name]])) });
    console.log(dim(`\n  Saved ${added.length} new benchmark(s) to the baseline.`));
  }

  const regressed = comparisons.filter((c) => c.status === "regressed");
  if (regressed.length) {
    console.error(bold(red(`\n✗ ${regressed.length} benchmark(s) got slower.`)));
    console.error(
      dim(
        ci
          ? "  If this slowdown is on purpose, merge anyway. Later PRs compare against the new base."
          : "  If this slowdown is on purpose, re-record the baseline with --update.",
      ),
    );
    process.exitCode = 1;
  } else {
    console.log(green("\n✓ no regressions"));
  }

  const title = relative(process.cwd(), process.argv[1] ?? "").replace(/\\/g, "/") || "benchmarks";
  appendSummary(summaryMarkdown(comparisons, threshold, title));
  return comparisons;
}

/**
 * Append to the GitHub Actions run summary page, and to the report the CLI
 * turns into a PR comment. A no-op when neither is set.
 */
function appendSummary(markdown: string): void {
  for (const file of [process.env.GITHUB_STEP_SUMMARY, process.env.BENCHGUARD_REPORT]) {
    if (!file) continue;
    try {
      appendFileSync(file, markdown);
    } catch (e) {
      console.error(`  note: could not write ${file}: ${(e as Error).message}`);
    }
  }
}
