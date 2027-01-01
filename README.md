# benchguard

[![npm version](https://img.shields.io/npm/v/benchguard.svg)](https://www.npmjs.com/package/benchguard)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

### Your tests use 3 items. Your users have 20,000.

Some lines are instant on 3 items and take seconds on 20,000. Your tests pass
either way. benchguard names those lines, using the tests you already have:

```bash
npx benchguard scan
```

![benchguard scans nedb and names one slow line, lib/model.js:331](https://raw.githubusercontent.com/shahzainshafique/benchguard/main/docs/scan.gif)

*A real scan of the [nedb](https://github.com/louischatriot/nedb) database, with
nothing cut. Because of that line, adding 20,000 values to a list of 20,000 takes
about 6 seconds.*

No benchmarks to write. No config. No dependencies.

## You probably have one of these installed

I ran it on 168 popular npm packages. It found nine slowdowns worth fixing.
Four of them:

| package | downloads a week | try this | and wait |
| --- | ---: | --- | ---: |
| lodash | 190M | `_.pullAll` 50,000 values from a list of 50,000 | **1.5 s** |
| cli-table3 | 44.5M | print a table with 20,000 rows | **12 s** |
| jsonata | 3.1M | `$distinct` on 50,000 different IDs | **5 s** |
| json2csv | 1.7M | `unwind` one record with 10,000 items | **15 s** |

With lodash, `_.difference` does the same job in 0.004 seconds. All timed on the
latest releases as of 1 January 2027.

These are good libraries, and nobody writes this on purpose. The code works, the
tests pass, and then someone shows up with a long list.
[Read about all nine](https://shahzainshafique.github.io/blog/posts/slow-code-in-npm-packages.html).

## How it works

1. It runs your tests and remembers the calls that pass a list.
2. It repeats those calls with 50, 100 and 200 items.
3. It counts how many times each line runs.
4. If twice the items means four times the work, it names the line.

It counts steps instead of timing them, so your busy laptop and a CI machine give
the same answer. While it repeats a call, writing files, the network and
databases are blocked.

Works with **Jest, Vitest, Mocha, Jasmine, tape, AVA** and **`node --test`**, on
Node 18 and newer.

## Catch it in the pull request

```bash
npx benchguard scan --since main
```

```
  ✗ src/slots.ts:9   O(n²)
      .filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i && a.day === day)
      200 items      20,100 steps, was 200
      20,000 items   about 201,000,000 steps
      found by growing doctor.appointments in dayTimes()

  This change makes 1 line slow on long lists. 5 functions checked, 3 lines were already slow before.
```

Only what your change made slow. The old problems stay out of it.

To get that as a comment on GitHub pull requests:

```bash
npm install --save-dev benchguard
npx benchguard init
```

You get one comment, and only when there's something to say. The scan never fails
your build. `init` also adds a starter benchmark, and that one
[can](#fail-the-build-when-a-function-gets-slower).

<details>
<summary>Or add it to a workflow you already have</summary>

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

When a slow line runs code you changed, benchguard repeats the same calls on a
temporary copy of the old version, with the packages you have installed now.
Your branch and files aren't touched. If the old version can't run that way, it
says so and doesn't comment. If only docs or tests changed, it doesn't run.

</details>

## Fair questions

**Won't a code review catch this?** Sometimes. But `.includes()` inside a
`.filter()` looks the same in a diff whether the list has 5 items or 50,000. A
reviewer reads the code. This runs it.

**Is every line it names a bug?** No. In those 168 packages it named 75 lines,
and nine were clearly worth fixing. It shows you where to look. If that list
never gets long, ignore it.

**How long does it take?** Most of those packages took under 30 seconds. A big
test suite can take several minutes.

**What does it miss?**
- Functions your tests never pass a list to.
- Long strings. It grows lists, not text.
- Async functions, for now.
- Bun, and Vitest's browser mode and `vmThreads` and `vmForks` pools.
- Tests written as ES modules on Node older than 22.15, unless you use Vitest.

## Fail the build when a function gets slower

This change passes every test, and it even looks cleaner:

```diff
- const byId = new Map(customers.map(c => [c.id, c]));
- const customer = byId.get(order.customerId);
+ const customer = customers.find(c => c.id === order.customerId);
```

It's also **31x slower**. Write a small benchmark for the functions that matter,
and a change like that turns the build red:

```
  ✗ enrichOrders (5k orders x 1k customers)  198.38 µs → 6.23 ms  31.4x slower
```

`npx benchguard init` sets it up. The
[benchmark guide](https://github.com/shahzainshafique/benchguard/blob/main/docs/benchmarks.md)
covers the rest: CI, noisy machines, every option.

---

Did it name something silly, or miss something slow?
[Open an issue](https://github.com/shahzainshafique/benchguard/issues). That's
how it gets better.

MIT © [Shahzain Shafique](https://github.com/shahzainshafique)
