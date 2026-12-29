import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countWork, startCounting } from "./count.js";
import { bigO, compareOne, summaryMarkdown, type Growth, type Stats } from "./index.js";

startCounting();

const sizes = [50, 100, 200, 400];
const seq = (n: number) => Array.from({ length: n }, (_, i) => i);

type Row = { id: number; cid: number };
const rows = (n: number): Row[] => seq(n).map((i) => ({ id: i, cid: (i * 7) % n }));

const withFind = (orders: Row[], customers: Row[]) =>
  orders.map((o) => {
    return customers.find((c) => c.id === o.cid); // FIND LINE
  });
const withMap = (orders: Row[], customers: Row[]) => {
  const byId = new Map(customers.map((c) => [c.id, c]));
  return orders.map((o) => byId.get(o.cid));
};
const withIncludes = (xs: number[]) => {
  const seen: number[] = [];
  for (const x of xs) {
    if (!seen.includes(x)) seen.push(x); // INCLUDES LINE
  }
  return seen;
};
const withConcat = (xs: number[]) => {
  let out: number[] = [];
  for (const x of xs) out = out.concat([x]);
  return out;
};
const sum = (xs: number[]) => {
  let s = 0;
  for (const x of xs) s += x;
  return s;
};

const lineOf = (marker: string) =>
  readFileSync("src/count.test.ts", "utf8").split("\n").findIndex((l) => l.includes(`// ${marker}`)) + 1;

// Exact numbers on purpose: CI runs this on Linux and Windows, and both must agree.
test("countWork: a .find() inside a .map() is O(n²), with the exact step counts and the line", async () => {
  const w = await countWork((n) => { const r = rows(n); return () => withFind(r, r); }, sizes);
  assert.deepEqual(w.steps, [1275, 5050, 20100, 80200]);
  assert.equal(bigO(w.exponent), "O(n²)");
  assert.equal(w.line, `src/count.test.ts:${lineOf("FIND LINE")}`);
  assert.match(w.code!, /customers\.find/);
});

test("countWork: a Map lookup is O(n)", async () => {
  const w = await countWork((n) => { const r = rows(n); return () => withMap(r, r); }, sizes);
  assert.deepEqual(w.steps, sizes);
});

test("countWork: .includes() in a loop is O(n²), and names the calling line", async () => {
  const w = await countWork((n) => { const a = seq(n); return () => withIncludes(a); }, sizes);
  assert.deepEqual(w.steps, [1225, 4950, 19900, 79800]);
  assert.equal(w.line, `src/count.test.ts:${lineOf("INCLUDES LINE")}`);
});

test("countWork: rebuilding an array with concat() is O(n²)", async () => {
  const w = await countWork((n) => { const a = seq(n); return () => withConcat(a); }, sizes);
  assert.equal(bigO(w.exponent), "O(n²)");
});

const idOf = (r: Row) => r.id;
const same = (a: number, b: number) => a === b;
test("countWork: small functions still count after V8 has optimised them", async () => {
  const big = rows(100_000);
  for (let i = 0; i < 20; i++) big.map(idOf);
  const w = await countWork((n) => { const r = big.slice(0, n); return () => r.map(idOf); }, [10_000, 20_000, 40_000, 80_000]);
  assert.deepEqual(w.steps, [10_000, 20_000, 40_000, 80_000]);
});

test("countWork: names the loop, not the small function it calls", async () => {
  const w = await countWork((n) => { const a = seq(n); return () => a.filter((x) => {
    return a.some((y) => same(x, y)); // SOME LINE
  }); }, sizes);
  assert.deepEqual(w.steps, [1275, 5050, 20100, 80200]);
  assert.equal(w.line, `src/count.test.ts:${lineOf("SOME LINE")}`);
});

test("countWork: a total past 2^31 doesn't disturb the count, unlike the timer", async () => {
  const w = await countWork((n) => { const a = seq(n * 200); return () => sum(a); }, sizes);
  assert.deepEqual(w.steps, sizes.map((n) => n * 200));
});

test("countWork: counts work done after an await", async () => {
  const w = await countWork((n) => {
    const r = rows(n);
    return async () => { await null; return withFind(r, r); };
  }, sizes);
  assert.deepEqual(w.steps, [1275, 5050, 20100, 80200]);
});

test("countWork: gives the same answer 20 times out of 20", async () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    seen.add(JSON.stringify(await countWork((n) => { const r = rows(n); return () => withFind(r, r); }, sizes)));
    seen.add(JSON.stringify(await countWork((n) => { const a = seq(n); return () => withIncludes(a); }, sizes)));
  }
  assert.equal(seen.size, 2);
});

test("countWork: puts the array methods back, even when the function throws", async () => {
  const before = Array.prototype.includes;
  await countWork((n) => () => withIncludes(seq(n)), sizes);
  assert.equal(Array.prototype.includes, before);
  await assert.rejects(countWork(() => () => { throw new Error("boom"); }, sizes), /boom/);
  assert.equal(Array.prototype.includes, before);
});

// --- the verdict ---

const stats = (median: number, timed: number, counted?: number): Stats => {
  const growth: Growth = { sizes, exponent: timed, r2: 1 };
  if (counted !== undefined) {
    growth.work = { exponent: counted, r2: 1, steps: [1, 2, 3, counted * 1000], line: "a.js:3", code: "xs.find(f)" };
  }
  return { median, mean: median, min: median, stddev: 0, moe: 0, rme: 1, samples: 50, batch: 1, growth };
};

test("compareOne: a jump in counted steps fails even when the time barely moved", () => {
  const c = compareOne("x", stats(100, 1, 1), stats(102, 1, 2), 0.1);
  assert.equal(c.status, "regressed");
  assert.equal(c.reason, "growth");
  assert.equal(c.growthAfter, "O(n²)");
  assert.equal(c.line, "a.js:3");
  assert.deepEqual([c.stepsBefore, c.steps], [1000, 2000]);
});

test("compareOne: a jump only the timer saw is noise when the counts are flat", () => {
  const c = compareOne("x", stats(100, 1, 1), stats(105, 2, 1), 0.1);
  assert.equal(c.status, "ok");
  assert.equal(c.growthAfter, "O(n)");
});

test("compareOne: work the counter can't see still fails on time, with the timed growth", () => {
  const c = compareOne("x", stats(100, 1, 1), stats(900, 2, 1), 0.1);
  assert.equal(c.status, "regressed");
  assert.equal(c.growthAfter, "O(n²)");
  assert.equal(c.line, undefined);
});

test("compareOne: counts are never compared with an old baseline's timings", () => {
  const c = compareOne("x", stats(100, 1), stats(100, 1, 2), 0.1);
  assert.equal(c.status, "ok");
});

test("summaryMarkdown: names the line behind a growth regression", () => {
  const md = summaryMarkdown([compareOne("x", stats(100, 1, 1), stats(102, 1, 2), 0.1)], 0.1, "t");
  assert.match(md, /a\.js:3/);
  assert.match(md, /xs\.find\(f\)/);
});

// --- the real command, built the way npm ships it ---

test("npx benchguard: counts, then names the line that went from O(n) to O(n²)", () => {
  const dir = mkdtempSync(join(tmpdir(), "benchguard-e2e-"));
  const tsc = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--outDir", join(dir, "dist")], { encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stdout);
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  // The function runs once while loading, before benchguard is imported. Counting
  // has to be on by then, or V8 silently reports far too few steps.
  const lib = (body: string) =>
    `export function lookup(users, ids) {\n  ${body}\n}\nfor (let i = 0; i < 300; i++) lookup([{ id: 1 }], [1]);\n`;
  writeFileSync(join(dir, "lib.mjs"), lib("const m = new Map(users.map((u) => [u.id, u])); return ids.map((id) => m.get(id));"));
  writeFileSync(
    join(dir, "x.bench.mjs"),
    `import { lookup } from "./lib.mjs";
import { scale, run } from "./dist/index.js";
scale("lookup", (n) => {
  const users = Array.from({ length: n }, (_, i) => ({ id: i }));
  const ids = users.map((u) => u.id);
  return () => lookup(users, ids);
}, { sizes: [50, 100, 200, 400] });
await run({ timeBudgetMs: 40, minSamples: 5, warmupMs: 5, globalWarmupMs: 0 });
`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["CI", "GITHUB_TOKEN", "GITHUB_STEP_SUMMARY", "NODE_OPTIONS"]) delete env[k];
  const go = () => spawnSync(process.execPath, ["dist/cli.js", "x.bench.mjs"], { cwd: dir, env, encoding: "utf8" });

  const first = go();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const saved = JSON.parse(readFileSync(join(dir, "benchguard.baseline.json"), "utf8")).benchmarks.lookup;
  assert.deepEqual(saved.growth.work.steps, [50, 100, 200, 400]);

  writeFileSync(join(dir, "lib.mjs"), lib("return ids.map((id) => users.find((u) => u.id === id));"));
  const second = go();
  assert.equal(second.status, 1, second.stdout + second.stderr);
  assert.match(second.stdout, /O\(n\) → O\(n²\)/);
  assert.match(second.stdout, /lib\.mjs:2/);
  assert.match(second.stdout, /80,200 steps/);
});
