import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";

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
}

export type BenchFn = () => unknown | Promise<unknown>;

interface Benchmark {
  name: string;
  fn: BenchFn;
}

const registry: Benchmark[] = [];

/** Register a benchmark. Sync or async functions both work. */
export function bench(name: string, fn: BenchFn): void {
  if (registry.some((b) => b.name === name)) {
    throw new Error(`benchguard: duplicate benchmark name "${name}"`);
  }
  registry.push({ name, fn });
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
  if (s.rme > 10) {
    w.push(
      `very noisy (±${s.rme.toFixed(1)}%): any regression smaller than that is invisible. ` +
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
}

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
    return { name, baseline: null, current: cur.median, delta: null, noiseFloor: null, status: "new" };
  }
  // Baselines from 0.3.0 and older have no reference numbers: compare raw times.
  const adjusted =
    base.norm !== undefined && cur.norm !== undefined && base.ref !== undefined && base.normRme !== undefined && cur.normRme !== undefined;
  // Express both in the baseline machine's speed, so the shown times and delta agree.
  const before = adjusted ? base.norm! * base.ref! : base.median;
  const after = adjusted ? cur.norm! * base.ref! : cur.median;
  const delta = after / before - 1;
  const noiseFloor = adjusted ? (base.normRme! + cur.normRme!) / 100 : (base.rme + cur.rme) / 100;
  let status: Status = "ok";
  if (delta > threshold && delta > noiseFloor) status = "regressed";
  else if (delta < -threshold && -delta > noiseFloor) status = "improved";
  return { name, baseline: before, current: after, delta, noiseFloor, status };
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

function formatDelta(r: Comparison): string {
  return r.delta === null ? "-" : `${r.delta >= 0 ? "+" : ""}${(r.delta * 100).toFixed(1)}%`;
}

function printTable(rows: Comparison[]): void {
  const cols = {
    name: Math.max(4, ...rows.map((r) => r.name.length)),
    base: 12,
    cur: 12,
    delta: 9,
  };
  const head =
    pad("name", cols.name) + "  " + pad("baseline", cols.base) + "  " +
    pad("current", cols.cur) + "  " + pad("delta", cols.delta) + "  status";
  console.log("\n" + head);
  console.log("-".repeat(head.length));
  for (const r of rows) {
    const mark =
      r.status === "regressed" ? "✗ SLOWER" :
      r.status === "improved" ? "✓ faster" :
      r.status === "new" ? "＋ new" : "ok";
    console.log(
      pad(r.name, cols.name) + "  " +
      pad(r.baseline === null ? "-" : formatTime(r.baseline), cols.base) + "  " +
      pad(formatTime(r.current), cols.cur) + "  " +
      pad(formatDelta(r), cols.delta) + "  " + mark,
    );
  }
}

/**
 * Render results as a GitHub-flavored markdown table. In GitHub Actions this
 * lands on the run's summary page, where people actually look, instead of
 * being buried in a log nobody opens.
 */
export function summaryMarkdown(rows: Comparison[], threshold: number, title: string): string {
  const slower = rows.filter((r) => r.status === "regressed").length;
  const pct = (threshold * 100).toFixed(0);
  const result = (r: Comparison) =>
    r.status === "regressed" ? "🔴 slower" :
    r.status === "improved" ? "🟢 faster" :
    r.status === "new" ? "new" : "ok";
  // A "|" in a benchmark name would split the table cell.
  const cell = (s: string) => s.replace(/\|/g, "\\|");
  return [
    `### ${slower ? "🔴" : "✅"} benchguard: ${cell(title)}`,
    "",
    slower
      ? `**${slower} benchmark(s) got more than ${pct}% slower.**`
      : `Nothing got more than ${pct}% slower.`,
    "",
    "| benchmark | before | after | change | result |",
    "| --- | ---: | ---: | ---: | --- |",
    ...rows.map(
      (r) =>
        `| ${cell(r.name)} | ${r.baseline === null ? "-" : formatTime(r.baseline)} | ` +
        `${formatTime(r.current)} | ${formatDelta(r)} | ${result(r)} |`,
    ),
    "",
    "",
  ].join("\n");
}

function readBaseline(path: string): Record<string, Stats> {
  return (JSON.parse(readFileSync(path, "utf8")) as BaselineFile).benchmarks ?? {};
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

  if (registry.length === 0) {
    console.error("benchguard: no benchmarks registered (call bench() before run())");
    process.exitCode = 1;
    return;
  }

  // Spin the CPU to a steady clock before the first real measurement.
  // ponytail: one warm-up spin handles cold-start; for steady-state run-to-run
  // drift, run each benchmark in its own process invocation (see roadmap).
  {
    const spinNs = BigInt(Math.round((opts.globalWarmupMs ?? 300) * 1e6));
    const t0 = process.hrtime.bigint();
    let x = 0;
    while (process.hrtime.bigint() - t0 < spinNs) x += Math.sqrt(x + 1);
    _sink = x;
  }

  const current: Record<string, Stats> = {};
  for (const b of registry) {
    process.stdout.write(`  measuring ${b.name} ... `);
    const s = await measure(b.fn, opts);
    current[b.name] = s;
    console.log(`${formatTime(s.median)}/op  ±${s.rme.toFixed(1)}%`);
    for (const w of trustWarnings(s)) console.log(`      ! ${w}`);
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
    const file: BaselineFile = { version: 1, createdAt: new Date().toISOString(), benchmarks };
    writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
    console.log(
      `\nBaseline written to ${path} ` +
        `(${registry.length} recorded, ${Object.keys(benchmarks).length} total)`,
    );
    return;
  }

  if (!existsSync(path)) {
    if (process.env.CI) {
      console.log(`\nNo baseline at ${path}, so there's nothing to compare against yet.`);
      appendSummary(
        "### ✅ benchguard is set up\n\n" +
          "There's no baseline from the base branch yet, so nothing was compared this time. " +
          "Once this merges, every PR gets measured against it.\n\n",
      );
    } else {
      console.log(`\nNo baseline at ${path}. Run with --update to record one.`);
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
  printTable(comparisons);

  const regressed = comparisons.filter((c) => c.status === "regressed");
  if (regressed.length) {
    console.error(`\n✗ ${regressed.length} regression(s) over ${(threshold * 100).toFixed(0)}% threshold`);
    console.error(
      process.env.CI
        ? "  If this slowdown is on purpose, merge anyway. Later PRs compare against the new base."
        : "  If this slowdown is on purpose, re-record the baseline with --update.",
    );
    process.exitCode = 1;
  } else {
    console.log("\n✓ no regressions");
  }

  const title = relative(process.cwd(), process.argv[1] ?? "").replace(/\\/g, "/") || "benchmarks";
  appendSummary(summaryMarkdown(comparisons, threshold, title));
  return comparisons;
}

/** Append to the GitHub Actions run summary page. A no-op outside Actions. */
function appendSummary(markdown: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    appendFileSync(file, markdown);
  } catch (e) {
    console.error(`  note: could not write the GitHub summary: ${(e as Error).message}`);
  }
}
