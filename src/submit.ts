/**
 * Opens a pull request that adds a result bundle to the leaderboard repo, using only the
 * GitHub REST API and the submitter's token: fork (if needed), blobs, tree, commit, branch, PR.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { readRun } from "./bundle.js";
import type { Summary } from "./scoring.js";
import type { VerifyReport } from "./verify.js";

/** Submissions live in the benchmark repo itself. Override with --leaderboard to post elsewhere. */
export const DEFAULT_LEADERBOARD_REPO = "claybowl/schrute-bench";

export interface SubmitOptions {
  repo: string;
  token: string;
  report: VerifyReport;
  base?: string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export function slugify(s: string): string {
  const slug = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").replace(/-+$/, "").slice(0, 60);
  return slug || "system";
}

/** GITHUB_TOKEN, then GH_TOKEN, then `gh auth token` if the GitHub CLI is signed in. */
export async function findGitHubToken(env = process.env): Promise<string | null> {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  if (env.GH_TOKEN) return env.GH_TOKEN;
  try {
    const { stdout } = await promisify(execFile)("gh", ["auth", "token"]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function walk(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(root, p)));
    else if (e.isFile()) out.push(relative(root, p).split(sep).join("/"));
  }
  return out.sort();
}

export function prBody(system: string, runId: string, report: VerifyReport): string {
  const s = report.summary as Summary;
  return [
    `Submission of **${system}**, run \`${runId}\`.`,
    "",
    "| | |",
    "|---|---|",
    `| Mean Dw | **${s.meanDw}** / 10 over ${s.desks} desks |`,
    `| Division | ${report.division} |`,
    `| Category | ${report.category} |`,
    `| Settings | ${report.official ? "official" : "unofficial"} |`,
    `| Status | ${Object.entries(s.byStatus).map(([k, v]) => `${k} ${v}`).join(", ")} |`,
    `| Wall time | ${s.wallTimeMin} min |`,
    `| Reported cost | ${s.reportedCostUsd != null ? `$${s.reportedCostUsd}` : "not reported"} |`,
    `| Bundle sha256 | \`${report.bundleSha256}\` |`,
    "",
    report.notes.length ? `Notes:\n${report.notes.map((n) => `- ${n}`).join("\n")}` : "",
    "",
    "_Self-reported. CI verifies the bundle and re-judges a sample of desks before a maintainer merges._",
  ].join("\n");
}

export async function submitBundle(dir: string, opts: SubmitOptions): Promise<{ url: string | null; branch: string; files: number }> {
  const log = opts.log ?? (() => {});
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.base ?? "main";
  if (!opts.report.ok) throw new Error("bundle failed verification; fix it before submitting");
  if (!opts.report.summary) throw new Error("bundle is not judged yet");
  const run = await readRun(dir);
  const slug = slugify(run.system);
  const branch = `submit/${slug}-${run.runId}`;
  const prefix = `submissions/${slug}/${run.runId}`;
  const paths = await walk(dir);
  if (opts.dryRun) {
    log(`dry run: would open a PR on ${opts.repo} from branch ${branch} adding ${paths.length} files under ${prefix}/`);
    return { url: null, branch, files: paths.length };
  }

  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${opts.token}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };

  const [owner, name] = opts.repo.split("/");
  if (!owner || !name) throw new Error(`--leaderboard must be owner/repo, got ${opts.repo}`);
  const me = (await api("GET", "/user")).login as string;

  let target = opts.repo;
  if (me.toLowerCase() !== owner.toLowerCase()) {
    log(`forking ${opts.repo} to ${me}`);
    target = (await api("POST", `/repos/${owner}/${name}/forks`, { default_branch_only: true })).full_name as string;
    for (let i = 0; ; i++) {
      try {
        await api("GET", `/repos/${target}/git/ref/heads/${base}`);
        break;
      } catch (err) {
        if (i >= 20) throw err;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    await api("POST", `/repos/${target}/merge-upstream`, { branch: base }).catch(() => null);
  }

  const baseSha = (await api("GET", `/repos/${owner}/${name}/git/ref/heads/${base}`)).object.sha as string;
  const baseTree = (await api("GET", `/repos/${owner}/${name}/git/commits/${baseSha}`)).tree.sha as string;

  log(`uploading ${paths.length} files`);
  const tree: { path: string; mode: string; type: string; sha: string }[] = [];
  for (const rel of paths) {
    const content = (await readFile(join(dir, ...rel.split("/")))).toString("base64");
    const blob = await api("POST", `/repos/${target}/git/blobs`, { content, encoding: "base64" });
    tree.push({ path: `${prefix}/${rel}`, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await api("POST", `/repos/${target}/git/trees`, { base_tree: baseTree, tree });
  const commit = await api("POST", `/repos/${target}/git/commits`, {
    message: `Add ${run.system} run ${run.runId}`,
    tree: newTree.sha,
    parents: [baseSha],
  });
  await api("POST", `/repos/${target}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
  const pr = await api("POST", `/repos/${owner}/${name}/pulls`, {
    title: `Submission: ${run.system} (${run.runId}), Dw ${opts.report.summary.meanDw}`,
    head: target === opts.repo ? branch : `${me}:${branch}`,
    base,
    body: prBody(run.system, run.runId, opts.report),
    maintainer_can_modify: true,
  });
  return { url: pr.html_url as string, branch, files: paths.length };
}
