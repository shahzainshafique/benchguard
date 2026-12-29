import { readFileSync } from "node:fs";
import { dim } from "./color.js";

/**
 * Post the results as a comment on the pull request, or update the one we
 * posted before (`marker` tells it which), so a PR never fills up with them.
 * Only in GitHub Actions on a pull_request, and only with GITHUB_TOKEN set.
 */
export async function commentOnPr(marker: string, markdown: string, credit: string, { onlyUpdate = false } = {}): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repo || !eventPath || !markdown.trim()) return;
  let pr: number | undefined;
  try {
    pr = JSON.parse(readFileSync(eventPath, "utf8")).pull_request?.number;
  } catch {
    return;
  }
  if (!pr) return;

  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "benchguard",
  };
  const body =
    `${marker}\n${markdown.trim()}\n\n<sub>${credit} [benchguard](https://github.com/shahzainshafique/benchguard).</sub>\n`;
  try {
    // ponytail: only looks at the first 100 comments; a PR with more gets a second benchguard comment.
    const list = await fetch(`${api}/repos/${repo}/issues/${pr}/comments?per_page=100`, { headers });
    const existing = list.ok
      ? ((await list.json()) as { id: number; body?: string }[]).find((c) => c.body?.includes(marker))
      : undefined;
    if (onlyUpdate && !existing) return;
    const res = existing
      ? await fetch(`${api}/repos/${repo}/issues/comments/${existing.id}`, { method: "PATCH", headers, body: JSON.stringify({ body }) })
      : await fetch(`${api}/repos/${repo}/issues/${pr}/comments`, { method: "POST", headers, body: JSON.stringify({ body }) });
    if (res.ok) console.log(dim(`\n  ${existing ? "Updated" : "Posted"} the results on PR #${pr}.`));
    else
      console.log(
        dim(
          `\n  note: couldn't comment on the PR (HTTP ${res.status}). PRs from forks can't; ` +
            `otherwise add \`permissions: pull-requests: write\` to the workflow.`,
        ),
      );
  } catch (e) {
    console.log(dim(`\n  note: couldn't comment on the PR: ${(e as Error).message}`));
  }
}
