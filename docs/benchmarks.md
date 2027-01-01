# Benchmark guide

`npx benchguard scan` needs no setup and finds lines that get slow as data
grows. This page is about the other half of benchguard: you write a small
benchmark for a function that matters, and the build fails when a change makes
it slower.

[Start](#start-in-a-minute) ·
[Your own benchmark](#write-your-own) ·
[Growth](#catch-slowdowns-that-havent-happened-yet) ·
[CI](#in-ci) ·
[False alarms](#why-it-doesnt-cry-wolf) ·
[Warnings](#when-the-benchmark-itself-is-wrong) ·
[API](#api)

## Start in a minute

```bash
npm install --save-dev benchguard
npx benchguard init
```

```
  create  bench/example.bench.mjs
  create  .github/workflows/benchguard.yml
```

That's a working starter benchmark and a CI workflow. Run it once:

```bash
npx benchguard
```

```
  ● find users by id  388.16 µs   O(n)

No baseline yet, so this run is now the baseline (benchguard.baseline.json).
Change some code and run it again to compare.
```

Now break it on purpose. Open `bench/example.bench.mjs`, swap the `Map` lookup
for `.find()` like the comment says, and run it again:

```
  ✗ find users by id  388.16 µs → 4.92 ms    12.7x slower
      before ▇▇
      after  ▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇
      growth O(n) → O(n²)   At 10x the data: ~98x slower than before.

✗ 1 benchmark(s) got slower.
  If this slowdown is on purpose, re-record the baseline with --update.
```

It exits with code 1, so CI fails the build on its own. The recorded number works
like a snapshot test: a snapshot saves what your output looked like, this saves
how fast it ran.

## Write your own

A bench file is a plain script, not a special test format:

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

- **Put bench files in `bench/` and end the name with `.bench.mjs`** (or
  `.bench.mts` for TypeScript). `npx benchguard` runs all of them, and they share
  one baseline file.
- **Use `.mjs`, not `.js`.** A `.js` file with `import` crashes in any project
  that hasn't set `"type": "module"`. Same for TypeScript: use `.mts`.
- **Return the result** of the work you're timing, so the JavaScript engine can't
  skip it.
- **Async works.** Return a promise and every run gets awaited.
- **Use `scale()` for anything that loops over a list**, and `bench()` for
  everything else.

**TypeScript:** if your project has `tsx` installed, `npx benchguard` uses it for
`.ts` and `.mts` files. Without it, they still run on Node 22.18 and newer when
your project has `"type": "module"`. When one won't load, benchguard tells you to
`npm i -D tsx`.

## Catch slowdowns that haven't happened yet

A slowdown on your test data is only half the story. The other half is how the
time grows. A `Map` lookup per user is O(n): twice the users, twice the time. A
`.find()` per user is O(n²): twice the users, four times the time.

`scale()` checks the growth. Give it a function that builds input of any size:

```js
import { scale, run } from "benchguard";

scale("enrichOrders", (n) => {
  const customers = makeCustomers(n);       // building the data isn't timed
  const orders = makeOrders(n * 5);
  return () => enrichOrders(orders, customers);   // this is what gets timed
});

await run();
```

It runs at 500, 1,000, 2,000 and 4,000 and fits a curve through the times. If a
change bends the curve from O(n) to O(n²), the build fails **even if it's barely
slower at your test sizes**. Pick your own sizes with
`scale(name, setup, { sizes: [100, 1000, 10000] })`.

Run through `npx benchguard`, it also counts the steps your code takes and names
the line behind the change:

```
      growth O(n) → O(n²)   At 10x the data: ~171x slower than before.
      bench/example.bench.mjs:7  return wanted.map((id) => users.find((u) => u.id === id));
      8,002,000 steps at the largest size, was 4,000
```

A step count is the same on a busy laptop and a quiet one, so the count decides
O(n) or O(n²), and the timer only decides "slower". Counting happens in a separate
run first, to keep the timings clean, so each bench file runs twice. Work inside
sorting, regular expressions and `...` copies isn't counted, only timed. The idea
comes from [trend-prof](https://doi.org/10.1145/1287624.1287681) (2007).

## In CI

**Don't compare your laptop with a CI machine.** They're different computers, so
the numbers differ even when your code didn't change. Measure both versions on
the same machine, one right after the other:

```mermaid
flowchart LR
    A[CI machine starts] --> B[Check out main<br/>and measure it]
    B --> C[Check out your PR<br/>and measure it]
    C --> D{Your PR slower<br/>than main?}
    D -->|no| E([pass])
    D -->|yes| F([fail])
```

The workflow from `npx benchguard init` does exactly that. Commit it and open a
PR. When something gets slower, the check fails and the PR gets one comment,
updated on every push:

> ### 🔴 benchguard: bench/example.bench.mjs
>
> **1 benchmark(s) got slower.**
>
> | benchmark | before | after | change | result |
> | --- | ---: | ---: | ---: | --- |
> | find users by id | 388.16 µs | 5.24 ms | 13.5x slower | 🔴 slower, O(n) → O(n²) |
>
> > ⚠️ **find users by id** went from O(n) to O(n²). At 10x the data it would be **~106x slower** than before.

Good to know:

- **Your first PR doesn't fail.** There's nothing to compare against yet, so it
  passes with a note and starts guarding from the next PR on.
- **New bench files need no workflow edits.** It runs everything in `bench/`.
- **PRs from forks don't get a comment**, because GitHub doesn't allow it. The
  check and the run's summary page still work.
- **The threshold is 25% in CI.** Shared machines are noisy, and the slowdowns
  worth catching are 30x, not 3%. Change `--threshold` in the workflow if you want
  it stricter.
- **Slower on purpose?** Merge anyway. The next PR is compared with the new `main`.
- **Nothing gets committed.** The baseline is measured fresh on every run.
- **pnpm or yarn?** Change the two `npm ci` lines to your install command.

### Without CI

Commit the `benchguard.baseline.json` from your first run, and every later run
checks against it. When a change is supposed to affect speed, run with `--update`
and commit the new file. Re-record now and then: a new Node version or a
different CPU changes what's fast.

## Why it doesn't cry wolf

Run the same function twice and you get two slightly different times. If the build
failed every time a number moved by 4%, you'd mute the tool within a week. So both
of these have to be true before it fails anything:

1. It's slower than your threshold (10% by default).
2. The slowdown is bigger than the wobble it just measured.

It takes many samples, reports the **median** so one garbage collection pause
can't skew the result, and warms up the CPU first, because code always runs slower
on a cold start.

**It also adjusts for how fast your machine is today.** A laptop that's hot,
unplugged or busy can run the same code 30% slower. So every time benchguard times
your code, it times a small fixed piece of work right next to it and compares the
ratio:

| same code, 8 fresh runs, one laptop | spread between runs |
| --- | ---: |
| raw time | 31.5% |
| time adjusted for machine speed | **4.4%** |

When the machine is clearly faster or slower than it was for the baseline,
benchguard says so and shows the adjusted times.

## When the benchmark itself is wrong

A benchmark that measures nothing prints a green "ok" forever while production
gets slower. For example:

```ts
bench("does nothing useful", () => 1 + 1);
```

The JavaScript engine can skip work nobody uses, so this times an empty loop.
benchguard notices:

```
measuring does nothing useful ... 0.8 ns/op  ±1.2%
    ! 0.77ns per op is suspiciously close to zero: the body may have been
      optimized away. Make the benchmark return a value that depends on the work.
```

It warns you when:

- **the numbers are too noisy** to see a real slowdown (wobble over 10%)
- **too few samples** came back to trust the median
- **the time is near zero**, which usually means the work was skipped
- **the function is too fast to time** on its own, so benchmark a bigger piece

Warnings never fail your build. They tell you that the green result on that
benchmark means nothing yet.

## A full example

- [`example/realworld/enrichOrders.ts`](../example/realworld/enrichOrders.ts) is
  the kind of function a `GET /orders` handler calls.
- [`example/realworld/enrichOrders.bench.ts`](../example/realworld/enrichOrders.bench.ts)
  is the guard around it.

```bash
git clone https://github.com/shahzainshafique/benchguard
cd benchguard && npm install
npm run demo          # records a baseline on your machine, then checks it
```

Then swap the `Map` lookup in `enrichOrders.ts` for `customers.find(...)` and run
`npm run demo:check`.

## API

**In the terminal**

```bash
npx benchguard init                # create a starter benchmark and a GitHub workflow
npx benchguard                     # run every *.bench.* file in ./bench
npx benchguard <files...>          # run specific bench files
npx benchguard scan                # no benchmarks: name the lines that get slow, using your tests
npx benchguard scan --since main   # only the ones your change made slow
npx benchguard --help
```

**In a bench file**

```ts
bench(name: string, fn: () => unknown | Promise<unknown>): void
scale(name: string, setup: (n: number) => () => unknown, opts?: { sizes?: number[] }): void
run(opts?: RunOptions): Promise<Comparison[] | undefined>

// if you just want the numbers, without a baseline:
measure(fn, opts?): Promise<Stats>
trustWarnings(stats): string[]   // the same checks run() prints, as a list
```

**Flags.** These work on any bench file. A flag beats an env var, and an env var
beats the value in your file. A threshold that isn't a real number stops the run
with an error.

| flag              | env var                | what it does                          |
| ----------------- | ---------------------- | ------------------------------------- |
| `--update`        |                        | record a new baseline instead of checking (the first run does this on its own) |
| `--baseline path` | `BENCHGUARD_BASELINE`  | where to read or write the baseline   |
| `--threshold n`   | `BENCHGUARD_THRESHOLD` | how much slower before it fails, e.g. `0.25` |

**`RunOptions`**, set inside your bench file:

| option           | default                    | what it does                             |
| ---------------- | -------------------------- | ---------------------------------------- |
| `threshold`      | `0.1`                      | how much slower before it fails          |
| `baseline`       | `benchguard.baseline.json` | where the recorded number lives          |
| `update`         | `--update` in argv         | record a new baseline instead of checking |
| `timeBudgetMs`   | `500`                      | how long to sample each benchmark        |
| `globalWarmupMs` | `300`                      | CPU warm up before the first measurement |
| `minSamples`     | `10`                       | fewest samples to collect                |

Colors turn off when the output isn't a terminal, or when `NO_COLOR` is set.
