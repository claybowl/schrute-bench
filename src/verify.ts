import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { computeManifest, readJudging, readRun, type Manifest } from "./bundle.js";
import { loadDesks, upstreamInSet } from "./desks.js";
import { CURRENT_JUDGE_VERSION, loadJudgeConfig, promptSha256, SELF_GRADED } from "./judges.js";
import { applyCredit, combine, dw, GRACE_FRACTION, isDelivered, lateCredit, summarize, type Summary } from "./scoring.js";
import { BENCHMARK, BENCHMARK_VERSION } from "./version.js";
import { checkTrace, parseTrace } from "./trace.js";
import { orchScore, runScore, type OrchestrationRecord } from "./orchestration.js";

const TRACE_FILE = "trace.jsonl";
const ORCHESTRATION_FILE = "orchestration.json";

export interface VerifyReport {
  ok: boolean;
  /** True when the run used official settings: real time budgets, pinned judges, every desk scored. */
  official: boolean;
  category: "full" | "lite";
  /** Timed: deadlines enforced. Open: no deadlines; ranked on its own board. */
  division: "timed" | "open";
  problems: string[];
  notes: string[];
  summary: Summary | null;
  /** Mission runs: the orchestration grade (0-10) and the run score that combines it with mean Dw. */
  orchestration: number | null;
  runScore: number | null;
  bundleSha256: string;
}

/**
 * Re-checks a bundle from its contents alone: hashes, the clock, the release order, and that every
 * score recomputes from the judges' verdicts. It cannot prove the run happened on the stated
 * machine; that is what re-judging and held-out desks are for.
 */
export async function verifyBundle(dir: string): Promise<VerifyReport> {
  const problems: string[] = [];
  const notes: string[] = [];
  const actual = await computeManifest(dir);
  if (!existsSync(join(dir, "manifest.json"))) problems.push("manifest.json is missing");
  else {
    const stated = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Manifest;
    for (const [rel, hash] of Object.entries(stated.files)) {
      if (!(rel in actual.files)) problems.push(`missing file: ${rel}`);
      else if (actual.files[rel] !== hash) problems.push(`changed file: ${rel}`);
    }
    for (const rel of Object.keys(actual.files)) if (!(rel in stated.files)) problems.push(`unlisted file: ${rel}`);
    if (stated.bundleSha256 !== actual.bundleSha256 && !problems.length) problems.push("bundle hash does not match");
  }

  const run = await readRun(dir);
  if (run.benchmark !== BENCHMARK || run.benchmarkVersion !== BENCHMARK_VERSION) problems.push(`bundle is ${run.benchmark} ${run.benchmarkVersion}, this harness checks ${BENCHMARK} ${BENCHMARK_VERSION}`);
  const desks = new Map(loadDesks().map((d) => [d.id, d]));
  const selected = new Set(run.desks.map((d) => d.deskId));
  const open = run.division === "open";
  if (open && run.timeScale !== 1) problems.push("open runs cannot use a time scale");
  const recs = new Map(run.desks.map((d) => [d.deskId, d]));

  for (const rec of run.desks) {
    const desk = desks.get(rec.deskId);
    if (!desk) {
      problems.push(`unknown desk ${rec.deskId}`);
      continue;
    }
    if (open) {
      if (rec.status === "late" || rec.status === "timeout") problems.push(`${rec.deskId}: ${rec.status} is not a status in the Open division`);
      if (rec.credit !== (isDelivered(rec.status) ? 1 : 0)) problems.push(`${rec.deskId}: Open desks score full credit, got ${rec.credit}`);
      if (!isDelivered(rec.status) && rec.files.length) problems.push(`${rec.deskId}: ${rec.status} desk has files`);
      for (const up of upstreamInSet(desk, selected)) {
        const u = recs.get(up);
        if (u && Date.parse(rec.releasedAt) < Date.parse(u.finishedAt)) problems.push(`${rec.deskId}: released before upstream ${up} finished`);
      }
      for (const f of rec.files) {
        const path = join(dir, "files", rec.deskId, ...f.filename.split("/"));
        if (!existsSync(path)) problems.push(`${rec.deskId}: missing ${f.filename}`);
        else if (createHash("sha256").update(await readFile(path)).digest("hex") !== f.sha256) problems.push(`${rec.deskId}: ${f.filename} does not match run.json`);
      }
      continue;
    }
    const budgetMs = desk.timeBudgetMin * 60_000 * run.timeScale;
    const [released, deadline, grace, finished] = [rec.releasedAt, rec.deadline, rec.graceEndsAt, rec.finishedAt].map((t) => Date.parse(t)) as [number, number, number, number];
    if (Math.abs(deadline - released - budgetMs) > 1000) problems.push(`${rec.deskId}: deadline does not match its time budget`);
    if (Math.abs(grace - deadline - budgetMs * GRACE_FRACTION) > 1000) problems.push(`${rec.deskId}: grace window does not match its time budget`);
    if (rec.status === "submitted" && finished > deadline) problems.push(`${rec.deskId}: submitted after its deadline`);
    if (rec.status === "late" && (finished <= deadline || finished > grace)) problems.push(`${rec.deskId}: late but finished outside the grace window`);
    const expectedCredit = isDelivered(rec.status) ? lateCredit(finished, deadline, grace) : 0;
    if (rec.credit !== expectedCredit) problems.push(`${rec.deskId}: credit ${rec.credit} should be ${expectedCredit}`);
    if (!isDelivered(rec.status) && rec.files.length) problems.push(`${rec.deskId}: ${rec.status} desk has files`);
    for (const up of upstreamInSet(desk, selected)) {
      const u = recs.get(up);
      if (u && Date.parse(rec.releasedAt) < Date.parse(u.finishedAt)) problems.push(`${rec.deskId}: released before upstream ${up} finished`);
    }
    for (const f of rec.files) {
      const path = join(dir, "files", rec.deskId, ...f.filename.split("/"));
      if (!existsSync(path)) problems.push(`${rec.deskId}: missing ${f.filename}`);
      else if (createHash("sha256").update(await readFile(path)).digest("hex") !== f.sha256) problems.push(`${rec.deskId}: ${f.filename} does not match run.json`);
    }
  }

  let official = open || run.timeScale === 1;
  if (open) notes.push("Open division: no deadlines were enforced; ranked on the Open board only");
  else if (run.timeScale !== 1) notes.push(`time budgets scaled by ${run.timeScale}: not an official run`);
  const judging = await readJudging(dir);
  let summary: Summary | null = null;
  if (!judging) {
    official = false;
    notes.push("not judged yet");
  } else {
    const self = judging.judgeConfigVersion === SELF_GRADED;
    const pinned = self ? null : loadJudgeConfig(judging.judgeConfigVersion === "custom" ? CURRENT_JUDGE_VERSION : judging.judgeConfigVersion);
    if (self) {
      official = false;
      notes.push(`self-graded with ${judging.judges.map((j) => j.model).join(", ") || "an unnamed AI"}: ranked with the grader shown, until a maintainer re-grade verifies it`);
      if (judging.judges.length !== 1 || judging.judges[0]!.provider !== "self" || !judging.judges[0]!.model.trim()) problems.push("a self-graded run must name exactly one grader");
    } else if (pinned) {
      if (judging.judgeConfigVersion !== CURRENT_JUDGE_VERSION) {
        official = false;
        notes.push(`judged with judge config v${judging.judgeConfigVersion}; official runs use v${CURRENT_JUDGE_VERSION}`);
      }
      const pinnedModels = pinned.judges.map((j) => `${j.provider}:${j.model}`).join(",");
      if (judging.judgeConfigVersion === "custom" || judging.judges.map((j) => `${j.provider}:${j.model}`).join(",") !== pinnedModels) {
        official = false;
        notes.push("judged with custom judge models: not an official run");
      }
    }
    if (judging.promptSha256 !== promptSha256()) {
      official = false;
      notes.push("judged with a different prompt version");
    }
    for (const j of judging.desks) {
      const rec = recs.get(j.deskId);
      if (!rec) {
        problems.push(`judging has unknown desk ${j.deskId}`);
        continue;
      }
      if (!isDelivered(rec.status)) {
        if (j.dw !== 0) problems.push(`${j.deskId}: ${rec.status} desk must score 0, has ${j.dw}`);
        continue;
      }
      if (!j.verdicts.length) {
        if (j.dw != null) problems.push(`${j.deskId}: has a score but no judge verdicts`);
        continue;
      }
      for (const v of j.verdicts) {
        if (self) {
          if (v.judge !== "self") problems.push(`${j.deskId}: self-graded run has a ${v.judge} verdict`);
          continue;
        }
        const spec = pinned!.judges.find((p) => p.provider === v.judge);
        if (official && spec && spec.model !== v.model) problems.push(`${j.deskId}: ${v.judge} verdict came from ${v.model}, expected ${spec.model}`);
      }
      const raw = dw(combine(j.verdicts));
      const expected = applyCredit(raw, rec.credit);
      if (j.rawDw !== raw || j.dw !== expected) problems.push(`${j.deskId}: Dw ${j.dw} does not recompute (expected ${expected})`);
    }
    summary = summarize(run, judging.desks);
    if (summary.unscored) {
      official = false;
      notes.push(`${summary.unscored} desks unscored: re-run judge`);
    }
    const needed = pinned ? pinned.judges.length : 1;
    const partial = judging.desks.filter((j) => j.verdicts.length && j.verdicts.length < needed).length;
    if (partial) {
      official = false;
      notes.push(`${partial} desks scored by fewer than the ${needed} pinned judges: not an official run`);
    }
  }

  let orchestration: number | null = null;
  let finalScore: number | null = null;
  if (run.mission) {
    const tracePath = join(dir, TRACE_FILE);
    if (!existsSync(tracePath)) problems.push(`mission run has no ${TRACE_FILE}`);
    else {
      const { events, problems: parseProblems } = parseTrace(await readFile(tracePath, "utf8"));
      problems.push(...parseProblems);
      const delivered = new Set(run.desks.filter((d) => isDelivered(d.status)).map((d) => d.deskId));
      const report = checkTrace(events, run.desks.map((d) => desks.get(d.deskId)!).filter(Boolean), delivered, run.startedAt);
      problems.push(...report.problems.map((p) => `trace: ${p}`));
      for (const rec of run.desks) {
        const t = report.desks[rec.deskId];
        // Self-run missions take their timings from the trace; harness missions keep the harness clock.
        if (run.adapter.kind === "manual" && delivered.has(rec.deskId) && t && (t.startedAt !== rec.releasedAt || t.finishedAt !== rec.finishedAt)) problems.push(`${rec.deskId}: timings in run.json do not match the trace`);
      }
      const orchPath = join(dir, ORCHESTRATION_FILE);
      if (!existsSync(orchPath)) {
        if (judging) {
          official = false;
          notes.push(`orchestration not graded yet: re-run judge`);
          if (judging.judgeConfigVersion === SELF_GRADED) problems.push(`mission run has no ${ORCHESTRATION_FILE}`);
        }
      } else {
        const o = JSON.parse(await readFile(orchPath, "utf8")) as OrchestrationRecord;
        if (o.score !== orchScore(o.scores)) problems.push(`orchestration score ${o.score} does not recompute (expected ${orchScore(o.scores)})`);
        orchestration = o.score;
        if (judging?.judgeConfigVersion !== SELF_GRADED) {
          const pinnedJudge = loadJudgeConfig().judges[0]!;
          if (o.grader !== `${pinnedJudge.provider}:${pinnedJudge.model}`) {
            official = false;
            notes.push(`orchestration graded by ${o.grader}, not the pinned judge`);
          }
        }
        if (summary) finalScore = runScore(summary.meanDw, o.score);
      }
    }
  }

  return {
    ok: problems.length === 0,
    official: official && problems.length === 0,
    division: open ? "open" : "timed",
    category: run.selection.mode === "full" ? "full" : "lite",
    problems,
    notes,
    summary,
    orchestration,
    runScore: finalScore,
    bundleSha256: actual.bundleSha256,
  };
}
