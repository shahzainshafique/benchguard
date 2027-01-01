# benchguard

[![npm version](https://img.shields.io/npm/v/benchguard.svg)](https://www.npmjs.com/package/benchguard)
[![node](https://img.shields.io/node/v/benchguard.svg)](https://nodejs.org)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![types](https://img.shields.io/badge/types-included-blue.svg)](src/index.ts)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

### Your tests check if the code is *correct*. Nothing checks if it's still *fast*.

benchguard finds the lines that get slow as your data grows. It uses the tests
you already have, so there's nothing to write:

```bash
npx benchguard scan
```

![benchguard scans nedb and names one slow line, lib/model.js:331](https://raw.githubusercontent.com/shahzainshafique/benchguard/main/docs/scan.gif)

*A real scan of [nedb](https://github.com/louischatriot/nedb), a JavaScript
database, with nothing cut. Because of that line, adding 20,000 values to a list
of 20,000 takes about 6 seconds.*

**It finds real problems.** I ran it on 168 popular npm packages and it found nine
slowdowns worth fixing, in lodash, jsonata, cli-table3 and four others.
[Read what it found](https://shahzainshafique.github.io/blog/posts/slow-code-in-npm-packages.html).

[Scan your tests](#scan-your-tests) ·
[Check a pull request](#only-what-your-pull-request-made-slow) ·
[Fail the build when code gets slower](#fail-the-build-when-code-gets-slower) ·
[API](#api)

## Scan your tests

It runs your tests, calls the same functions again with longer lists, and names
the lines whose work grows much faster than the data:

```
  ✗ lib/schedule.js:64   O(n²)
      .filter((a, i, all) => all.findIndex((b) => b.appointmentId === a.appointmentId) === i)
      200 items      20,100 steps
      20,000 items   about 201,000,000 steps
```

It works with Jest, Vitest, Mocha, Jasmine, tape, AVA and `node --test`. Bun isn't
supported yet, and neither are Vitest's browser mode and its `vmThreads` and
`vmForks` pools. Except with Vitest, tests written as ES modules need Node 22.15
or newer.

### Only what your pull request made slow

```
npx benchguard scan --since main
```

```
  ✗ lib/schedule.js:64   O(n²)
      .filter((a, i, all) => all.findIndex((b) => b.appointmentId === a.appointmentId) === i)
      200 items      20,100 steps, was 200
      20,000 items   about 201,000,000 steps

  This change makes 1 line slow on long lists. 3 lines were already slow before.
```

Lines that were slow already stay out of it. When a slow line runs code you
changed, benchguard makes a temporary copy of the old version, repeats the same
calls there, and compares the steps. Your branch and your files aren't touched.
If nothing but docs or tests changed, it doesn't run at all.

On GitHub it posts one comment on the pull request, and only when there's
something to say. `npx benchguard init` adds it to the workflow, or add it to
your own:

```yaml
on: [pull_request]
permissions:
  contents: read
  pull-requests: write
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # it needs the old version too
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx benchguard scan --since ${{ github.event.pull_request.base.sha }}
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

The old version runs with the packages you have installed now. If it can't run
that way, benchguard says it couldn't compare, and doesn't comment.

### What it can and can't tell

A finding is a question, not a verdict: if that list never gets long, ignore it.
The scan never fails your build, and a failing test doesn't stop it. While it
calls your functions, writing files, starting processes, timers and using the
network or a database are blocked. For a class, it grows the lists you pass in
and the ones the object holds, like `this.items`. Async functions are skipped
for now.

## Fail the build when code gets slower

The scan looks at how work grows. To catch a function that simply got slower,
give benchguard a benchmark and it compares every change against the last one.

Here's a real two line change. It deletes a line and honestly looks cleaner:

```diff
- const byId = new Map(customers.map(c => [c.id, c]));
- const customer = byId.get(order.customerId);
+ const customer = customers.find(c => c.id === order.customerId);
```

Every test passes. The output is byte for byte identical. TypeScript is happy,
the linter is happy, your reviewer hits Approve.

It's also **31x slower.**

The first version puts customers in a Map, so each lookup is instant. The second
one re-scans the entire customer list for every single order. With 5,000 orders
and 1,000 customers that's 5 million comparisons on every request. Your laptop
won't notice with test data. Production will.

Nothing in a normal CI pipeline catches this. benchguard does:

```
  ✗ enrichOrders (5k orders x 1k customers)  198.38 µs → 6.23 ms  31.4x slower
      before ▇
      after  ▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇

✗ 1 benchmark(s) got slower.
```

Build goes red. Same as a failing test. You find out in the PR, not from a
3am alert three weeks later.

## The idea in one line

You already write tests like *"does `placeOrder()` return the right total?"*
That's a yes or no question about correctness.

benchguard answers a different question: *"is `placeOrder()` still as fast as
before my change?"* It's measured in real microseconds, not guesswork.

It times your code before a change and after it. If the change made it
meaningfully slower, the build fails.

```mermaid
flowchart LR
    A[Write a benchmark<br/>for a hot function] --> B[Measure it<br/>before the change]
    B --> C[Measure it<br/>after the change]
    C --> D{Slower?}
    D -->|"no, or just noise"| F([build passes])
    D -->|"yes, really slower"| G([build fails])
```

Think of the recorded number like a snapshot test. A snapshot test saves what
your output *looked* like. This saves how fast it *ran*.

## Try it in a minute

```bash
npm install --save-dev benchguard
npx benchguard init
```

```
  create  bench/example.bench.mjs
  create  .github/workflows/benchguard.yml
```

That gives you a working starter benchmark and a CI workflow. Run it once:

```bash
npx benchguard
```

```
  ● find users by id  388.16 µs   O(n)

No baseline yet, so this run is now the baseline (benchguard.baseline.json).
Change some code and run it again to compare.
```

Now break it on purpose. Open `bench/example.bench.mjs` and do what the comment
says: swap the `Map` lookup for `.find()`. Run it again:

```
  ✗ find users by id  388.16 µs → 4.92 ms    12.7x slower
      before ▇▇
      after  ▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇
      growth O(n) → O(n²)   At 10x the data: ~98x slower than before.

✗ 1 benchmark(s) got slower.
  If this slowdown is on purpose, re-record the baseline with --update.
```

It exits with code 1, so CI fails the build on its own. No plugin, no config
file, and benchguard has zero dependencies of its own.

## It sees the slowdown that hasn't happened yet

Look at the last line of that output again: **at 10x the data, ~98x slower.**

A slowdown on your test data is only half the story. The scary part is how the
time *grows*. The `Map` version does one step per user, so twice the users means
twice the time. That's called O(n). The `.find()` version scans the whole list
for every user, so twice the users means *four times* the time. That's O(n²).
On 4,000 test users it's 12x slower. On the 40,000 users you'll have next year,
it's about 100x.

`scale()` finds this for you. Instead of one input, give it a function that
builds input of any size `n`:

```js
import { scale, run } from "benchguard";

scale("enrichOrders", (n) => {
  const customers = makeCustomers(n);       // building the data isn't timed
  const orders = makeOrders(n * 5);
  return () => enrichOrders(orders, customers);   // this is what gets timed
});

await run();
```

benchguard runs it at 500, 1,000, 2,000 and 4,000, fits a curve through the
times, and remembers the shape. If a change bends the curve from O(n) to O(n²),
the build fails **even if it's barely slower at your test sizes**, because that's
exactly the bug that only shows up once real users arrive. Pick your own sizes
with `scale(name, setup, { sizes: [100, 1000, 10000] })`.

Run through `npx benchguard`, it also **counts the steps** your code takes and
names the line behind the change:

```
      growth O(n) → O(n²)   At 10x the data: ~171x slower than before.
      bench/example.bench.mjs:7  return wanted.map((id) => users.find((u) => u.id === id));
      8,002,000 steps at the largest size, was 4,000
```

A step count is the same on a busy laptop and a quiet one, so it decides O(n) or
O(n²) and the timer only decides "slower". To keep the timings clean, counting
happens in a separate run first, so each bench file runs twice. Work inside
sorting, regular expressions and `...` copies isn't counted, only timed. The
counting idea comes from [trend-prof](https://doi.org/10.1145/1287624.1287681) (2007).

## Benchmark your own code

Swap the starter for a function your app actually runs a lot. A bench file is a
plain script, not a special test format:

```js
// bench/orders.bench.mjs
import { bench, run } from "benchguard";
import { enrichOrders } from "../src/orders.js";
import { makeCustomers, makeOrders } from "./fixtures.mjs"; // your own test data

// Production-sized data. An O(n²) bug is invisible with 10 rows.
const customers = makeCustomers(1000);
const orders = makeOrders(5000);

bench("enrichOrders", () => enrichOrders(orders, customers));

await run();
```

A few rules that save you a headache:

- **Put bench files in `bench/` and end the name with `.bench.mjs`** (or
  `.bench.mts` for TypeScript). `npx benchguard` finds and runs all of them.
- **Use `scale()` for anything that loops over a list**, and `bench()` for
  everything else.
- **Use `.mjs`, not `.js`.** A `.js` file with `import` crashes in any project
  that hasn't set `"type": "module"`, and `npm init` doesn't set it. `.mjs` works
  everywhere. Same for TypeScript: use `.mts`.
- **Return the result** of the work you're timing, so the JavaScript engine can't
  skip it.
- **Async works.** Return a promise and every run gets awaited.
- **Several bench files are fine.** They share one baseline file and each keeps
  its own numbers.

**TypeScript:** if your project has `tsx` installed, `npx benchguard` uses it for
`.ts` and `.mts` bench files. No config. Without it, they still run on Node 22.18
and newer when your project has `"type": "module"`, and benchguard tells you to
`npm i -D tsx` when one won't load.

## Why it won't spam you with false alarms

This is the part that decides whether a tool like this is useful or annoying.

Timing code is noisy. Run the exact same function twice and you get two slightly
different numbers, because your CPU changes clock speed, the garbage collector
fires, some other process wakes up. If a tool failed your build every time a
number wobbled by 4%, you'd mute it within a week and it would be worthless.

So benchguard asks **two** questions before it fails anything, not one:

1. Is it slower than the threshold you set? (default 10%)
2. Is the slowdown bigger than the wobble it just measured?

Both have to be yes.

```mermaid
flowchart TD
    M[Measure the code now] --> D[Compare to baseline]
    D --> T{"Slower than your threshold?"}
    T -->|no| OK1([pass])
    T -->|yes| N{"Bigger than the noise?"}
    N -->|no| OK2([pass: too noisy to trust])
    N -->|yes| R([fail: real regression])
```

A 3% slowdown on a machine that wobbles 4% is not a regression, it's static, and
benchguard stays quiet about it. A 3042% slowdown clears both bars instantly.

Under the hood it takes hundreds of samples and reports the **median** instead of
the average, so one unlucky garbage collection pause can't skew the result. It
also warms up the CPU before the first measurement, because code always runs
slower on a cold start and that alone can look like a fake regression.

### It adjusts for how fast your machine is today

Here's a problem every benchmark tool has. Your laptop isn't the same speed all
day. Plug it in, unplug it, let it heat up, let a virus scan start, and the
*same code* reads 30% faster or slower. We hit this ourselves: unchanged code
reported "57% faster" an hour after recording. Flip that around and it's a
failed build for nothing.

So every time benchguard times your code, it also times a small fixed piece of
work right next to it. When the machine slows down, both slow down together, and
benchguard compares the *ratio*. The machine cancels out.

| same code, 8 fresh runs, one laptop | spread between runs |
| --- | ---: |
| raw time | 31.5% |
| time adjusted for machine speed | **4.4%** |

When the machine is noticeably faster or slower than when the baseline was
recorded, benchguard says so and shows the adjusted times.

## It tells you when your benchmark is lying

A false alarm is annoying. A benchmark that silently measures nothing is worse,
because it prints a confident green "ok" forever while production gets slower.

That happens more than you'd think. Say you write this:

```ts
bench("does nothing useful", () => 1 + 1);
```

The JavaScript engine is smart. It notices the result is never used and can skip
the work entirely, so you end up timing an empty loop. benchguard catches it:

```
measuring does nothing useful ... 0.8 ns/op  ±1.2%
    ! 0.77ns per op is suspiciously close to zero: the body may have been
      optimized away. Make the benchmark return a value that depends on the work.
```

It checks every measurement and warns you when:

- **the numbers are too noisy** to see a real regression (wobble over 10%)
- **too few samples** came back to trust the median
- **the time is near zero**, which usually means the work got optimized away
- **the function is too fast to time** on its own, so you should benchmark a
  bigger piece of work

Warnings never fail your build. They just tell you when the green checkmark
isn't earned.

One thing benchguard does for you automatically: it holds on to whatever your
function returns, so the engine can't decide your result is unused and delete
the call. That protects real work. It can't invent work that isn't there, though,
which is why `1 + 1` still gets flagged. The fix is always the same: benchmark
something real and return its result.

## Running it in CI (the right way)

Here's a trap. You record a baseline on your laptop, commit it, and CI compares
against it. But CI runs on a completely different computer. Different CPU,
different speed, other jobs running beside yours. Your laptop said 198 µs, the CI
machine says 217 µs, and nothing in your code changed. You're comparing two
computers, not two versions of your code.

The fix is simple: **don't compare against a number from somewhere else. Measure
both versions on the same machine, one right after the other.**

```mermaid
flowchart LR
    A[CI machine starts] --> B[Check out main<br/>and measure it]
    B --> C[Check out your PR<br/>and measure it]
    C --> D{Your PR slower<br/>than main?}
    D -->|no| E([pass])
    D -->|yes| F([fail])
```

Same CPU, same minute, same everything. The only thing that changed between the
two numbers is your code, which is exactly what you want to measure.

You don't have to write any of this. `npx benchguard init` already created
`.github/workflows/benchguard.yml`, which does exactly that. Commit it, open a
PR, and you're done.

When a PR makes something slower, the check fails and benchguard posts this as
a comment on the PR, right where the reviewer is already looking:

> ### 🔴 benchguard: bench/example.bench.mjs
>
> **1 benchmark(s) got slower.**
>
> | benchmark | before | after | change | result |
> | --- | ---: | ---: | ---: | --- |
> | find users by id | 388.16 µs | 5.24 ms | 13.5x slower | 🔴 slower, O(n) → O(n²) |
>
> > ⚠️ **find users by id** went from O(n) to O(n²). At 10x the data it would be **~106x slower** than before.

It's one comment per PR, updated on every push instead of piling up. The same
table goes on the run's summary page too.

What the workflow takes care of for you:

- **Your first PR doesn't fail.** The PR that adds benchguard has nothing to
  compare against yet, so it passes with a "benchguard is set up" note. It
  starts guarding from the next PR on.
- **New bench files need no workflow edits.** It runs everything in `bench/`.
- **The PR comment needs no setup.** The workflow passes GitHub's built-in
  token. PRs from forks don't get a comment (GitHub doesn't allow it), but the
  check and the summary page still work.
- **The threshold is 25% in CI.** Shared CI machines are noisy, and the
  regressions worth catching are 30x, not 3%. A guard that never cries wolf is a
  guard your team keeps turned on. Change `--threshold` in the workflow if you
  want it stricter.
- **Slowing something down on purpose?** Merge anyway. The next PR gets compared
  against the new `main`.
- **Nothing gets committed.** The baseline is measured fresh from `main` on every
  run and thrown away after.

The generated workflow uses `npm ci`. If you use pnpm or yarn, change the two
`npm ci` lines to your install command.

### Or keep it simple and commit a baseline

Without CI, commit the `benchguard.baseline.json` your first run wrote, and
every run after that checks against it. When a change is
*supposed* to affect speed, re-record and commit it, like updating a snapshot.

The machine-speed adjustment keeps a committed baseline honest far longer than
raw times would, but it can't fix everything: a new Node version or a different
CPU model changes what's fast. Re-record now and then. The CI workflow avoids the
problem completely because it measures both sides fresh, minutes apart.

## Things you should know

Benchmarks have some wobble that no trick fully removes, so a little care pays off:

- **Never compare numbers from two different machines.** Use the CI recipe above,
  which measures both versions on one machine. A laptop number against a CI
  number will send you chasing ghosts.
- **Pick a threshold that fits where it runs.** 10% is fine on a quiet machine.
  Shared CI runners are noisier, so 20% to 25% is more realistic. Set it loose
  enough that it never fake-fails you, since the regressions worth catching are
  usually huge, not 3%.
- **Benchmark with realistic data sizes.** The example above only shows a problem
  because it uses 5,000 orders. At 10 orders, the slow version looks fine.
- **Read the warnings.** If benchguard says a result is noisy or near zero, the
  green checkmark on that benchmark means nothing yet. Fix the benchmark first.

## A full working example

The repo has the complete story you saw at the top, ready to run:

- [`example/realworld/enrichOrders.ts`](example/realworld/enrichOrders.ts) is the
  service function, the kind of thing a `GET /orders` handler calls.
- [`example/realworld/enrichOrders.bench.ts`](example/realworld/enrichOrders.bench.ts)
  is the guard around it.

```bash
git clone https://github.com/shahzainshafique/benchguard
cd benchguard && npm install
npm run demo          # records a baseline on your machine, then checks it
```

Then swap the `Map` lookup in `enrichOrders.ts` for `customers.find(...)` and
run `npm run demo:check`. Watch it catch you.

## API

**From the terminal**

```bash
npx benchguard init           # create a starter benchmark and a GitHub workflow
npx benchguard                # run every *.bench.* file in ./bench
npx benchguard <files...>     # run specific bench files
npx benchguard scan           # no benchmarks: name the lines that get slow, using your tests
npx benchguard scan --since main   # only the ones your change made slow
npx benchguard --help
```

**In a bench file**

```ts
bench(name: string, fn: () => unknown | Promise<unknown>): void
scale(name: string, setup: (n: number) => () => unknown, opts?: { sizes?: number[] }): void
run(opts?: RunOptions): Promise<Comparison[] | undefined>

// if you just want the numbers and no baseline machinery:
measure(fn, opts?): Promise<Stats>
trustWarnings(stats): string[]   // same checks run() prints, as a list
```

**Command line flags**

These work on any bench file and override what's written inside it.

| flag              | env var                | what it does                          |
| ----------------- | ---------------------- | ------------------------------------- |
| `--update`        |                        | record a new baseline instead of checking (the first run does this on its own) |
| `--baseline path` | `BENCHGUARD_BASELINE`  | where to read or write the baseline   |
| `--threshold n`   | `BENCHGUARD_THRESHOLD` | how much slower before it fails, e.g. `0.25` |

A flag beats an env var, and an env var beats the value in your file. A
threshold that isn't a real number stops the run with an error instead of
quietly letting everything pass.

Colors turn off when the output isn't a terminal, or when `NO_COLOR` is set.

**`RunOptions`** (set inside your bench file)

| option           | default                    | what it does                             |
| ---------------- | -------------------------- | ---------------------------------------- |
| `threshold`      | `0.1`                      | how much slower before it fails          |
| `baseline`       | `benchguard.baseline.json` | where the recorded number lives          |
| `update`         | `--update` in argv         | record a new baseline instead of checking |
| `timeBudgetMs`   | `500`                      | how long to sample each benchmark        |
| `globalWarmupMs` | `300`                      | CPU warm up before the first measurement |
| `minSamples`     | `10`                       | fewest samples to collect                |

## License

MIT © [Shahzain Shafique](https://github.com/shahzainshafique)
