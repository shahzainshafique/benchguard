import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { guard, installGuard } from "./guard.js";

const root = mkdtempSync(join(tmpdir(), "benchguard scan-")); // the space is on purpose
const tsc = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--outDir", join(root, "tool")], { encoding: "utf8" });
assert.equal(tsc.status, 0, tsc.stdout);
writeFileSync(join(root, "tool", "package.json"), '{"type":"module"}');

const jest = resolve("node_modules/jest/bin/jest.js");

function scan(name: string, files: Record<string, string>, jestArgs = "--runInBand", extra: NodeJS.ProcessEnv = {}, cwd = join(root, name)) {
  const dir = join(root, name);
  files["package.json"] = JSON.stringify({ scripts: { test: `node "${jest}" ${jestArgs}` } });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CI|NODE_OPTIONS|NODE_TEST_CONTEXT|GITHUB_.*|npm_.*)$/i.test(k)) delete env[k];
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, [join(root, "tool", "cli.js"), "scan"], { cwd, env, encoding: "utf8" });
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

for (const args of ["--runInBand", "--maxWorkers=2"]) {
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

test("scan: failing tests are reported, not scanned", () => {
  const { status, out } = scan("failing", { "lib/slots.js": SLOTS, "lib/tax.js": TAX, "tests/a.test.js": SLOTS_TEST + "test('broken', () => expect(1).toBe(2));\n" });
  assert.equal(status, 1);
  assert.match(out, /tests failed/);
  assert.match(out, /broken/);
  assert.doesNotMatch(out, /O\(n²\)/);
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
