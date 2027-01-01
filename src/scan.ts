import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changesSince, copyOfBefore, isCode, type Before, type Changes } from "./before.js";
import { commentOnPr } from "./comment.js";
import { bold, dim, green, red, yellow } from "./color.js";
import { TEST_PATH } from "./paths.js";
import type { Finding, Row } from "./preload.js";

const PRELOAD = new URL("./preload.js", import.meta.url).href;

interface Run {
  rows: Row[];
  failed: boolean;
  output: string;
}

/** Run the project's tests with the scan loaded into them. `watch` is what to count in an old version of the code. */
function runTests(cwd: string, watch?: string[]): Run {
  const out = mkdtempSync(join(tmpdir(), "benchguard-scan-"));
  try {
    const watchFile = join(out, "watch.json");
    if (watch) writeFileSync(watchFile, JSON.stringify(watch));
    const r = spawnSync("npm test", {
      shell: true,
      cwd,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import "${PRELOAD}"`.trim(),
        BENCHGUARD_SCAN_OUT: out,
        ...(watch && { BENCHGUARD_SCAN_WATCH: watchFile }),
      },
    });
    const rows = readdirSync(out)
      .filter((f) => f.endsWith(".jsonl"))
      .flatMap((f) => readFileSync(join(out, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row));
    return { rows, failed: r.status !== 0, output: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const wasScanned = (rows: Row[]) => rows.some((x) => "checked" in x || "skipped" in x || "unfinished" in x);
// Jest reports full paths. Started from a link or a Windows short path (RUNNER~1), ours would never match.
const here = () => realpathSync.native(process.cwd());

/**
 * Run the project's own tests, grow the lists they use, and print the lines
 * whose work grows much faster than the data. Exits 0 even with findings:
 * whether a list ever gets long is for a person to judge.
 */
export function scan(): number {
  console.log(dim("\n  running your tests..."));
  const { rows, failed, output } = runTests(here());
  if (wasScanned(rows)) {
    report(rows, failed);
    return 0;
  }
  return nothing(rows, failed, output);
}

function nothing(rows: Row[], failed: boolean, output: string): number {
  if (failed) {
    console.error(output.trim().split("\n").slice(-40).join("\n"));
    console.error(red("\n✗ `npm test` failed before any test passed a list to your code, so nothing was checked."));
    return 1;
  }
  console.log(`\n  Nothing was checked: ${whyNothing(rows)}`);
  return 0;
}

/** A line that wasn't slow before this change, as far as that could be counted. */
interface NewLine extends Finding {
  /** What the same call took before. */
  before?: number;
  /** "unsure" when the old version couldn't be run on it. That's never claimed on a pull request. */
  why: "slower" | "added" | "unsure";
}

/**
 * Only what this change made slow. If none of the files a call ran have
 * changed, it did just as badly before. The rest is counted again on the old
 * version of the code, with the same calls.
 */
export async function scanSince(ref: string): Promise<number> {
  const cwd = here();
  let changes: Changes;
  try {
    changes = changesSince(ref, cwd);
  } catch (e) {
    console.error(red(`\n✗ can't tell what changed since ${ref}: ${(e as Error).message.split("\n")[0]}`));
    console.error("  In CI, check out the whole history: `fetch-depth: 0` for actions/checkout.");
    return 1;
  }
  if (![...changes.changed].some(isCode)) {
    console.log(`\n  ${green("✓ No code changed")} since ${ref}, only tests or other files.`);
    await say([]);
    return 0;
  }
  console.log(dim("\n  running your tests..."));
  const now = runTests(cwd);
  if (!wasScanned(now.rows)) return nothing(now.rows, now.failed, now.output);

  const findings = now.rows.flatMap((x) => ("finding" in x ? [x.finding] : []));
  const lines = new Map<string, Finding[]>();
  for (const f of findings) lines.set(f.line, [...(lines.get(f.line) ?? []), f]);
  const isTouched = (f: Finding) => f.files.some((path) => changes.changed.has(path) || !changes.known.has(path));
  const maybe = [...lines.values()].filter((all) => all.every(isTouched));
  let news: NewLine[] = [];
  if (maybe.length) {
    console.log(dim("  running them again on the old version of your code..."));
    news = compareWithBefore(maybe, changes);
  }
  console.log("");
  news.sort((a, b) => b.steps - a.steps);
  const fresh = news.filter((x) => x.why !== "unsure");
  const unsure = news.filter((x) => x.why === "unsure");
  for (const x of [...fresh, ...unsure]) show(x);
  const old = lines.size - news.length;
  const checked = new Set(now.rows.flatMap((x) => ("checked" in x ? [x.checked] : []))).size;
  const head = fresh.length
    ? `This change makes ${fresh.length} ${fresh.length === 1 ? "line" : "lines"} slow on long lists.`
    : now.failed || !checked || unsure.length
      ? "Nothing found so far, but this isn't an all clear."
      : green("✓ This change doesn't make anything slow on long lists.");
  console.log(`  ${head} ${dim(`${checked} functions checked${old ? `, ${old} ${old === 1 ? "line was" : "lines were"} already slow before` : ""}.`)}`);
  if (unsure.length)
    console.log(yellow(`  ! couldn't count ${unsure.length} of these in the old version of your code, so ${unsure.length === 1 ? "it" : "they"} may not be new.`));
  if (now.failed) console.log(yellow("  ! some of your tests failed, so code they didn't reach wasn't checked."));
  await say(fresh);
  return 0;
}

/** The same line in the old version: the same code in the same file, or anywhere if it's not something short like `});`. */
const isSameLine = (a: Finding, b: Finding) =>
  !!a.code && a.code === b.code && (a.code.length >= 25 || a.line.replace(/:\d+$/, "") === b.line.replace(/:\d+$/, ""));

/** Which of these lines weren't slow before, or not nearly as slow. */
function compareWithBefore(lines: Finding[][], changes: Changes): NewLine[] {
  const rows: Row[] = [];
  const rowsFor = (f: Finding) => rows.flatMap((x) => ("was" in x && x.was === f.id ? [x] : []));
  // The same call can have been slow because of another line. Then twice the steps is news.
  const isOld = (f: Finding) =>
    rowsFor(f).some((x) => x.slow && (!x.steps || f.steps <= x.steps * 2)) ||
    rows.some((x) => "finding" in x && isSameLine(f, x.finding) && f.steps <= x.finding.steps * 2);
  let left = lines;
  let ran = false;
  const run = (before: Before) => {
    const { rows: more } = runTests(before.cwd, left.flat().map((f) => f.id));
    ran ||= wasScanned(more);
    rows.push(...more);
    left = left.filter((all) => !all.some(isOld));
  };
  try {
    const before = copyOfBefore(changes);
    try {
      run(before);
      // Its own tests didn't show it. Maybe it was slow already, and the new tests are the first to get there.
      if (left.length && [...changes.changed].some((path) => TEST_PATH.test(path))) {
        before.useNewTests();
        run(before);
      }
    } finally {
      before.remove();
    }
  } catch (e) {
    console.log(yellow(`  ! couldn't run the old version: ${(e as Error).message.split("\n")[0]}`));
  }
  const existed = new Set(rows.flatMap((x) => ("exists" in x ? [x.exists] : [])));
  return left.map((all) => {
    // Show the call with something to compare with, if there is one, and the most steps.
    const steps = (f: Finding) => Math.max(0, ...rowsFor(f).map((x) => x.steps));
    const [top] = [...all].sort((a, b) => Number(steps(b) > 0) - Number(steps(a) > 0) || b.steps - a.steps);
    const why = steps(top) ? "slower" : ran && !existed.has(top.id.split(" ")[0]) ? "added" : "unsure";
    return { ...top, before: steps(top) || undefined, why };
  });
}

const count = (n: number) => Math.round(n).toLocaleString("en-US");
/** The other end of the scale, to show where this goes. */
const LATER = 100;

function show(x: Finding & Partial<NewLine>): void {
  console.log(`  ${red("✗")} ${bold(x.line)}   ${red("O(n²)")}`);
  if (x.code) console.log(`      ${x.code}`);
  const was = x.before ? `, was ${count(x.before)}` : x.why === "added" ? ", new in this change" : x.why ? ", may not be new" : "";
  console.log(dim(`      ${count(x.size)} items      ${count(x.steps)} steps${was}`));
  console.log(dim(`      ${count(x.size * LATER)} items   about ${count(x.steps * LATER ** 2)} steps`));
  console.log(dim(`      found by growing ${x.input} in ${x.fn}()\n`));
}

/** On a pull request, say it where the reviewer is looking. Silent when there's nothing, unless an earlier push had something. */
async function say(lines: NewLine[]): Promise<void> {
  const markdown = lines.length
    ? [
        `### 🔴 benchguard: this change makes ${lines.length} ${lines.length === 1 ? "line" : "lines"} slow on long lists`,
        ...lines.map((x) =>
          [
            `**\`${x.line}\`** is O(n²) now.`,
            ...(x.code ? ["```js", x.code, "```"] : []),
            "| items | steps before | steps now |",
            "| ---: | ---: | ---: |",
            `| ${count(x.size)} | ${x.before ? count(x.before) : "new code"} | ${count(x.steps)} |`,
            `| ${count(x.size * LATER)} | | about ${count(x.steps * LATER ** 2)} |`,
            "",
            `Counted by growing \`${x.input}\` in \`${x.fn}()\`, called the way your own tests call it. If that list never gets long, ignore this.`,
          ].join("\n"),
        ),
      ].join("\n\n")
    : "✅ benchguard: nothing in this pull request gets slow on long lists any more.";
  if (lines.length && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  await commentOnPr("<!-- benchguard scan -->", markdown, "Steps counted, not timed, by", { onlyUpdate: !lines.length });
}

/** Never let "couldn't look" read like "nothing wrong". */
function whyNothing(rows: Row[]): string {
  for (const x of rows) if ("unsupported" in x) return `${x.unsupported} isn't supported.`;
  if (rows.length)
    return (
      "no test passed a list straight to one of your functions." +
      ("registerHooks" in Module || rows.some((x) => "vitest" in x) ? "" : " Tests written as ES modules also need Node 22.15 or newer.")
    );
  return "benchguard couldn't follow your tests. It works with Jest, Vitest, Mocha, Jasmine, tape, AVA and node --test, but not with Bun, or with Vitest's browser mode and vmThreads and vmForks pools.";
}

function report(rows: Row[], failed: boolean): void {
  const byLine = new Map<string, Finding>();
  for (const r of rows)
    if ("finding" in r && r.finding.steps > (byLine.get(r.finding.line)?.steps ?? 0)) byLine.set(r.finding.line, r.finding);
  console.log("");
  for (const x of [...byLine.values()].sort((a, b) => b.steps - a.steps)) show(x);
  const names = (kind: "checked" | "skipped" | "unfinished") =>
    new Set((rows as Record<string, string>[]).flatMap((r) => (kind in r ? [r[kind]] : [])));
  const done = names("checked");
  const checked = done.size;
  const skipped = [...names("skipped")].filter((x) => !done.has(x)).length;
  const unfinished = [...names("unfinished")];
  const n = byLine.size;
  const head = n
    ? `${n} ${n === 1 ? "line" : "lines"} to look at.`
    : unfinished.length || failed
      ? "Nothing found so far, but this isn't an all clear."
      : checked
        ? green("✓ No lines that blow up as your data grows.")
        : "Nothing could be checked.";
  console.log(`  ${head} ${dim(`${checked} functions checked, ${skipped} skipped (async, or failed on longer lists).`)}`);
  if (unfinished.length) console.log(yellow(`  ! ran out of time on ${unfinished.length}: ${unfinished.slice(0, 8).join(", ")}`));
  if (failed)
    console.log(
      yellow("  ! some of your tests failed, so code they didn't reach wasn't checked. If they pass on their own, they\n") +
        yellow("    probably have a time or memory limit, and counting steps uses more of both."),
    );
}
