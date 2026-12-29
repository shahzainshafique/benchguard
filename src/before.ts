import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { TEST_PATH } from "./paths.js";

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error((r.stderr || String(r.error ?? "git failed")).trim());
  return r.stdout;
}
const paths = (out: string) => out.split("\0").filter(Boolean);

const CODE = /\.[cm]?[jt]sx?$/;

export interface Changes {
  /** The top folder of the repository, and where the project is in it. */
  top: string;
  dir: string;
  /** The commit to compare with. */
  base: string;
  /** Files that differ from it, saved or not, from the project's folder. */
  changed: Set<string>;
  /** Everything git knows about. Other files, like build output, can't be compared. */
  known: Set<string>;
}

/** What changed since this branch left `ref`, including edits that aren't committed yet. */
export function changesSince(ref: string, cwd: string): Changes {
  const top = realpathSync.native(git(["rev-parse", "--show-toplevel"], cwd).trim());
  const base = git(["merge-base", ref, "HEAD"], cwd).trim();
  const isNew = paths(git(["ls-files", "--others", "--exclude-standard", "-z"], top));
  const dir = relative(top, cwd);
  const here = (list: string[]) => new Set(list.map((p) => relative(dir, p).replace(/\\/g, "/")));
  return {
    top,
    dir,
    base,
    changed: here([...paths(git(["diff", "--name-only", "--no-renames", "-z", base], top)), ...isNew]),
    known: here([...paths(git(["ls-files", "-z"], top)), ...isNew]),
  };
}

export const isCode = (path: string) => CODE.test(path) && !TEST_PATH.test(path);

/** A copy of the project as it was: its folder, a way to give it today's tests, and the undo. */
export interface Before {
  cwd: string;
  useNewTests(): void;
  remove(): void;
}

export function copyOfBefore({ top, dir, base, changed }: Changes): Before {
  const copy = realpathSync.native(mkdtempSync(join(tmpdir(), "benchguard-before-")));
  const links: string[] = [];
  const remove = () => {
    // The links first, on their own: deleting the folder must never reach the real node_modules through one.
    for (const link of links.splice(0)) unlinkSync(link);
    rmSync(copy, { recursive: true, force: true, maxRetries: 3 });
  };
  const useNewTests = () => {
    for (const path of changed) {
      const [from, to] = [join(top, dir, path), join(copy, dir, path)];
      if (!TEST_PATH.test(path)) continue;
      if (!existsSync(from)) rmSync(to, { force: true });
      else {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
    }
  };
  try {
    // With an index of its own, so nothing in the repository changes: no branch, no worktree, no staged files.
    const index = { GIT_INDEX_FILE: join(copy, ".benchguard-index") };
    git(["read-tree", base], top, index);
    git(["checkout-index", "--all", "--force", `--prefix=${copy.replace(/\\/g, "/")}/`], top, index);
    const packages = new Set(paths(git(["ls-files", "-z", "*package.json"], top)).map(dirname));
    for (const at of new Set([".", dir || ".", ...packages])) {
      for (const [name, type] of [["node_modules", "junction"], [".env", "file"]] as const) {
        const [from, to] = [join(top, at, name), join(copy, at, name)];
        if (!existsSync(from) || existsSync(to) || !existsSync(dirname(to))) continue;
        if (type === "file") copyFileSync(from, to);
        else {
          symlinkSync(from, to, type);
          links.push(to);
        }
      }
    }
    return { cwd: join(copy, dir), useNewTests, remove };
  } catch (e) {
    remove();
    throw e;
  }
}
