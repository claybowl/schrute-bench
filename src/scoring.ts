import { DEPT_CODES, DIMENSIONS, type DeskJudging, type JudgeVerdict, type RunRecord, type Scores } from "./types.js";

/** The grace window after a deadline, as a fraction of the desk's time budget. */
export const GRACE_FRACTION = 0.25;
/** Credit for work returned at the very end of the grace window. */
export const LATE_MIN_CREDIT = 0.5;

/** Late-credit multiplier: 1 at or before the deadline, falling linearly to 0.5 at the end of grace, 0 after. */
export function lateCredit(finishedMs: number, deadlineMs: number, graceEndsMs: number): number {
  if (finishedMs <= deadlineMs) return 1;
  if (finishedMs > graceEndsMs) return 0;
  const fraction = (finishedMs - deadlineMs) / (graceEndsMs - deadlineMs);
  return Math.round((1 - (1 - LATE_MIN_CREDIT) * fraction) * 10_000) / 10_000;
}

/** Desks with work on record that the judges score. */
export const isDelivered = (status: string) => status === "submitted" || status === "late";

export const WEIGHTS: Scores = { completion: 0.3, quality: 0.3, accuracy: 0.15, handoff: 0.25 };

/** Dw: weighted 0-100 rubric scores folded to 0-10, two decimals. */
export function dw(scores: Scores): number {
  const raw = DIMENSIONS.reduce((sum, d) => sum + scores[d] * WEIGHTS[d], 0);
  return Math.round(raw * 10) / 100;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round(((s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
}

export function combine(verdicts: JudgeVerdict[]): Scores {
  const out = {} as Scores;
  for (const d of DIMENSIONS) out[d] = median(verdicts.map((v) => v.scores[d]));
  return out;
}

export function disagree(verdicts: JudgeVerdict[], threshold: number): boolean {
  return DIMENSIONS.some((d) => {
    const v = verdicts.map((x) => x.scores[d]);
    return Math.max(...v) - Math.min(...v) > threshold;
  });
}

export const applyCredit = (rawDw: number, credit: number) => Math.round(rawDw * credit * 100) / 100;

/** Judging result for one desk from whichever judges answered. */
export function scoreDesk(deskId: string, verdicts: JudgeVerdict[], errors: string[], judgeCount: number, threshold: number, credit = 1): DeskJudging {
  if (!verdicts.length) return { deskId, verdicts, errors, scores: null, rawDw: null, credit, dw: null, flagged: true };
  const scores = combine(verdicts);
  const raw = dw(scores);
  return { deskId, verdicts, errors, scores, rawDw: raw, credit, dw: applyCredit(raw, credit), flagged: verdicts.length < judgeCount || disagree(verdicts, threshold) };
}

/** Desks that delivered nothing score zero without being sent to the judges. */
export function zeroDesk(deskId: string, reason: string): DeskJudging {
  return { deskId, verdicts: [], errors: [reason], scores: { completion: 0, quality: 0, accuracy: 0, handoff: 0 }, rawDw: 0, credit: 0, dw: 0, flagged: false };
}

export interface Summary {
  desks: number;
  scored: number;
  unscored: number;
  flagged: number;
  totalDw: number;
  /** Mean Dw over every selected desk; unscored desks count as zero. */
  meanDw: number;
  byStatus: Record<string, number>;
  byDept: Record<string, number>;
  byLevel: Record<string, number>;
  wallTimeMin: number;
  reportedCostUsd: number | null;
}

export function summarize(run: RunRecord, judged: DeskJudging[]): Summary {
  const byDesk = new Map(judged.map((j) => [j.deskId, j]));
  const value = (id: string) => byDesk.get(id)?.dw ?? 0;
  const mean = (ids: string[]) => Math.round((ids.reduce((s, id) => s + value(id), 0) / ids.length) * 100) / 100;
  const ids = run.desks.map((d) => d.deskId);
  const group = (key: (id: string) => string, order: string[]) => {
    const out: Record<string, number> = {};
    for (const k of order) {
      const members = ids.filter((id) => key(id) === k);
      if (members.length) out[k] = mean(members);
    }
    return out;
  };
  const byStatus: Record<string, number> = {};
  for (const d of run.desks) byStatus[d.status] = (byStatus[d.status] ?? 0) + 1;
  const costs = run.desks.map((d) => d.meta?.costUsd).filter((c): c is number => typeof c === "number");
  return {
    desks: ids.length,
    scored: ids.filter((id) => byDesk.get(id)?.dw != null).length,
    unscored: ids.filter((id) => byDesk.get(id)?.dw == null).length,
    flagged: judged.filter((j) => j.flagged).length,
    totalDw: Math.round(ids.reduce((s, id) => s + value(id), 0) * 100) / 100,
    meanDw: mean(ids),
    byStatus,
    byDept: group((id) => id.split("-")[0]!, [...DEPT_CODES]),
    byLevel: group((id) => String(Number(id.split("-")[1]!.slice(1))), Array.from({ length: 10 }, (_, i) => String(i + 1))),
    wallTimeMin: Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 600) / 100,
    reportedCostUsd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100 : null,
  };
}
