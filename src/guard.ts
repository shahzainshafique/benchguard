import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import timers from "node:timers";
import { promiseHooks } from "node:v8";

/** Tests can take the global one away. */
const { Reflect } = globalThis;

/**
 * Replaying a function with made-up data must not touch anything real: no
 * files, no processes, no network, no database.
 *
 * The wrappers go in before the project loads and check a flag on each call.
 * Blocking later would miss code that already holds `const { writeFile } = fs`,
 * and a database connection the tests opened, which is why writing to a socket
 * is blocked and not just opening one. Timers are blocked too: they would run
 * their code after the replay, when nothing is blocked any more.
 */
let replaying = false;
let installed = false;
/** Set for everything a replay starts, so code that carries on later, after an `await`, is still blocked then. */
const inside = new AsyncLocalStorage<true>();

const FS = [
  "appendFile", "chmod", "chown", "copyFile", "cp", "createWriteStream", "link", "mkdir", "mkdtemp", "open", "rename",
  "rm", "rmdir", "symlink", "truncate", "ftruncate", "unlink", "utimes", "write", "writev", "writeFile",
];

const TIMERS = ["setTimeout", "setInterval", "setImmediate"];

function wrap(owner: object, names: string[]): void {
  const target = owner as Record<string, unknown>;
  for (const name of names) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = new Proxy(original, {
      apply(fn, self, args) {
        if (replaying) throw new Error(`benchguard: ${name} is blocked during replay`);
        // Later there's nobody left to catch an error, so do nothing at all.
        if (inside.getStore()) return;
        return Reflect.apply(fn, self, args);
      },
    });
  }
}

export function installGuard(): void {
  if (installed) return;
  installed = true;
  wrap(fs, FS.flatMap((name) => [name, `${name}Sync`]));
  wrap(fs.promises, FS);
  wrap(childProcess, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
  // Importing these also loads all of fetch and WebSocket, which takes as long as starting Node. Requiring them doesn't.
  const require = createRequire(import.meta.url);
  wrap(require("node:http"), ["request", "get"]);
  wrap(require("node:https"), ["request", "get"]);
  wrap(net.Socket.prototype, ["connect", "write", "end", "destroy"]);
  wrap(dgram.Socket.prototype, ["send"]);
  wrap(process, ["exit", "kill", "abort", "chdir", "nextTick"]);
  wrap(globalThis, [...TIMERS, "queueMicrotask"]);
  wrap(timers, TIMERS);
  syncBuiltinESMExports();
  // What a replay started can also fail later, like a stream that was closed already. That isn't a failed test.
  const { emit } = process;
  process.emit = function (this: NodeJS.Process, ...args: unknown[]) {
    return (args[0] === "uncaughtException" && inside.getStore()) || Reflect.apply(emit, this, args);
  } as typeof emit;
}

/** Run something with every way out of the process blocked. */
export function guard<T>(run: () => T): T {
  replaying = true;
  try {
    return inside.run(true, run);
  } finally {
    replaying = false;
  }
}

let adding = false;
let staying = false;

/**
 * Calls back when guarded code makes a promise. If one of those fails later,
 * nobody is waiting for it, and Node would end the project's test run. So each
 * gets a handler, and once there has been one, so do those that come after.
 */
export function onPromise(seen: () => void): () => void {
  let any = false;
  let done = false;
  const stop = promiseHooks.onInit((promise) => {
    if (adding || !inside.getStore()) return;
    any = true;
    if (!done) seen();
    adding = true;
    Promise.prototype.then.call(promise, undefined, () => {});
    adding = false;
  }) as unknown as () => void;
  return () => {
    done = true;
    if (!any || staying) stop();
    else staying = true;
  };
}
