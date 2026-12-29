import childProcess from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import timers from "node:timers";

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
  wrap(http, ["request", "get"]);
  wrap(https, ["request", "get"]);
  wrap(net.Socket.prototype, ["connect", "write", "end", "destroy"]);
  wrap(dgram.Socket.prototype, ["send"]);
  wrap(process, ["exit", "kill", "abort", "chdir", "nextTick"]);
  wrap(globalThis, [...TIMERS, "queueMicrotask"]);
  wrap(timers, TIMERS);
  syncBuiltinESMExports();
}

/** Run something with every way out of the process blocked. */
export function guard<T>(run: () => T): T {
  replaying = true;
  try {
    return run();
  } finally {
    replaying = false;
  }
}
