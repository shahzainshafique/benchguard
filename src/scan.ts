import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bold, dim, green, red, yellow } from "./color.js";
import type { Finding, Row } from "./preload.js";

const PRELOAD = new URL("./preload.js", import.meta.url).href;

/**
 * Run the project's own tests, grow the lists they use, and print the lines
 * whose work grows much faster than the data. Exits 0 even with findings:
 * whether a list ever gets long is for a person to judge.
 */
export function scan(): number {
  const out = mkdtempSync(join(tmpdir(), "benchguard-scan-"));
  try {
    console.log(dim("\n  running your tests..."));
    const r = spawnSync("npm test", {
      shell: true,
      // Jest reports full paths. Started from a link or a Windows short path (RUNNER~1), ours would never match.
      cwd: realpathSync.native(process.cwd()),
      encoding: "utf8",
      maxBuffer: 1 << 28,
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import "${PRELOAD}"`.trim(),
        BENCHGUARD_SCAN_OUT: out,
      },
    });
    const failed = r.status !== 0;
    const rows = readdirSync(out).filter((f) => f.endsWith(".jsonl")).flatMap((f) =>
      readFileSync(join(out, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row),
    );
    if (rows.some((x) => "checked" in x || "skipped" in x || "unfinished" in x)) {
      report(rows, failed);
      return 0;
    }
    if (failed) {
      console.error(`${r.stdout}${r.stderr}`.trim().split("\n").slice(-40).join("\n"));
      console.error(red("\n✗ `npm test` failed before any test passed a list to your code, so nothing was checked."));
      return 1;
    }
    console.log(`\n  Nothing was checked: ${whyNothing(rows)}`);
    return 0;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** Never let "couldn't look" read like "nothing wrong". */
function whyNothing(rows: Row[]): string {
  for (const x of rows) if ("unsupported" in x) return `${x.unsupported} isn't supported.`;
  if (rows.length)
    return (
      "no test passed a list straight to one of your functions." +
      ("registerHooks" in Module ? "" : " Tests written as ES modules also need Node 22.15 or newer.")
    );
  return "benchguard couldn't follow your tests. It works with Jest, Mocha, Jasmine, tape, AVA and node --test, but not Vitest or Bun yet.";
}

function report(rows: Row[], failed: boolean): void {
  const byLine = new Map<string, Finding>();
  for (const r of rows)
    if ("finding" in r && r.finding.steps > (byLine.get(r.finding.line)?.steps ?? 0)) byLine.set(r.finding.line, r.finding);
  const f = (n: number) => Math.round(n).toLocaleString("en-US");
  console.log("");
  for (const x of [...byLine.values()].sort((a, b) => b.steps - a.steps)) {
    console.log(`  ${red("✗")} ${bold(x.line)}   ${red("O(n²)")}`);
    if (x.code) console.log(`      ${x.code}`);
    console.log(dim(`      ${f(x.size)} items      ${f(x.steps)} steps`));
    console.log(dim(`      ${f(x.size * 100)} items   about ${f(x.steps * 100 ** 2)} steps`));
    console.log(dim(`      found by growing ${x.input} in ${x.fn}()\n`));
  }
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
        yellow("    probably have a time limit: counting steps makes everything slower."),
    );
}
