import { randomInt } from "node:crypto";
import { readDeskFiles, readJudging, readRun, readUpstream } from "./bundle.js";
import { loadDesks } from "./desks.js";
import { buildJudgePrompt, runJudge, type JudgeConfig } from "./judges.js";
import { combine, dw, isDelivered } from "./scoring.js";

export interface RejudgeReport {
  bundleSha256?: string;
  judgedWith?: string;
  checkedAt?: string;
  sampled: { deskId: string; claimedRawDw: number | null; rejudgedRawDw: number | null; diff: number | null; errors: string[] }[];
  meanAbsDiff: number | null;
  maxAbsDiff: number | null;
  tolerance: number;
  pass: boolean;
}

/**
 * Re-judges a random sample of delivered desks with the verifier's own keys and compares the
 * raw Dw with what the bundle claims. Used by leaderboard CI; the bundle is not modified.
 */
export async function rejudgeSample(
  dir: string,
  opts: { config: JudgeConfig; sample: number; tolerance?: number; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; log?: (l: string) => void },
): Promise<RejudgeReport> {
  const env = opts.env ?? process.env;
  const tolerance = opts.tolerance ?? 1.5;
  const run = await readRun(dir);
  const judging = await readJudging(dir);
  if (!judging) throw new Error("bundle is not judged");
  const claimed = new Map(judging.desks.map((d) => [d.deskId, d]));
  const desks = new Map(loadDesks().map((d) => [d.id, d]));
  const active = opts.config.judges.filter((j) => env[j.apiKeyEnv]);
  if (!active.length) throw new Error("no judge API keys for re-judging");

  const pool = run.desks.filter((d) => isDelivered(d.status)).map((d) => d.deskId);
  const picked: string[] = [];
  while (pool.length && picked.length < opts.sample) picked.push(pool.splice(randomInt(pool.length), 1)[0]!);

  const sampled: RejudgeReport["sampled"] = [];
  for (const deskId of picked) {
    const prompt = buildJudgePrompt(desks.get(deskId)!, await readDeskFiles(dir, run, deskId), opts.config.maxWorkChars, await readUpstream(dir, run, desks.get(deskId)!, desks));
    const settled = await Promise.allSettled(active.map((j) => runJudge(j, env[j.apiKeyEnv]!, prompt, opts.fetchImpl)));
    const verdicts = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    const errors = settled.flatMap((s, i) => (s.status === "rejected" ? [`${active[i]!.provider}: ${String((s.reason as Error)?.message ?? s.reason)}`] : []));
    const rejudged = verdicts.length ? dw(combine(verdicts)) : null;
    const claimedRaw = claimed.get(deskId)?.rawDw ?? null;
    const diff = rejudged != null && claimedRaw != null ? Math.round((rejudged - claimedRaw) * 100) / 100 : null;
    sampled.push({ deskId, claimedRawDw: claimedRaw, rejudgedRawDw: rejudged, diff, errors });
    opts.log?.(`rejudged  ${deskId}: claimed ${claimedRaw}, now ${rejudged}${errors.length ? ` [${errors.join("; ")}]` : ""}`);
  }
  const diffs = sampled.map((s) => s.diff).filter((d): d is number => d != null).map(Math.abs);
  const meanAbsDiff = diffs.length ? Math.round((diffs.reduce((a, b) => a + b, 0) / diffs.length) * 100) / 100 : null;
  const maxAbsDiff = diffs.length ? Math.max(...diffs) : null;
  return { sampled, meanAbsDiff, maxAbsDiff, tolerance, pass: meanAbsDiff != null && meanAbsDiff <= tolerance && diffs.length === sampled.length };
}
