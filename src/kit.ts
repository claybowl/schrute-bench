/**
 * The Prompt Kit: take Schrute-100 with any AI tool, no adapter or server needed.
 *
 *   schrute start   makes a run folder and writes a ready-to-paste PROMPT.md for every desk that can start
 *   schrute next    notices finished desks (files saved in <desk>/work/) and releases the desks they unlock
 *   schrute grade   writes a GRADE-PROMPT.md per finished desk to paste into any AI (or calls an API for you)
 *   schrute pack    turns the folder into a standard result bundle, ready for a leaderboard pull request
 *
 * Kit runs are always in the Open division (no clock) and self-graded: the bundle records which AI
 * graded it, and the leaderboard shows that next to the score.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { writeJudging, writeRunBundle } from "./bundle.js";
import { loadDesks, upstreamInSet, type Selection } from "./desks.js";
import { buildJudgePrompt, parseScores, promptSha256, SELF_GRADED, type JudgeSpec } from "./judges.js";
import { GRACE_FRACTION, scoreDesk, summarize, zeroDesk } from "./scoring.js";
import { slugify } from "./submit.js";
import type { Desk, DeskJudging, DeskRecord, JudgingRecord, RunRecord, SubmittedFile } from "./types.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "./version.js";

export const KIT_FORMAT = "schrute-kit/1";
export { SELF_GRADED };

export interface KitState {
  format: typeof KIT_FORMAT;
  runId: string;
  system: string;
  selection: RunRecord["selection"];
  startedAt: string;
  /** Free text naming the AI that graded the work, e.g. "ChatGPT (GPT-5)". */
  grader: string | null;
  desks: Record<string, { releasedAt: string | null; finishedAt: string | null; skipped?: boolean }>;
}

const KIT_RULES = [
  "You are being evaluated by the Schrute-100 benchmark. Do the work in the brief as the named employee.",
  "Return every deliverable as a file with the exact filename listed. Files must be readable text: for spreadsheet, slide or document deliverables (.xlsx, .pptx, .docx, .pdf) return a text equivalent (Markdown or CSV) under the same filename.",
  "The work of the desks that feed yours is under \"Upstream work\". Use it: handoffs are scored. A desk that delivered nothing left a gap; work around it and say so.",
  "Take the time you need. No human may edit the work.",
].join("\n");

const MAX_FILES = 20;
const MAX_BYTES = 512 * 1024;

const kitPath = (dir: string) => join(dir, "kit.json");
const workDir = (dir: string, id: string) => join(dir, id, "work");

export async function readKit(dir: string): Promise<KitState> {
  if (!existsSync(kitPath(dir))) throw new Error(`${dir} is not a Schrute run folder (no kit.json). Start one with \`schrute start\``);
  const kit = JSON.parse(await readFile(kitPath(dir), "utf8")) as KitState;
  if (kit.format !== KIT_FORMAT) throw new Error(`unsupported kit format ${kit.format}`);
  return kit;
}

const saveKit = (dir: string, kit: KitState) => writeFile(kitPath(dir), `${JSON.stringify(kit, null, 2)}\n`);

async function walk(root: string, dir = root): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(root, p)));
    else if (e.isFile()) out.push(relative(root, p).split(sep).join("/"));
  }
  return out.sort();
}

/** The files saved for a desk, checked against the same limits the harness enforces. */
export async function readWork(dir: string, deskId: string): Promise<SubmittedFile[]> {
  const root = workDir(dir, deskId);
  const names = await walk(root);
  if (names.length > MAX_FILES) throw new Error(`${deskId}: ${names.length} files in work/, the limit is ${MAX_FILES}`);
  return Promise.all(
    names.map(async (filename) => {
      const content = await readFile(join(root, ...filename.split("/")));
      if (content.length > MAX_BYTES) throw new Error(`${deskId}: ${filename} is over 512 KB`);
      return { filename, content };
    }),
  );
}

/** The prompt for one desk: role, rules, brief, deliverables and every upstream desk's work. */
export async function deskPrompt(dir: string, desk: Desk, kit: KitState, byId: Map<string, Desk>): Promise<string> {
  const selected = new Set(kit.selection.deskIds);
  const upstream = await Promise.all(
    upstreamInSet(desk, selected).map(async (id) => {
      const up = byId.get(id)!;
      if (kit.desks[id]?.skipped) return `### ${id} (${up.name}, ${up.title})\n\nThis desk delivered nothing. Work around the gap and say so.`;
      const files = await readWork(dir, id);
      return [`### ${id} (${up.name}, ${up.title})`, ...files.map((f) => `\n--- file "${f.filename}" ---\n${f.content.toString("utf8")}`)].join("\n");
    }),
  );
  return [
    `# Schrute-100 desk ${desk.id}`,
    "",
    "Paste everything below into your AI tool or agent system. Save each file it produces, with the exact filename, into this desk's `work/` folder.",
    "",
    "---",
    "",
    "## Rules",
    KIT_RULES,
    "",
    `## You are ${desk.name}, ${desk.title} (${desk.dept}, level ${desk.level})`,
    "",
    desk.brief,
    "",
    "## Deliverables (one file each, exact filenames)",
    ...desk.deliverables.map((d) => `- \`${d.filename}\`: ${d.description}`),
    "",
    "## Upstream work",
    upstream.length ? upstream.join("\n\n") : "None. This desk starts from the brief alone.",
    "",
    "Reply with each deliverable as a separate file (or a clearly labelled section per filename).",
  ].join("\n");
}

const HOW_TO = (kit: KitState) => `# Your Schrute-100 run: ${kit.system}

${kit.selection.deskIds.length} desks. Each desk is a folder.

1. **Do the work.** Open \`<desk>/PROMPT.md\`, paste it into whatever you use (ChatGPT, Claude, Gemini, an agent, your own
   orchestrator), and save each file it produces into \`<desk>/work/\` with the exact filename.
2. **Unlock the next desks.** Run \`schrute next .\` whenever you finish some desks. It writes PROMPT.md for every desk whose
   upstream work is done, with that work already pasted in. Can't do a desk? \`schrute next . --skip <desk>\`.
3. **Grade.** When every desk is done, run \`schrute grade . --grader "<the AI you grade with>"\`. Paste each
   \`<desk>/GRADE-PROMPT.md\` into that AI and save its reply as \`<desk>/grade.json\`. (Have an API key? Add
   \`--api claude|openai|gemini\`, or \`--claude-code\`, and it grades for you.)
4. **Pack and submit.** \`schrute pack .\` builds the submission folder and tells you how to open the pull request.

No human may edit the work itself. Use a fresh chat for each desk, and grade with a fresh chat too.
`;

function newRunId(): string {
  return `${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;
}

/** Creates a run folder and releases every desk with no upstream work in the selection. */
export async function startKit(dir: string, system: string, desks: Desk[], sel: Selection): Promise<{ kit: KitState; released: string[] }> {
  if (existsSync(kitPath(dir))) throw new Error(`${dir} already has a run in it`);
  await mkdir(dir, { recursive: true });
  const ids = desks.map((d) => d.id);
  const kit: KitState = {
    format: KIT_FORMAT,
    runId: newRunId(),
    system,
    selection: {
      mode: sel.mode,
      value: sel.mode === "dept" ? sel.dept.toUpperCase() : sel.mode === "level" ? String(sel.level) : sel.mode === "desks" ? sel.ids.join(",") : null,
      deskIds: ids,
    },
    startedAt: new Date().toISOString(),
    grader: null,
    desks: Object.fromEntries(ids.map((id) => [id, { releasedAt: null, finishedAt: null }])),
  };
  for (const id of ids) await mkdir(workDir(dir, id), { recursive: true });
  await writeFile(join(dir, "HOW-TO.md"), HOW_TO(kit));
  await saveKit(dir, kit);
  const { released } = await advanceKit(dir);
  return { kit, released };
}

export interface KitStatus {
  released: string[];
  finished: string[];
  inProgress: string[];
  waiting: string[];
  done: string[];
}

/** Marks desks with saved work as finished, then releases every desk whose upstream desks are all finished. */
export async function advanceKit(dir: string, skip: string[] = []): Promise<KitStatus> {
  const kit = await readKit(dir);
  const byId = new Map(loadDesks().map((d) => [d.id, d]));
  const selected = new Set(kit.selection.deskIds);
  const now = new Date().toISOString();
  const finished: string[] = [];
  for (const id of skip) {
    const s = kit.desks[id];
    if (!s) throw new Error(`${id} is not in this run`);
    if (!s.releasedAt) throw new Error(`${id} has not been released yet, so it cannot be skipped`);
    if (!s.finishedAt) {
      if ((await readWork(dir, id)).length) throw new Error(`${id} has work saved; delete it from work/ before skipping`);
      Object.assign(s, { finishedAt: now, skipped: true });
      finished.push(id);
    }
  }
  for (const id of kit.selection.deskIds) {
    const s = kit.desks[id]!;
    if (s.releasedAt && !s.finishedAt && (await readWork(dir, id)).length) {
      s.finishedAt = now;
      finished.push(id);
    }
  }
  const released: string[] = [];
  for (const id of kit.selection.deskIds) {
    const s = kit.desks[id]!;
    if (s.releasedAt) continue;
    const desk = byId.get(id)!;
    if (upstreamInSet(desk, selected).every((u) => kit.desks[u]?.finishedAt)) {
      s.releasedAt = now;
      await writeFile(join(dir, id, "PROMPT.md"), await deskPrompt(dir, desk, kit, byId));
      released.push(id);
    }
  }
  await saveKit(dir, kit);
  const state = (pred: (s: KitState["desks"][string]) => boolean) => kit.selection.deskIds.filter((id) => pred(kit.desks[id]!));
  return {
    released,
    finished,
    inProgress: state((s) => Boolean(s.releasedAt && !s.finishedAt)),
    waiting: state((s) => !s.releasedAt),
    done: state((s) => Boolean(s.finishedAt)),
  };
}

/** The grading prompt for a chat app, which has no system prompt: the judge's role goes first. */
export function gradePrompt(desk: Desk, files: SubmittedFile[], role: string, maxWorkChars: number): string {
  return [`${role} You are scoring work for a benchmark; be calibrated and specific.`, "", buildJudgePrompt(desk, files, maxWorkChars)].join("\n");
}

export interface GradeOptions {
  grader?: string;
  /** Grade automatically with this judge (an API key or Claude Code); otherwise just write prompts. */
  auto?: { spec: JudgeSpec; call: (prompt: string) => Promise<{ scores: Record<string, number>; notes: string }> };
  role: string;
  maxWorkChars: number;
  log?: (l: string) => void;
}

/** Writes GRADE-PROMPT.md for every finished desk with no grade yet, and grades them when an API is given. */
export async function gradeKit(dir: string, opts: GradeOptions): Promise<{ prompts: string[]; graded: string[]; missing: string[]; unfinished: string[] }> {
  const kit = await readKit(dir);
  const byId = new Map(loadDesks().map((d) => [d.id, d]));
  if (opts.grader) kit.grader = opts.grader;
  else if (opts.auto) kit.grader = `${opts.auto.spec.provider}:${opts.auto.spec.model}`;
  await saveKit(dir, kit);
  const prompts: string[] = [];
  const graded: string[] = [];
  const missing: string[] = [];
  const unfinished = kit.selection.deskIds.filter((id) => !kit.desks[id]!.finishedAt);
  for (const id of kit.selection.deskIds) {
    const s = kit.desks[id]!;
    if (!s.finishedAt || s.skipped) continue;
    const gradeFile = join(dir, id, "grade.json");
    if (existsSync(gradeFile)) continue;
    const prompt = gradePrompt(byId.get(id)!, await readWork(dir, id), opts.role, opts.maxWorkChars);
    await writeFile(join(dir, id, "GRADE-PROMPT.md"), prompt);
    prompts.push(id);
    if (opts.auto) {
      try {
        const v = await opts.auto.call(prompt);
        await writeFile(gradeFile, `${JSON.stringify({ ...v.scores, notes: v.notes }, null, 2)}\n`);
        graded.push(id);
        opts.log?.(`graded    ${id}`);
      } catch (e) {
        missing.push(id);
        opts.log?.(`failed    ${id}: ${(e as Error).message}`);
      }
    } else missing.push(id);
  }
  return { prompts, graded, missing, unfinished };
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Turns a finished, graded run folder into a standard result bundle at <outRoot>/<system-slug>/<run-id>. */
export async function packKit(dir: string, outRoot: string, grader?: string): Promise<{ dir: string; run: RunRecord; judging: JudgingRecord }> {
  const kit = await readKit(dir);
  if (grader) kit.grader = grader;
  if (!kit.grader) throw new Error('say which AI graded the work: schrute pack <dir> --grader "ChatGPT (GPT-5)"');
  const known = new Map(loadDesks().map((d) => [d.id, d]));
  const unfinished = kit.selection.deskIds.filter((id) => !kit.desks[id]!.finishedAt);
  if (unfinished.length) throw new Error(`${unfinished.length} desks are not finished yet (${unfinished.slice(0, 5).join(", ")}${unfinished.length > 5 ? ", ..." : ""}). Save their work and run \`schrute next\`, or skip them with --skip`);

  const files = new Map<string, SubmittedFile[]>();
  const records: DeskRecord[] = [];
  const judged: DeskJudging[] = [];
  for (const id of kit.selection.deskIds) {
    const s = kit.desks[id]!;
    const desk = known.get(id)!;
    const work = s.skipped ? [] : await readWork(dir, id);
    files.set(id, work);
    const released = Date.parse(s.releasedAt!);
    const finished = Date.parse(s.finishedAt!);
    const budgetMs = desk.timeBudgetMin * 60_000;
    const delivered = work.length > 0;
    records.push({
      deskId: id,
      status: delivered ? "submitted" : "empty",
      releasedAt: s.releasedAt!,
      deadline: new Date(released + budgetMs).toISOString(),
      graceEndsAt: new Date(released + budgetMs * (1 + GRACE_FRACTION)).toISOString(),
      finishedAt: s.finishedAt!,
      credit: delivered ? 1 : 0,
      elapsedMs: finished - released,
      files: work.map((f) => ({ filename: f.filename, bytes: f.content.length, sha256: sha(f.content) })),
      meta: null,
      error: delivered ? null : "skipped",
    });
    if (!delivered) {
      judged.push(zeroDesk(id, "scored zero: nothing delivered"));
      continue;
    }
    const gradeFile = join(dir, id, "grade.json");
    if (!existsSync(gradeFile)) throw new Error(`${id} has no grade.json yet. Run \`schrute grade ${dir}\` and save the AI's reply there`);
    let parsed: ReturnType<typeof parseScores>;
    try {
      parsed = parseScores(await readFile(gradeFile, "utf8"));
    } catch (e) {
      throw new Error(`${id}/grade.json: ${(e as Error).message}. It needs completion, quality, accuracy and handoff scores from 0 to 100`);
    }
    judged.push(scoreDesk(id, [{ judge: "self", model: kit.grader, scores: parsed.scores, notes: parsed.notes, usage: null }], [], 1, 100));
  }

  const full = records.length === known.size;
  const run: RunRecord = {
    benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION,
    runId: kit.runId, system: kit.system, adapter: { kind: "manual", target: "prompt-kit" },
    selection: full ? { ...kit.selection, mode: "full", value: null } : kit.selection,
    timeScale: 1, division: "open", startedAt: kit.startedAt,
    endedAt: records.reduce((m, r) => (r.finishedAt > m ? r.finishedAt : m), kit.startedAt), desks: records,
  };
  const judging: JudgingRecord = {
    judgeConfigVersion: SELF_GRADED, promptSha256: promptSha256(), judges: [{ provider: "self", model: kit.grader }],
    judgedAt: new Date().toISOString(), desks: judged,
  };
  const out = join(outRoot, slugify(kit.system), kit.runId);
  if (existsSync(out)) throw new Error(`${out} already exists; delete it to pack again`);
  await mkdir(out, { recursive: true });
  await writeRunBundle(out, run, files);
  await writeJudging(out, judging, { runId: run.runId, system: run.system, ...summarize(run, judged) });
  await saveKit(dir, kit);
  return { dir: out, run, judging };
}

export async function isKitDir(dir: string): Promise<boolean> {
  return existsSync(kitPath(dir)) && (await stat(dir)).isDirectory();
}
