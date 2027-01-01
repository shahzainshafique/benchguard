import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import Module from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { guard, installGuard } from "./guard.js";

const root = mkdtempSync(join(tmpdir(), "benchguard scan-")); // the space is on purpose
const tsc = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--outDir", join(root, "tool")], { encoding: "utf8" });
assert.equal(tsc.status, 0, tsc.stdout);
writeFileSync(join(root, "tool", "package.json"), '{"type":"module"}');

// CI also points these at an old Jest, and at the oldest and newest Vitest.
const jest = process.env.JEST_BIN ?? resolve("node_modules/jest/bin/jest.js");
const vitestBin = process.env.VITEST_BIN ?? resolve("node_modules/vitest/vitest.mjs");
const vitest = `node "${vitestBin}"`;
const mocha = `node "${resolve("node_modules/mocha/bin/mocha.js")}"`;

/** `args` is what to pass to Jest, or a whole other test command. */
function scan(name: string, files: Record<string, string>, args = "--runInBand", extra: NodeJS.ProcessEnv = {}, cwd = join(root, name), flags: string[] = []) {
  const dir = join(root, name);
  files["package.json"] ??= JSON.stringify({ scripts: { test: args.startsWith("--") ? `node "${jest}" ${args}` : args } });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CI|NODE_OPTIONS|NODE_TEST_CONTEXT|GITHUB_.*|npm_.*)$/i.test(k)) delete env[k];
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, [join(root, "tool", "cli.js"), "scan", ...flags], { cwd, env, encoding: "utf8" });
  return { dir, status: r.status, out: r.stdout + r.stderr };
}

const SLOTS = `const { writeFileSync } = require("fs");
const tax = require("./tax");

function dayTimes(doctor, day) {
  return doctor.appointments
    .filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i && a.day === day)
    .map((a) => a.time);
}

function freeTimes(times, bookings) {
  return times.filter((t) => !bookings.includes(t));
}

function names(users, ids) {
  const byId = new Map(users.map((u) => [u.id, u.name]));
  return ids.map((id) => byId.get(id));
}

function save(list) {
  writeFileSync("saved-" + list.length + ".txt", "x");
  return list.filter((a) => list.findIndex((b) => a === b) >= 0);
}

async function load(ids) {
  return ids.filter((a) => ids.findIndex((b) => a === b) >= 0);
}

const total = (prices) => prices.map((p) => tax.add(p));

module.exports = { dayTimes, freeTimes, names, save, load, total };
`;

const SLOTS_TEST = `const s = require("../lib/slots");
const tax = require("../lib/tax");
test("dayTimes", () => {
  expect(s.dayTimes({ appointments: [{ id: "a", day: 1, time: "9" }, { id: "b", day: 1, time: "10" }] }, 1)).toEqual(["9", "10"]);
});
test("freeTimes", () => expect(s.freeTimes(["9:00", "12:00"], ["9:00"])).toEqual(["12:00"]));
test("names", () => expect(s.names([{ id: 1, name: "a" }], [1])).toEqual(["a"]));
test("save", () => expect(s.save([1, 2])).toEqual([1, 2]));
test("load", async () => expect(await s.load([1, 2])).toEqual([1, 2]));
test("spies still reach the code under test", () => {
  jest.spyOn(tax, "add").mockReturnValue(7);
  expect(s.total([1, 2])).toEqual([7, 7]);
});
`;

const TAX = "exports.add = (p) => p * 2;\n";

for (const args of ["--runInBand", "--maxWorkers=2", "--runInBand --coverage"]) {
  test(`scan: names the slow lines from the project's own tests (${args})`, () => {
    const files = { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/slots.test.js": SLOTS_TEST, "tests/other.test.js": "test('x', () => {});" };
    const { dir, status, out } = scan(`slow${args}`, files, args);
    assert.equal(status, 0, out);
    // A list inside an object. 20,100 is exact: counting started late would report far fewer.
    assert.match(out, /lib\/slots\.js:6\s+O\(n²\)/);
    assert.match(out, /20,100 steps/);
    assert.match(out, /doctor\.appointments in dayTimes\(\)/);
    // Only slow when both lists grow.
    assert.match(out, /lib\/slots\.js:11\s+O\(n²\)/);
    assert.match(out, /times and bookings in freeTimes\(\)/);
    assert.match(out, /2 lines to look at/);
    // save() and load() are quadratic too, but replaying them isn't safe.
    assert.doesNotMatch(out, /slots\.js:(2\d)/);
    assert.match(out, /4 functions checked, 2 skipped/); // skipped: save and load
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("saved-")), ["saved-2.txt"]);
  });
}

test("scan: says nothing is wrong when nothing is", () => {
  const { status, out } = scan("clean", { "lib/tax.js": TAX + "exports.all = (ps) => ps.map(exports.add);\n", "tests/a.test.js": "const t = require('../lib/tax');\ntest('all', () => expect(t.all([1])).toEqual([2]));\n" });
  assert.equal(status, 0, out);
  assert.match(out, /No lines/);
});

test("scan: still counts right in later test files, and past calls with other inputs", () => {
  const slow = `const s = require("../lib/slots");
test("dayTimes", () => {
  for (let i = 0; i < 12; i++) s.dayTimes({ hours: [i], appointments: [] }, 1);
  expect(s.dayTimes({ appointments: [{ id: "a", day: 1, time: "9" }] }, 1)).toEqual(["9"]);
});`;
  // Jest runs bigger files first, so the padding puts this one ahead of the slow one.
  const first = `const s = require("../lib/slots");
test("names", () => expect(s.names([{ id: 1, name: "a" }], [1])).toEqual(["a"]));
// Really runs dayTimes: V8 reuses the compiled code in the next file, where it must still count.
// The class hides the list from the scan, like a database document does, so only the next file can find the line.
class Doc { constructor() { this.appointments = [{ id: "a", day: 1, time: "9" }, { id: "b", day: 1, time: "10" }]; } }
test("dayTimes", () => { for (let i = 0; i < 5000; i++) s.dayTimes(new Doc(), 1); });
//${"-".repeat(2000)}`;
  const { out } = scan("later", { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/first.test.js": first, "tests/second.test.js": first, "tests/slow.test.js": slow });
  assert.match(out, /lib\/slots\.js:6\s+O\(n²\)/);
  assert.match(out, /20,100 steps/);
});

test("scan: running out of time is never reported as all clear", () => {
  const files = { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/slots.test.js": SLOTS_TEST };
  const { out } = scan("hurried", files, "--runInBand", { BENCHGUARD_FILE_BUDGET_MS: "0" });
  assert.match(out, /ran out of time/);
  assert.doesNotMatch(out, /✓/);
});

test("scan: works from a folder that has a second name, like a link or a Windows short path", () => {
  const link = join(root, "link");
  symlinkSync(join(root, "linked"), link, "junction");
  const files = { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/slots.test.js": SLOTS_TEST };
  assert.match(scan("linked", files, "--runInBand", {}, link).out, /✗ lib\/slots\.js:6\s+O\(n²\)/);
});

test("scan: a failing test doesn't stop the scan, but is never an all clear", () => {
  const broken = "test('broken', () => expect(1).toBe(2));\n";
  const slow = scan("failing", { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/a.test.js": SLOTS_TEST + broken });
  assert.equal(slow.status, 0, slow.out);
  assert.match(slow.out, /✗ lib\/slots\.js:6\s+O\(n²\)/);
  assert.match(slow.out, /some of your tests failed/);

  const clean = scan("failing-clean", { "lib/tax.js": "exports.all = (ps) => ps.map((p) => p * 2);\n", "tests/a.test.js": "const t = require('../lib/tax');\ntest('all', () => expect(t.all([1])).toEqual([2]));\n" + broken });
  assert.match(clean.out, /isn't an all clear/);
  assert.doesNotMatch(clean.out, /✓/);
});

test("scan: shows the test output when nothing could be checked", () => {
  const { status, out } = scan("broken", { "tests/a.test.js": "test('broken', () => expect(1).toBe(2));\n" });
  assert.equal(status, 1);
  assert.match(out, /broken/);
  assert.match(out, /nothing was checked/);
});

test("scan: code that waits can't get past the block", () => {
  const later = `const fs = require("fs");
const save = (list) => fs.writeFileSync("late-" + list.length + ".txt", "x");
exports.timer = (list) => void setTimeout(() => save(list), 0);
exports.immediate = (list) => void setImmediate(() => save(list));
exports.tick = (list) => void process.nextTick(() => save(list));
`;
  const t = `const l = require("../lib/later");
test("waits", async () => { l.timer([1, 2]); l.immediate([1, 2]); l.tick([1, 2]); await new Promise((r) => setTimeout(r, 50)); });
`;
  const { dir, out } = scan("later-writes", { "lib/later.js": later, "tests/a.test.js": t });
  assert.match(out, /Nothing could be checked/);
  assert.doesNotMatch(out, /✓/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("late-")), ["late-2.txt"]);
});

const PLAIN_TEST = `const assert = require("assert");
const s = require("../lib/slots");
const { it } = globalThis.it ? globalThis : require("node:test");
it("dayTimes", () => {
  assert.deepEqual(s.dayTimes({ appointments: [{ id: "a", day: 1, time: "9" }, { id: "b", day: 1, time: "10" }] }, 1), ["9", "10"]);
});
it("save", () => assert.deepEqual(s.save([1, 2]), [1, 2]));
`;

for (const [name, command] of [["mocha", `${mocha} tests/*.js`], ["node-test", "node --test"]]) {
  test(`scan: follows other test runners (${name})`, () => {
    const { dir, status, out } = scan(name, { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/slots.test.js": PLAIN_TEST }, command);
    assert.equal(status, 0, out);
    assert.match(out, /✗ lib\/slots\.js:6\s+O\(n²\)/);
    assert.match(out, /20,100 steps/);
    assert.doesNotMatch(out, /tests failed/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("saved-")), ["saved-2.txt"]);
  });
}

const TYPED = `import { STEP } from "./tax";
import { writeFileSync } from "node:fs";

interface Slot { id: string; day: number; time: string }
type Doctor = { appointments: Slot[] };

export function dayTimes(doctor: Doctor, day: number): string[] {
  return doctor.appointments
    .filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i && a.day === day)
    .map((a) => a.time);
}

export const freeTimes = (times: string[], bookings: string[]) =>
  times.filter((t) => !bookings.includes(t));

export function save(list: number[]) {
  writeFileSync("saved-" + list.length + ".txt", "x");
  return list.filter((a) => list.findIndex((b) => a === b) >= 0);
}

// Every use of something imported goes through a getter of Vite's, so those run more often than the loop.
export const totals = (prices: number[]) => {
  let sum = 0;
  for (const a of prices) {
    for (const b of prices) {
      sum += a * STEP + b * STEP + (a % STEP) + (b % STEP) + STEP;
    }
  }
  return sum;
};

export default function unique(list: string[]) {
  const out: string[] = [];
  for (const x of list) {
    if (!out.includes(x)) out.push(x);
  }
  return out;
}
`;
const TYPED_TEST = `import * as all from "../lib/slots";
import unique, { dayTimes, freeTimes, save, totals } from "../lib/slots";
it("dayTimes", () => expect(dayTimes({ appointments: [{ id: "a", day: 1, time: "9" }, { id: "b", day: 1, time: "10" }] }, 1)).toEqual(["9", "10"]));
it("freeTimes", () => expect(freeTimes(["9:00", "12:00"], ["9:00"])).toEqual(["12:00"]));
it("save", () => expect(save([1, 2])).toEqual([1, 2]));
it("totals", () => expect(totals([1, 2])).toBe(16));
it("unique", () => expect(unique(["a", "b", "a"])).toEqual(["a", "b"]));
it("spies still work", () => {
  const spy = vi.spyOn(all, "totals").mockReturnValue(7);
  expect(all.totals([1])).toBe(7);
  spy.mockRestore();
  expect(all.totals([1])).toBe(3);
});
it("without Reflect", () => {
  vi.stubGlobal("Reflect", undefined);
  expect(freeTimes(["1"], [])).toEqual(["1"]);
  vi.unstubAllGlobals();
});
it("fake timers stay on", () => void vi.useFakeTimers());
`;

// The second one would wait for changes forever, and asks for coverage, which reads the same counters as the scan.
for (const args of ["", "watch --coverage.reporter text --coverage", "--no-isolate", "--pool=threads"]) {
  const isNotYet = args.startsWith("--pool") && /"version": "0/.test(readFileSync(join(dirname(vitestBin), "package.json"), "utf8"));
  test(`scan: follows Vitest, in TypeScript (${args})`, { skip: isNotYet }, () => {
    const files = { "lib/slots.ts": TYPED, "lib/tax.ts": "export const STEP = 1;\n", "tests/slots.test.ts": TYPED_TEST };
    const more = { "tests/more.test.ts": 'import { freeTimes } from "../lib/slots";\nit("more", () => expect(freeTimes(["1"], ["2"])).toEqual(["1"]));\n' };
    const { dir, status, out } = scan(`vitest${args}`, { ...files, ...more }, `${vitest} ${args} --globals`);
    assert.equal(status, 0, out);
    assert.doesNotMatch(out, /tests failed/);
    assert.match(out, /✗ lib\/slots\.ts:9\s+O\(n²\)[^✗]*20,100 steps[^✗]*doctor\.appointments in dayTimes\(\)/);
    assert.match(out, /✗ lib\/slots\.ts:14\s+O\(n²\)[^✗]*times and bookings in freeTimes\(\)/);
    assert.match(out, /✗ lib\/slots\.ts:25\s+O\(n²\)[^✗]*40,000 steps[^✗]*prices in totals\(\)/);
    assert.match(out, /✗ lib\/slots\.ts:35\s+O\(n²\)[^✗]*list in unique\(\)/);
    assert.match(out, /4 lines to look at/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("saved-")), ["saved-2.txt"]);
  });
}

const CLASSES = `const { Box } = require("boxes");
const same = (a, b) => a === b;
class Cart {
  constructor(items = []) { this.items = items; this.settings = { colors: ["red", "blue"] }; }
  add(item) { this.items.push(item); return this; }
  repeats() {
    return this.items.filter((a, i, all) => all.findIndex((b) => b.id === a.id) !== i);
  }
  without(ids) {
    return this.items.filter((a) => !ids.includes(a.id));
  }
  static unique(list) {
    return list.filter((a, i) => list.findIndex((b) => same(a, b)) === i);
  }
  pairs() {
    return this.settings.colors.flatMap((a) => this.settings.colors.map((b) => a + b));
  }
  async load(list) {
    return list.filter((a) => list.findIndex((b) => b === a) >= 0);
  }
}
class Seen {
  #all = [];
  mark(list) {
    for (const x of list) if (!this.#all.some((y) => y === x)) this.#all.push(x);
    return this.#all.length;
  }
}
function Old() { this.names = []; }
Old.prototype.set = function (names) {
  this.names = names.filter((n, i) => names.findIndex((m) => m === n) === i);
};
class Child extends Cart {}
module.exports = { Cart, Child, Seen, Old, Box };
`;
const CLASSES_TEST = `const assert = require("assert");
const { Cart, Child, Seen, Old, Box } = require("../lib/cart");
const store = require("../lib/store");
const { it } = globalThis.it ? globalThis : require("node:test");
const cart = new Child([{ id: 1 }, { id: 2 }]);
it("cart", async () => {
  assert.equal(cart.repeats().length, 0);
  assert.equal(cart.without([1]).length, 1);
  assert.equal(cart.pairs().length, 4);
  assert.equal(cart.add({ id: 3 }), cart);
  assert.ok(cart instanceof Cart);
  assert.deepEqual(Cart.unique([1, 1, 2]), [1, 2]);
  assert.deepEqual(await cart.load([1, 2]), [1, 2]);
});
it("others", () => {
  assert.equal(new Seen().mark([1, 1, 2]), 2);
  const old = new Old();
  old.set(["a", "a"]);
  assert.deepEqual(old.names, ["a"]);
  assert.deepEqual(store.known([1, 1]), [1, 1]);
});
it("a library's class is left alone", () => assert.equal(Box.prototype.open, Box.original));
`;

for (const [name, command] of [["jest", "--runInBand"], ["mocha", `${mocha} tests/*.js`], ["vitest", `${vitest} --globals`]]) {
  test(`scan: checks class methods (${name})`, () => {
    const { status, out } = scan(`classes-${name}`, {
      "lib/cart.js": CLASSES,
      "lib/store.js": "class Store {\n  known(ids) { return ids.filter((a) => ids.findIndex((b) => b === a) >= 0); }\n}\nmodule.exports = new Store();\n",
      "node_modules/boxes/index.js": "class Box { open(list) { return list; } }\nBox.original = Box.prototype.open;\nexports.Box = Box;\n",
      "tests/cart.test.js": CLASSES_TEST,
    }, command);
    assert.equal(status, 0, out);
    assert.doesNotMatch(out, /tests failed/);
    // A list the object holds, and one that's only slow together with a list passed in.
    assert.match(out, /lib\/cart\.js:7\s+O\(n²\)[^✗]*20,100 steps[^✗]*this\.items in Cart\.repeats\(\)/);
    assert.match(out, /lib\/cart\.js:10\s+O\(n²\)[^✗]*ids and this\.items in Cart\.without\(\)/);
    // Static, private state that can't be copied, the older kind of class, and an exported object.
    assert.match(out, /lib\/cart\.js:13\s+O\(n²\)[^✗]*list in Cart\.unique\(\)/);
    assert.match(out, /lib\/cart\.js:25\s+O\(n²\)[^✗]*list in Seen\.mark\(\)/);
    assert.match(out, /lib\/cart\.js:31\s+O\(n²\)[^✗]*names in Old\.set\(\)/);
    assert.match(out, /lib\/store\.js:2\s+O\(n²\)[^✗]*ids in Store\.known\(\)/);
    // Not pairs(), whose list is a setting, or load(), which is async.
    assert.match(out, /6 lines to look at/);
  });
}

test("scan: replays each call once", () => {
  const { dir, out } = scan("once", {
    "lib/count.js": "let calls = 0;\nfor (let i = 0; i < 20; i++) exports[`size${i}`] = (list) => { calls++; return list.length + i; };\nexports.calls = () => calls;\n",
    "tests/a.test.js": `const { calls, ...sizes } = require("../lib/count");
it("sizes", () => { for (const size of Object.values(sizes)) size([1, 2]); });
process.on("exit", () => require("fs").writeFileSync("calls.txt", String(calls())));
`,
  }, `${mocha} tests/*.js`);
  assert.match(out, /20 functions checked, 0 skipped/);
  // The test's own 20 calls and one longer one each. A busy machine can make a few of them look slow and need a second look.
  const calls = Number(readFileSync(join(dir, "calls.txt"), "utf8"));
  assert.ok(calls >= 40 && calls < 55, `${calls} calls`);
});

const MODULES = {
  "lib/unique.mjs": `import { url } from "./db.mjs";
export let calls = 0;
export const unique = (xs) => {
  calls++;
  return xs.filter((x, i) => xs.findIndex((y) => y === x) === i);
};
export default function without(xs, ys) {
  return xs.filter((x) => !ys.includes(x));
}
export { url };
`,
  "lib/db.mjs": 'export const url = process.env.TEST_DB ?? "the real database";\n',
  "lib/index.mjs": 'export * from "./unique.mjs";\nexport { default as without } from "./unique.mjs";\n',
};

test("scan: ES modules still load in the same order and keep their live values", { skip: !("registerHooks" in Module) }, () => {
  const t = `import "./setup.mjs";
import assert from "node:assert";
import { test } from "node:test";
import { url, calls, unique, without as fromIndex } from "../lib/index.mjs";
import without from "../lib/unique.mjs";
import * as all from "../lib/unique.mjs";
test("setup ran before the code under test", () => assert.equal(url, "a test database"));
test("unique", () => {
  assert.deepEqual(unique([1, 1, 2]), [1, 2]);
  assert.deepEqual(without([1, 2], [1]), [2]);
  assert.deepEqual(fromIndex([1, 2], [1]), [2]);
  assert.equal(all.calls, 1);
});
`;
  const files = { ...MODULES, "tests/setup.mjs": 'process.env.TEST_DB = "a test database";\n', "tests/a.test.mjs": t };
  const { status, out } = scan("modules", files, "node --test tests/a.test.mjs");
  assert.equal(status, 0, out);
  assert.match(out, /✗ lib\/unique\.mjs:5\s+O\(n²\)/);
  assert.match(out, /✗ lib\/unique\.mjs:8\s+O\(n²\)/);
  assert.match(out, /found by growing xs and ys in without\(\)/);
  assert.doesNotMatch(out, /tests failed/);
});

test("scan: a test can require() an ES module", { skip: !("registerHooks" in Module) }, () => {
  const t = `const assert = require("node:assert");
const { test } = require("node:test");
const m = require("../lib/unique.mjs");
test("unique", () => { assert.deepEqual(m.unique([1, 1]), [1]); assert.equal(m.calls, 1); });
`;
  const { out } = scan("require-esm", { ...MODULES, "tests/a.test.cjs": t }, "node --test tests/a.test.cjs");
  assert.match(out, /✗ lib\/unique\.mjs:5\s+O\(n²\)/);
  assert.doesNotMatch(out, /tests failed/);
});

for (const [name, command] of [["jest", "--runInBand"], ["mocha", `${mocha} tests/*.js`]])
  test(`scan: what a replay leaves running stays blocked (${name})`, () => {
    const { dir, status, out } = scan(`late-${name}`, {
      // Only with a long list do these touch a promise, so the tests' own calls look harmless.
      "lib/late.js": `const fs = require("fs");
exports.save = (list) => { if (list.length > 9) Promise.resolve().then(() => fs.writeFileSync("late.txt", "x")); };
exports.fail = (list) => { if (list.length > 9) Promise.reject(new Error("late")); };
exports.wait = (list) => { if (list.length > 9) return new Promise((done) => setTimeout(done, 1)); };
`,
      "tests/a.test.js": `const late = require("../lib/late");
it("late", () => { late.save([1]); late.fail([1]); late.wait([1]); });
`,
      "tests/b.test.js": 'it("waits", () => new Promise((done) => setTimeout(done, 100)));\n',
    }, command);
    assert.equal(status, 0, out);
    assert.match(out, /0 functions checked, 3 skipped/);
    assert.doesNotMatch(out, /tests failed/);
    assert.equal(existsSync(join(dir, "late.txt")), false);
  });

test("scan: test files in separate processes share the work", () => {
  const files = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`tests/${i}.test.js`, `const { sum } = require("../lib/sum");
require("node:test")("sum", () => { sum([1, 2]); });
process.on("exit", () => sum.report());
`]));
  const { dir, out } = scan("share", {
    ...files,
    "lib/sum.js": `let calls = 0;
class Sum { static add(list) { calls++; return list.length; } }
exports.sum = Object.assign((list) => Sum.add(list), { report: () => require("fs").appendFileSync("calls.txt", calls + "\\n") });
exports.Sum = Sum;
`,
  }, "node --test");
  const calls = readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").map(Number);
  assert.equal(calls.length, 20);
  assert.equal(calls.filter((n) => n > 1).length, 12, out); // the rest only ran the test's own call
});

test("scan: a function that runs out of time doesn't hold up the others", () => {
  const { status, out } = scan("endless", {
    "lib/endless.js": `exports.endless = (list) => { while (list.length > 9); return list; };
exports.unique = (list) => list.filter((x, i) => {
  return list.indexOf(x) === i;
});
`,
    "tests/a.test.js": `const { endless, unique } = require("../lib/endless");
it("both", () => { endless(["a"]); unique(["a", "b"]); });
`,
  }, `${mocha} tests/*.js`);
  assert.equal(status, 0, out);
  assert.match(out, /lib\/endless\.js:3\s+O\(n²\)/);
  assert.match(out, /ran out of time on 1: endless/);
});

/** Commit these files on top of what's there. */
function commit(name: string, files: Record<string, string>) {
  const dir = join(root, name);
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, ".git"))) git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  return git;
}

const OLD = `const { has } = require("dep");
exports.pick = (users, ids) => {
  const byId = new Map(users.map((u) => [u.id, u]));
  return ids.map((id) => byId.get(id));
};
exports.unique = (list) => list.filter((a, i) => {
  return list.findIndex((b) => b === a) === i;
});
exports.shared = (xs, ys) => xs.filter((x) => {
  return has(ys, x);
});
`;
const NEW = OLD.replace(/  const byId.*\n.*\n/, "  return ids.map((id) => {\n    return users.find((u) => u.id === id);\n  });\n");
const PICK_TEST = `const { pick } = require("../lib/list");
it("pick", () => { pick([{ id: "a" }, { id: "b" }], ["a", "b"]); });
`;
const SINCE = {
  ".gitignore": "node_modules\n",
  "package.json": JSON.stringify({ scripts: { test: `${mocha} tests/*.js` } }),
  "node_modules/dep/index.js": "exports.has = (list, x) => list.includes(x);\n",
  "lib/list.js": OLD,
  "lib/other.js": "exports.same = (list) => list.filter((a, i) => {\n  return list.findIndex((b) => b === a) === i;\n});\n",
  "tests/list.test.js": PICK_TEST,
  "tests/other.test.js": 'const { same } = require("../lib/other");\nit("same", () => { same(["a", "b"]); });\n',
};
const since = (name: string, ref = "main") => scan(name, { "package.json": SINCE["package.json"] }, "", {}, join(root, name), ["--since", ref]);

test("scan --since: only what the change made slow, compared with the same call before", () => {
  const git = commit("since", SINCE);
  git("checkout", "-q", "-b", "change");
  // The new tests also reach unique(), which was slow all along.
  commit("since", { "lib/list.js": NEW + "exports.fresh = (list) => list.filter((a, i) => {\n  return list.indexOf(a) === i;\n});\n",
    "tests/list.test.js": PICK_TEST + 'it("more", () => { const l = require("../lib/list"); l.unique(["a", "b"]); l.fresh(["a", "b"]); });\n' });
  const { dir, status, out } = since("since");
  assert.equal(status, 0, out);
  assert.match(out, /✗ lib\/list\.js:4\s+O\(n²\)[^✗]*200 items\s+20,100 steps, was 200\n[^✗]*in pick\(\)/);
  assert.match(out, /✗ lib\/list\.js:14\s+O\(n²\)[^✗]*20,100 steps, new in this change\n/);
  assert.match(out, /makes 2 lines slow on long lists\. 4 functions checked, 2 lines were already slow before\./);
  // Nothing in the repository was touched.
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("stash", "list") + git("branch", "--format=%(refname:short)"), "change\nmain\n");
  assert.ok(existsSync(join(dir, "node_modules/dep/index.js")));
});

test("scan --since: counts edits that aren't committed, and runs the old version only when it has to", () => {
  const git = commit("dirty", SINCE);
  writeFileSync(join(root, "dirty", "lib/list.js"), NEW);
  assert.match(since("dirty").out, /✗ lib\/list\.js:4\s+O\(n²\)[^✗]*was 200\n/);
  git("checkout", "-q", "--", ".");
  writeFileSync(join(root, "dirty", "lib/list.js"), `${OLD}exports.one = 1;\n`);
  const { out } = since("dirty");
  assert.match(out, /✓ This change doesn't make anything slow/);
  assert.match(out, /1 line was already slow before/); // other.js, which didn't change
  assert.doesNotMatch(out, /old version/);
});

test("scan --since: doesn't run anything when no code changed", () => {
  commit("docs", SINCE);
  writeFileSync(join(root, "docs", "README.md"), "hi");
  const { status, out } = since("docs");
  assert.equal(status, 0);
  assert.match(out, /✓ No code changed since main/);
  assert.doesNotMatch(out, /running your tests/);
});

test("init: adds the scan to the workflow when there are tests", () => {
  for (const [name, test, has] of [["with", "jest", true], ["without", 'echo "Error: no test specified" && exit 1', false]] as const) {
    const dir = join(root, `init-${name}`);
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test } }));
    spawnSync(process.execPath, [join(root, "tool", "cli.js"), "init"], { cwd: dir });
    const workflow = readFileSync(join(dir, ".github/workflows/benchguard.yml"), "utf8");
    assert.equal(workflow.includes("scan --since ${{ github.event.pull_request.base.sha }}"), has);
  }
});

test("scan --since: says what's wrong when it can't compare", () => {
  commit("nobase", SINCE);
  const { status, out } = since("nobase", "nope");
  assert.equal(status, 1);
  assert.match(out, /can't tell what changed since nope/);
  assert.match(out, /fetch-depth: 0/);
});

test("scan --since: one comment on the pull request, and only when there's something to say", async () => {
  const calls: { method?: string; body?: string }[] = [];
  let comments: object[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, body: body && (JSON.parse(body) as { body: string }).body });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.method === "GET" ? comments : {}));
  }).listen(0);
  await new Promise((r) => server.once("listening", r));
  commit("comment", SINCE);
  const dir = join(root, "comment");
  writeFileSync(join(root, "event.json"), JSON.stringify({ pull_request: { number: 7 } }));
  const run = async (list: string) => {
    calls.length = 0;
    writeFileSync(join(dir, "lib/list.js"), list);
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "a/b", GITHUB_EVENT_PATH: join(root, "event.json"),
      GITHUB_API_URL: `http://localhost:${(server.address() as net.AddressInfo).port}` };
    for (const k of Object.keys(env)) if (/^(NODE_OPTIONS|NODE_TEST_CONTEXT|GITHUB_STEP_SUMMARY)$/.test(k)) delete env[k];
    const child = spawn(process.execPath, [join(root, "tool", "cli.js"), "scan", "--since", "main"], { cwd: dir, env, stdio: "ignore" });
    await new Promise((r) => child.once("exit", r));
    return calls.map((c) => c.method).join();
  };
  try {
    assert.equal(await run(`${OLD}exports.one = 1;\n`), "GET");
    assert.equal(await run(NEW), "GET,POST");
    assert.match(calls[1].body!, /<!-- benchguard scan -->/);
    assert.match(calls[1].body!, /`lib\/list\.js:4`[^]*\| 200 \| 200 \| 20,100 \|/);
    comments = [{ id: 1, body: "<!-- benchguard -->" }, { id: 2, body: calls[1].body }];
    assert.equal(await run(`${OLD}exports.one = 1;\n`), "GET,PATCH");
    assert.match(calls[1].body!, /✅/);
  } finally {
    server.close();
  }
});

test("scan: leaves work alone that's as big as what comes out", () => {
  const { out } = scan("pairs", {
    "lib/pairs.js": `exports.pairs = (list) => list.map((a) => {
  return list.map((b) => [a, b]);
});
exports.matches = (list) => list.map((a) => {
  return list.filter((b) => b === a).length;
});
`,
    "tests/a.test.js": 'const { pairs, matches } = require("../lib/pairs");\nit("both", () => { pairs(["a"]); matches(["a"]); });\n',
  }, `${mocha} tests/*.js`);
  assert.match(out, /✗ lib\/pairs\.js:5\s+O\(n²\)/);
  assert.match(out, /1 line to look at\. 2 functions checked/);
});

test("scan: ES modules export exactly what they did", { skip: !("registerHooks" in Module) }, () => {
  const { status, out } = scan("names", {
    "package.json": JSON.stringify({ type: "module", scripts: { test: `${mocha} tests/*.js` } }),
    "lib/named.js": '// By default, `export const nope = 1` is only an example.\nexport { unique as dedupe };\nfunction unique(xs) {\n  return xs.filter((x, i) => xs.indexOf(x) === i);\n}\nexport const one = 1;\n',
    "lib/all.js": 'export * from "./named.js";\nexport default function all(xs) { return xs.length; }\n',
    "tests/a.test.js": `import assert from "node:assert";
import { join } from "node:path";
import { dedupe } from "../lib/named.js";
import all, { one } from "../lib/all.js";
it("exports", async () => {
  assert.deepEqual(Object.keys(await import("../lib/named.js")).sort(), ["dedupe", "one"]);
  assert.deepEqual(Object.keys(await import("../lib/all.js")).sort(), ["dedupe", "default", "one"]);
  assert.ok(join && one === 1 && all([1]) === 1);
  dedupe(["a", "b"]);
});
`,
  });
  assert.equal(status, 0);
  assert.doesNotMatch(out, /tests failed/);
  assert.match(out, /✗ lib\/named\.js:4\s+O\(n²\)/);
});

test("scan: doesn't run getters or proxies that a test passes in", () => {
  const { status, out } = scan("getters", {
    "lib/a.js": "exports.size = (x) => x.list.length;\n",
    "tests/a.test.js": `const assert = require("assert");
const { size } = require("../lib/a");
let reads = 0;
it("getter", () => {
  const x = { list: [1, 2], get other() { reads++; return [1]; } };
  assert.equal(size(x), 2);
  assert.equal(size({ list: [1], deep: { a: { b: { c: { get d() { reads++; } } } } } }), 1);
  assert.equal(size(new Proxy({ list: [1] }, { ownKeys() { reads++; throw new Error("no"); }, get(o, k) { return o[k]; } })), 1);
  assert.equal(reads, 0);
  size({ list: [1, 2, 3] });
});
`,
  }, `${mocha} tests/*.js`);
  assert.equal(status, 0);
  assert.doesNotMatch(out, /tests failed/);
  assert.match(out, /1 functions checked/);
});

test("scan: names the original line when a coverage tool rewrote the file", () => {
  // What nyc makes of a file: all on one line, with a counter in front of every statement.
  const { out } = scan("covered", {
    "lib/a.js": "// a comment\nexports.unique = (list) => list.filter((x, i) => {\n  return list.findIndex((y) => y === x) === i;\n});\n",
    "tests/a.test.js": `const Module = require("module");
const path = require.resolve("../lib/a");
const at = (line) => ({ start: { line, column: 0 } });
global.__coverage__ = { [path]: { statementMap: { 0: at(2), 1: at(2), 2: at(3), 3: at(3) }, s: { 0: 0, 1: 0, 2: 0, 3: 0 } } };
const js = Module._extensions[".js"];
Module._extensions[".js"] = (m, file) => file !== path ? js(m, file) : m._compile(
  "function cov_1a2b(){return global.__coverage__[" + JSON.stringify(path) + "];}cov_1a2b().s[0]++;exports.unique=list=>{cov_1a2b().s[1]++;return list.filter((x,i)=>{cov_1a2b().s[2]++;return list.findIndex(y=>{cov_1a2b().s[3]++;return y===x;})===i;});};", file);
const { unique } = require("../lib/a");
it("unique", () => { unique(["a", "b"]); });
`,
  }, `${mocha} tests/*.js`);
  assert.match(out, /✗ lib\/a\.js:3\s+O\(n²\)/);
});

test("scan: says so when it can't follow the test runner", () => {
  const { status, out } = scan("unknown", {}, 'node -e "0"');
  assert.equal(status, 0);
  assert.match(out, /couldn't follow your tests/);
  assert.doesNotMatch(out, /✓/);
});

test("guard: blocks writes while replaying, even through functions and sockets the code already holds", async () => {
  installGuard();
  const { writeFileSync: held } = fs;
  const file = join(root, "guarded.txt");
  let got = "";
  const server = net.createServer((s) => s.on("data", (d) => (got += d))).listen(0);
  await new Promise((r) => server.once("listening", r));
  const socket = net.connect((server.address() as net.AddressInfo).port);
  await new Promise((r) => socket.once("connect", r));

  guard(() => {
    assert.throws(() => held(file, "x"), /blocked during replay/);
    assert.throws(() => socket.write("bad"), /blocked during replay/);
    assert.throws(() => process.exit(3), /blocked during replay/);
  });
  assert.equal(existsSync(file), false);

  held(file, "ok");
  assert.equal(readFileSync(file, "utf8"), "ok");
  await new Promise<void>((r) => socket.write("good", () => r()));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(got, "good");
  socket.destroy();
  server.close();
});

test("guard: an error that comes after the replay doesn't fail the tests", async () => {
  installGuard();
  let ran = false;
  guard(() => fs.readFile("package.json", () => {
    ran = true;
    throw new Error("late");
  }));
  for (let i = 0; i < 100 && !ran; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ran);
});
