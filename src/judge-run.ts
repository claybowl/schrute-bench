import { loadDesks } from "./desks.js";
import { buildJudgePrompt, promptSha256, runJudge, type JudgeConfig } from "./judges.js";
import { readDeskFiles, readJudging, readRun, writeJudging, type Manifest } from "./bundle.js";
import { isDelivered, scoreDesk, summarize, zeroDesk, type Summary } from "./scoring.js";
import type { DeskJudging, JudgingRecord } from "./types.js";

export interface JudgeRunOptions {
  config: JudgeConfig;
  env?: NodeJS.ProcessEnv;
  concurrency?: number;
  /** Also run the optional extra judges for a second opinion. They never change the score. */
  extras?: boolean;
  /** Re-judge desks that already have scores. */
  force?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

/** Judge every desk in a bundle that has no scores yet, then write judging.json and results.json. */
export async function judgeBundle(dir: string, opts: JudgeRunOptions): Promise<{ summary: Summary; manifest: Manifest; judging: JudgingRecord }> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  const run = await readRun(dir);
  const desks = new Map(loadDesks().map((d) => [d.id, d]));
  const active = opts.config.judges.filter((j) => env[j.apiKeyEnv]);
  if (!active.length) throw new Error(`no judge has an API key; set at least one of ${opts.config.judges.map((j) => j.apiKeyEnv).join(", ")}`);
  for (const j of opts.config.judges) if (!env[j.apiKeyEnv]) log(`skipping ${j.provider} judge: ${j.apiKeyEnv} is not set`);

  const extraActive = opts.extras ? (opts.config.extras ?? []).filter((j) => env[j.apiKeyEnv]) : [];
  const previous = opts.force ? null : await readJudging(dir);
  const done = new Map((previous?.desks ?? []).filter((d) => d.dw != null).map((d) => [d.deskId, d]));
  const results = new Map<string, DeskJudging>();

  const queue = run.desks.filter((rec) => {
    if (done.has(rec.deskId)) {
      results.set(rec.deskId, done.get(rec.deskId)!);
      return false;
    }
    if (!isDelivered(rec.status)) {
      results.set(rec.deskId, zeroDesk(rec.deskId, `scored zero: ${rec.status}${rec.error ? ` (${rec.error})` : ""}`));
      return false;
    }
    return true;
  });

  const worker = async () => {
    for (let rec = queue.shift(); rec; rec = queue.shift()) {
      const desk = desks.get(rec.deskId);
      if (!desk) throw new Error(`bundle has unknown desk ${rec.deskId}`);
      const prompt = buildJudgePrompt(desk, await readDeskFiles(dir, run, rec.deskId), opts.config.maxWorkChars);
      const settled = await Promise.allSettled(active.map((j) => runJudge(j, env[j.apiKeyEnv]!, prompt, opts.fetchImpl)));
      const verdicts = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
      const errors = settled.flatMap((s, i) => (s.status === "rejected" ? [`${active[i]!.provider} (${active[i]!.model}): ${String((s.reason as Error)?.message ?? s.reason)}`] : []));
      const extraSettled = await Promise.allSettled(extraActive.map((j) => runJudge(j, env[j.apiKeyEnv]!, prompt, opts.fetchImpl)));
      const extraVerdicts = extraSettled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
      const judged = scoreDesk(rec.deskId, verdicts, errors, opts.config.judges.length, opts.config.disagreementThreshold, rec.credit);
      if (extraVerdicts.length) judged.extraVerdicts = extraVerdicts;
      results.set(rec.deskId, judged);
      log(`judged    ${rec.deskId}: ${judged.dw ?? "unscored"}${judged.flagged ? " (flagged)" : ""}${errors.length ? ` [${errors.join("; ")}]` : ""}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, worker));

  const judging: JudgingRecord = {
    judgeConfigVersion: opts.config.version,
    promptSha256: promptSha256(),
    judges: opts.config.judges.map((j) => ({ provider: j.provider, model: j.model })),
    judgedAt: new Date().toISOString(),
    desks: run.desks.map((d) => results.get(d.deskId)!),
  };
  const summary = summarize(run, judging.desks);
  const manifest = await writeJudging(dir, judging, { runId: run.runId, system: run.system, ...summary });
  return { summary, manifest, judging };
}
