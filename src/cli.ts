#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { splitArgs } from "./index.js";
import { bold, yellow } from "./color.js";
import { commentOnPr } from "./comment.js";
import { scan, scanSince } from "./scan.js";

const HELP = `benchguard: fail CI when your code gets slower

  npx benchguard init          create a starter benchmark and a GitHub workflow
  npx benchguard               run every *.bench.* file in ./bench
  npx benchguard <files...>    run specific bench files
  npx benchguard scan          no benchmarks needed: run your tests with longer lists
                               and name the lines that get slow
  npx benchguard scan --since main
                               only the lines your change made slow

  The first run records a baseline. Every run after that compares against it.
  TypeScript bench files run through tsx when your project has it installed.

  --update            record a new baseline instead of checking
  --baseline <path>   where the baseline lives (default benchguard.baseline.json)
  --threshold <n>     how much slower is too slow, e.g. 0.25 for 25%
`;

const BENCH_FILE = /\.bench\.[cm]?[jt]s$/;
const TS_FILE = /\.[cm]?ts$/;
const COUNTER = new URL("./count.js", import.meta.url).href;
const MARKER = "<!-- benchguard -->";

const EXAMPLE = `// A starter benchmark. Once you've seen it work, point it at a function from
// your own code: something that runs on every request, with realistic data.
import { scale, run } from "benchguard";

function findUsers(users, wanted) {
  const byId = new Map(users.map((u) => [u.id, u]));
  return wanted.map((id) => byId.get(id));
  // Try breaking it: replace the two lines above with
  //   return wanted.map((id) => users.find((u) => u.id === id));
  // then run \`npx benchguard\` again and watch it fail.
}

// scale() runs your code at several sizes and works out how the time grows,
// so it can tell you what happens when your data gets 10x bigger.
scale("find users by id", (n) => {
  const users = Array.from({ length: n }, (_, i) => ({ id: i, name: \`user \${i}\` }));
  const wanted = Array.from({ length: n }, (_, i) => (i * 7) % n);
  return () => findUsers(users, wanted);
});

await run();
`;

const WORKFLOW = `name: benchguard

on: [pull_request]

# Measures the base branch and this PR on the same machine, one after the other,
# so the only difference between the two numbers is your code.

# Lets benchguard post its results as one comment on the PR, updated on every push.
permissions:
  contents: read
  pull-requests: write

jobs:
  perf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Measure the base branch
        run: |
          git checkout --detach \${{ github.event.pull_request.base.sha }}
          npm ci
          if [ -e node_modules/benchguard ]; then
            npx benchguard --update --baseline "$RUNNER_TEMP/benchguard.json"
          else
            echo "benchguard isn't on the base branch yet, so there's nothing to compare against. Skipping."
          fi

      - name: Measure this PR
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          git checkout --detach \${{ github.event.pull_request.head.sha }}
          npm ci
          # 0.25 = fail when 25% slower. CI machines are noisy, so keep it loose.
          npx benchguard --baseline "$RUNNER_TEMP/benchguard.json" --threshold 0.25
`;

const SCAN_STEP = `
      # Your own tests again, with longer lists. Comments only when this PR makes a line slow, and that doesn't fail the build.
      - name: Look for lines this PR makes slow
        if: \${{ !cancelled() }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: npx benchguard scan --since \${{ github.event.pull_request.base.sha }}
`;

/** Does `npm test` do anything here? A new package.json has one that only prints an error. */
function hasTests(): boolean {
  try {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts?: { test?: string } };
    return !!scripts?.test && !scripts.test.includes("no test specified");
  } catch {
    return false;
  }
}

function create(path: string, content: string): void {
  if (existsSync(path)) {
    console.log(`  skip    ${path} (already exists)`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  console.log(`  create  ${path}`);
}

function init(): number {
  console.log("");
  create(join("bench", "example.bench.mjs"), EXAMPLE);
  create(join(".github", "workflows", "benchguard.yml"), hasTests() ? WORKFLOW + SCAN_STEP : WORKFLOW);
  console.log(`
Try it:
  npx benchguard    the first run records how fast your code is right now

Then open bench/example.bench.mjs, swap the Map lookup for .find() like the
comment says, and run \`npx benchguard\` again. It fails, and tells you how
much worse it gets with 10x the data. That's the point.
`);
  return 0;
}

function findBenchFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => BENCH_FILE.test(f) && !f.split(/[\\/]/).includes("node_modules"))
    .map((f) => join(dir, f))
    .sort();
}

/** tsx from the user's project, if they have it. Node can't import .ts files from a CommonJS project. */
function findTsx(): boolean {
  try {
    createRequire(join(process.cwd(), "package.json")).resolve("tsx");
    return true;
  } catch {
    return false;
  }
}

async function runAll(argv: string[]): Promise<number> {
  const { files, flags } = splitArgs(argv);
  const targets = files.length ? files : findBenchFiles("bench");
  if (targets.length === 0) {
    console.log(
      "benchguard: no bench files found in ./bench (looking for *.bench.mjs, *.bench.mts, ...).\n" +
        "  Run \`npx benchguard init\` to create one.",
    );
    return 0;
  }
  const hasTsx = targets.some((f) => TS_FILE.test(f)) && findTsx();
  // Each bench file writes its markdown to its own report; together they become the PR comment.
  // A report that never appears means the file crashed before benchguard even started.
  const dir = mkdtempSync(join(tmpdir(), "benchguard-"));
  const reports: string[] = [];
  let failed = false;
  // One file at a time, never in parallel: benchmarks fighting over the same
  // CPU would measure each other instead of your code.
  for (const [i, file] of targets.entries()) {
    const report = join(dir, `${i}.md`);
    reports.push(report);
    console.log(bold(`\n> ${file}`));
    const ts = TS_FILE.test(file);
    const node = ts && hasTsx ? ["--import", "tsx"] : [];
    // Count steps in a process of its own, because counting slows code down and would spoil
    // the timings. If this pass fails, growth falls back to the timer, and the timed run
    // below shows whatever went wrong.
    const counts = join(dir, `${i}.json`);
    spawnSync(process.execPath, [...node, "--import", COUNTER, file, ...flags], {
      stdio: "ignore",
      env: { ...process.env, BENCHGUARD_COUNT_OUT: counts },
    });
    const r = spawnSync(process.execPath, [...node, file, ...flags], {
      stdio: "inherit",
      env: { ...process.env, BENCHGUARD_REPORT: report, BENCHGUARD_COUNTS: counts },
    });
    if (r.status !== 0) {
      failed = true;
      if (ts && !hasTsx && !existsSync(report)) {
        console.error(
          yellow(`\n  ${file} is TypeScript and didn't load. Run \`npm i -D tsx\` and benchguard will use it.`),
        );
      }
    }
  }
  if (!flags.includes("--update")) {
    const markdown = reports.filter((p) => existsSync(p)).map((p) => readFileSync(p, "utf8")).join("");
    await commentOnPr(MARKER, markdown, "The base branch and this PR measured on the same machine, adjusted for machine speed, by");
  }
  return failed ? 1 : 0;
}

const args = process.argv.slice(2);
if (args[0] === "--help" || args[0] === "-h") {
  console.log(HELP);
} else if (args[0] === "init") {
  process.exitCode = init();
} else if (args[0] === "scan") {
  const since = args.indexOf("--since");
  if (since < 0) process.exitCode = scan();
  else if (args[since + 1]) process.exitCode = await scanSince(args[since + 1]);
  else {
    console.error("benchguard: --since needs a branch or commit, like `npx benchguard scan --since main`");
    process.exitCode = 1;
  }
} else {
  process.exitCode = await runAll(args);
}
