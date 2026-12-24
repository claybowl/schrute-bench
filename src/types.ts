export const DEPT_CODES = ["EXEC", "ENG", "PROD", "DES", "SALES", "MKT", "CS", "FIN", "HR", "LEGOPS"] as const;
export type DeptCode = (typeof DEPT_CODES)[number];
export const DIMENSIONS = ["completion", "quality", "accuracy", "handoff"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export interface Desk {
  id: string;
  dept: DeptCode;
  level: number;
  title: string;
  name: string;
  brief: string;
  deliverables: { filename: string; description: string }[];
  citations: { source: string; code?: string; url: string; quote: string }[];
  upstreamDeskIds: string[];
  downstreamDeskIds: string[];
  rubric: Record<Dimension, string[]>;
  timeBudgetMin: number;
  canary?: string;
}

export interface SubmittedFile {
  /** Relative POSIX path, e.g. "sprint-summary.md". */
  filename: string;
  content: Buffer;
}

/** Optional self-reported telemetry an adapter may return with a desk. */
export interface DeskMeta {
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  agents?: string[];
  notes?: string;
}

/** What the harness sends to the system under test for one desk. */
export interface DeskPacket {
  benchmark: string;
  benchmarkVersion: string;
  runId: string;
  desk: Pick<Desk, "id" | "dept" | "level" | "title" | "name" | "brief" | "deliverables" | "timeBudgetMin">;
  upstream: {
    deskId: string;
    name: string;
    title: string;
    status: DeskStatus;
    files: { filename: string; content: string; encoding: "utf8" | "base64" }[];
  }[];
  releasedAt: string;
  /** Full credit until here. */
  deadline: string;
  /** Late work is accepted until here at reduced credit; after it the harness stops waiting. */
  graceEndsAt: string;
  rules: string;
}

/**
 * submitted: files returned before the deadline. Full credit.
 * late:      files returned in the grace window. Credit falls linearly from 100% to 50%.
 * timeout:   the grace window ended first. Scores zero.
 * empty:     returned in time with no files. Scores zero.
 * error:     the adapter failed. Scores zero.
 */
export type DeskStatus = "submitted" | "late" | "timeout" | "empty" | "error";

export interface DeskRecord {
  deskId: string;
  status: DeskStatus;
  releasedAt: string;
  deadline: string;
  graceEndsAt: string;
  finishedAt: string;
  /** Multiplier on the desk's Dw: 1 on time, 1 to 0.5 when late, 0 otherwise. */
  credit: number;
  elapsedMs: number;
  files: { filename: string; bytes: number; sha256: string }[];
  meta: DeskMeta | null;
  error: string | null;
}

export interface RunRecord {
  benchmark: string;
  benchmarkVersion: string;
  harnessVersion: string;
  runId: string;
  system: string;
  adapter: { kind: "command" | "http" | "doer-plugin" | "manual"; target: string };
  selection: { mode: "full" | "dept" | "level" | "desks"; value: string | null; deskIds: string[] };
  timeScale: number;
  /** "timed" (default, absent in older bundles): deadlines enforced. "open": no deadlines, nothing is penalised, elapsed time is only recorded. */
  division?: "timed" | "open";
  startedAt: string;
  endedAt: string;
  desks: DeskRecord[];
}

export type JudgeProvider = "claude" | "openai" | "gemini";
/** "self": graded by the submitter with an AI of their choice through the Prompt Kit; model is free text naming it. */
export type GraderKind = JudgeProvider | "self";
export type Scores = Record<Dimension, number>;

export interface JudgeVerdict {
  judge: GraderKind;
  model: string;
  scores: Scores;
  notes: string;
  usage: unknown;
}

export interface DeskJudging {
  deskId: string;
  verdicts: JudgeVerdict[];
  /** Second opinions from optional extra judges. Not part of the score. */
  extraVerdicts?: JudgeVerdict[];
  errors: string[];
  scores: Scores | null;
  /** Dw from the judges' scores, before the late-credit multiplier. */
  rawDw: number | null;
  credit: number;
  /** rawDw x credit: the desk's score. */
  dw: number | null;
  flagged: boolean;
}

export interface JudgingRecord {
  judgeConfigVersion: string;
  promptSha256: string;
  judges: { provider: GraderKind; model: string }[];
  judgedAt: string;
  desks: DeskJudging[];
}
