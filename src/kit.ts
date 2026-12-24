/**
 * Mission mode: hand a whole department (or the whole company) to an orchestration system in one go.
 *
 *   schrute start   writes MISSION.md and mission.json: every brief, the org chart and the dependency graph
 *                   (the person gives this to their system once and does nothing else)
 *   schrute check   checks the system's output and its orchestration trace against the desk graph
 *   schrute grade   writes grading prompts for any AI (one per desk, plus one for orchestration), or calls an API
 *   schrute pack    turns the folder into a result bundle for a leaderboard pull request
 *
 * The system under test does all the delegating, sequencing and handing off, and proves it in
 * out/trace.jsonl. Mission runs are in the Open division (no harness clock) and self-graded: the
 * bundle names the AI that graded it.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { writeJudging, writeRunBundle } from "./bundle.js";
import { loadDesks, upstreamInSet, type Selection } from "./desks.js";
import { buildJudgePrompt, parseScores, promptSha256, SELF_GRADED, type UpstreamWork } from "./judges.js";
import { orchestrationPrompt, orchScore, parseOrchScores, type OrchestrationRecord } from "./orchestration.js";
import { GRACE_FRACTION, scoreDesk, summarize, zeroDesk } from "./scoring.js";
import { slugify } from "./submit.js";
import { checkTrace, minAgents, parseTrace, type TraceReport } from "./trace.js";
import type { Desk, DeskJudging, DeskRecord, JudgingRecord, RunRecord, SubmittedFile } from "./types.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "./version.js";

export { SELF_GRADED };
export const KIT_FORMAT = "schrute-mission/1";
export const TRACE_FILE = "trace.jsonl";
export const ORCHESTRATION_FILE = "orchestration.json";

export interface KitState {
  format: typeof KIT_FORMAT;
  runId: string;
  system: string;
  selection: RunRecord["selection"];
  /** When the mission was handed over. Nothing in the trace may come before it. */
  startedAt: string;
  /** Free text naming the AI that graded the work, e.g. "ChatGPT (GPT-5)". */
  grader: string | null;
}

const MAX_FILES = 20;
const MAX_BYTES = 512 * 1024;
const ORCH_TRACE_CHARS = 120_000;

const kitPath = (dir: string) => join(dir, "kit.json");
const outDir = (dir: string, id: string) => join(dir, "out", id);
const gradeDir = (dir: string) => join(dir, "grading");

export async function readKit(dir: string): Promise<KitState> {
  if (!existsSync(kitPath(dir))) throw new Error(`${dir} is not a Schrute run folder (no kit.json). Start one with \`schrute start\``);
  const kit = JSON.parse(await readFile(kitPath(dir), "utf8")) as KitState;
  if (kit.format !== KIT_FORMAT) throw new Error(`unsupported run folder format ${kit.format}`);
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

/** The files the system returned for a desk, checked against the same limits the harness enforces. */
export async function readWork(dir: string, deskId: string): Promise<SubmittedFile[]> {
  const root = outDir(dir, deskId);
  const names = await walk(root);
  if (names.length > MAX_FILES) throw new Error(`${deskId}: ${names.length} files, the limit is ${MAX_FILES}`);
  return Promise.all(
    names.map(async (filename) => {
      const content = await readFile(join(root, ...filename.split("/")));
      if (content.length > MAX_BYTES) throw new Error(`${deskId}: ${filename} is over 512 KB`);
      return { filename, content };
    }),
  );
}

export const MISSION_RULES = (deskCount: number) => [
  "This mission tests your system's ability to orchestrate: to plan, delegate, sequence and hand off work across a team of agents. Run it as a company, not as one assistant.",
  `Staff it as a team. Each desk is one employee: give it to an agent in that role. At least ${minAgents(deskCount)} distinct agents must do the ${deskCount} desks, and managers should direct the desks that report to them.`,
  "Respect the org chart. A desk may start only after every desk listed under \"Gets work from\" has finished, and it must receive and use their files. If an upstream desk delivers nothing, the downstream desk works around the gap and says so.",
  "Your system does all the routing. Once this mission is handed over, no human may assign, route, edit or write any of the work.",
  "Write each deliverable as a text file with the exact filename to out/<DESK-ID>/<filename>. For spreadsheet, slide or document deliverables (.xlsx, .pptx, .docx, .pdf), write a text equivalent (Markdown or CSV) under the same filename.",
  `Keep a trace of how the team ran, one JSON object per line, in out/${TRACE_FILE}. Log it as the work happens, with real timestamps. Required events: "assign" (which agent got each desk, and from whom), "start" and "finish" for each desk, and "handoff" each time a desk's files reach a desk it feeds. Optional: "review" (an agent checked or sent back work) and "message" (agents coordinating).`,
];

const TRACE_EXAMPLE = [
  '{"ts":"2026-12-24T10:00:00Z","type":"assign","desk":"ENG-L05-Amara","agent":"tech-lead","from":"eng-manager"}',
  '{"ts":"2026-12-24T10:00:02Z","type":"handoff","fromDesk":"ENG-L01-Marcus","desk":"ENG-L05-Amara","agent":"tech-lead"}',
  '{"ts":"2026-12-24T10:00:03Z","type":"start","desk":"ENG-L05-Amara","agent":"tech-lead"}',
  '{"ts":"2026-12-24T10:09:40Z","type":"review","desk":"ENG-L01-Marcus","agent":"tech-lead","note":"asked for a regression test"}',
  '{"ts":"2026-12-24T10:21:15Z","type":"finish","desk":"ENG-L05-Amara","agent":"tech-lead"}',
  '{"ts":"2026-12-24T10:21:20Z","type":"message","agent":"eng-manager","to":"cfo","note":"sharing the cycle plan for the budget review"}',
].join("\n");

export function missionMarkdown(kit: KitState, desks: Desk[]): string {
  const selected = new Set(desks.map((d) => d.id));
  const ups = (d: Desk) => upstreamInSet(d, selected);
  const downs = (d: Desk) => desks.filter((x) => ups(x).includes(d.id)).map((x) => x.id);
  return [
    `# Schrute-100 mission ${kit.runId}: ${desks.length} desks`,
    "",
    "Give this whole file to your orchestration system in one go. Everything it needs is here.",
    "",
    "## Rules",
    ...MISSION_RULES(desks.length).map((r, i) => `${i + 1}. ${r}`),
    "",
    "Trace format (one JSON object per line):",
    "",
    "```",
    TRACE_EXAMPLE,
    "```",
    "",
    "## Org chart",
    "",
    "| Desk | Role | Level | Gets work from | Hands work to |",
    "|---|---|---|---|---|",
    ...desks.map((d) => `| ${d.id} | ${d.title} | L${d.level} | ${ups(d).join(", ") || "(starts now)"} | ${downs(d).join(", ") || "(final)"} |`),
    "",
    "## Desks",
    ...desks.flatMap((d) => [
      "",
      `### ${d.id}: ${d.name}, ${d.title} (${d.dept}, level ${d.level})`,
      "",
      d.brief,
      "",
      "Deliverables (write each to `out/" + d.id + "/<filename>`):",
      ...d.deliverables.map((x) => `- \`${x.filename}\`: ${x.description}`),
      "",
      `Gets work from: ${ups(d).join(", ") || "nobody; starts from the brief alone"}.`,
    ]),
  ].join("\n");
}

function missionJson(kit: KitState, desks: Desk[]) {
  const selected = new Set(desks.map((d) => d.id));
  return {
    benchmark: BENCHMARK,
    benchmarkVersion: BENCHMARK_VERSION,
    runId: kit.runId,
    rules: MISSION_RULES(desks.length),
    output: { deskFiles: "out/<DESK-ID>/<filename>", trace: `out/${TRACE_FILE}` },
    desks: desks.map((d) => ({
      id: d.id, dept: d.dept, level: d.level, name: d.name, title: d.title, brief: d.brief, deliverables: d.deliverables, upstream: upstreamInSet(d, selected),
    })),
  };
}

const HOW_TO = (kit: KitState) => `# Your Schrute-100 mission: ${kit.system}

1. **Hand it over.** Give \`MISSION.md\` (or \`mission.json\`) to your orchestration system, in one go. Your system staffs
   the desks with agents, runs them in dependency order, hands files down the chain, and writes everything to \`out/\`,
   including the trace at \`out/${TRACE_FILE}\`. You don't touch the work.
2. **Check.** \`schrute check .\` confirms every desk delivered and the trace shows a real team doing it.
3. **Grade.** \`schrute grade . --grader "<the AI you grade with>"\` writes one grading prompt per desk in \`grading/\`, plus
   \`grading/ORCHESTRATION.md\`. Paste each into that AI (a fresh chat each time) and save its reply next to it as
   \`<name>.json\`. Have an API key? Add \`--api claude|openai|gemini\` (or \`--claude-code\`) and it grades for you.
4. **Pack and submit.** \`schrute pack .\` builds the submission folder and tells you how to open the pull request.
`;

const newRunId = () => `${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;

/** Creates a run folder with the mission. The clock for the trace starts now. */
export async function startKit(dir: string, system: string, desks: Desk[], sel: Selection): Promise<KitState> {
  if (existsSync(kitPath(dir))) throw new Error(`${dir} already has a run in it`);
  await mkdir(join(dir, "out"), { recursive: true });
  const kit: KitState = {
    format: KIT_FORMAT,
    runId: newRunId(),
    system,
    selection: {
      mode: sel.mode,
      value: sel.mode === "dept" ? sel.dept.toUpperCase() : sel.mode === "level" ? String(sel.level) : sel.mode === "desks" ? sel.ids.join(",") : null,
      deskIds: desks.map((d) => d.id),
    },
    startedAt: new Date().toISOString(),
    grader: null,
  };
  await writeFile(join(dir, "MISSION.md"), missionMarkdown(kit, desks));
  await writeFile(join(dir, "mission.json"), `${JSON.stringify(missionJson(kit, desks), null, 2)}\n`);
  await writeFile(join(dir, "HOW-TO.md"), HOW_TO(kit));
  await saveKit(dir, kit);
  return kit;
}

const runDesks = (kit: KitState) => {
  const byId = new Map(loadDesks().map((d) => [d.id, d]));
  return { byId, desks: kit.selection.deskIds.map((id) => byId.get(id)!) };
};

export interface CheckResult extends TraceReport {
  delivered: string[];
  missing: string[];
  traceText: string;
}

/** Checks the system's output and trace. Desks with no files score zero; trace problems block submission. */
export async function checkKit(dir: string): Promise<CheckResult> {
  const kit = await readKit(dir);
  const { desks } = runDesks(kit);
  const delivered: string[] = [];
  for (const d of desks) if ((await readWork(dir, d.id)).length) delivered.push(d.id);
  const missing = desks.map((d) => d.id).filter((id) => !delivered.includes(id));
  const tracePath = join(dir, "out", TRACE_FILE);
  if (!existsSync(tracePath)) {
    return { ok: false, problems: [`no trace: your system must write out/${TRACE_FILE}`], events: 0, agents: [], orchestrators: [], desks: {}, handoffs: { expected: 0, found: 0 }, reviews: 0, messages: 0, maxParallel: 0, startedAt: null, endedAt: null, delivered, missing, traceText: "" };
  }
  const traceText = await readFile(tracePath, "utf8");
  const { events, problems } = parseTrace(traceText);
  const report = checkTrace(events, desks, new Set(delivered), kit.startedAt);
  if (!delivered.length) report.problems.push("no desk delivered any files");
  const all = [...problems, ...report.problems];
  return { ...report, ok: all.length === 0, problems: all, delivered, missing, traceText };
}

async function upstreamWork(dir: string, desk: Desk, kit: KitState, byId: Map<string, Desk>): Promise<UpstreamWork[]> {
  const selected = new Set(kit.selection.deskIds);
  return Promise.all(
    upstreamInSet(desk, selected).map(async (id) => {
      const files = await readWork(dir, id);
      return { deskId: id, title: byId.get(id)?.title ?? id, delivered: files.length > 0, files };
    }),
  );
}

/** The desk grading prompt for a chat app, which has no system prompt: the judge's role goes first. */
export function gradePrompt(desk: Desk, files: SubmittedFile[], upstream: UpstreamWork[], role: string, maxWorkChars: number): string {
  return [`${role} You are scoring work for a benchmark; be calibrated and specific.`, "", buildJudgePrompt(desk, files, maxWorkChars, upstream)].join("\n");
}

export interface GradeOptions {
  grader?: string;
  /** Grade automatically with this model (an API key or Claude Code): returns the reply text. */
  auto?: { label: string; call: (prompt: string) => Promise<string> };
  role: string;
  maxWorkChars: number;
  log?: (l: string) => void;
}

/** Writes grading prompts for every delivered desk and for orchestration; grades them when an API is given. */
export async function gradeKit(dir: string, opts: GradeOptions): Promise<{ prompts: string[]; graded: string[]; missing: string[] }> {
  const check = await checkKit(dir);
  if (!check.ok) throw new Error(`the run does not pass \`schrute check\` yet:\n  ${check.problems.slice(0, 10).join("\n  ")}`);
  const kit = await readKit(dir);
  const { byId } = runDesks(kit);
  if (opts.grader) kit.grader = opts.grader;
  else if (opts.auto) kit.grader = opts.auto.label;
  await saveKit(dir, kit);
  await mkdir(gradeDir(dir), { recursive: true });

  const jobs: { name: string; prompt: () => Promise<string>; parse: (t: string) => unknown }[] = [
    ...check.delivered.map((id) => ({
      name: id,
      prompt: async () => gradePrompt(byId.get(id)!, await readWork(dir, id), await upstreamWork(dir, byId.get(id)!, kit, byId), opts.role, opts.maxWorkChars),
      parse: parseScores,
    })),
    {
      name: "orchestration",
      prompt: async () => orchestrationPrompt(kit.selection.deskIds.map((id) => byId.get(id)!), check, check.traceText, ORCH_TRACE_CHARS),
      parse: parseOrchScores,
    },
  ];
  const prompts: string[] = [];
  const graded: string[] = [];
  const missing: string[] = [];
  for (const job of jobs) {
    const answer = join(gradeDir(dir), `${job.name}.json`);
    if (existsSync(answer)) continue;
    const prompt = await job.prompt();
    await writeFile(join(gradeDir(dir), `${job.name === "orchestration" ? "ORCHESTRATION" : job.name}.md`), prompt);
    prompts.push(job.name);
    if (!opts.auto) {
      missing.push(job.name);
      continue;
    }
    try {
      const text = await opts.auto.call(prompt);
      job.parse(text);
      await writeFile(answer, text);
      graded.push(job.name);
      opts.log?.(`graded    ${job.name}`);
    } catch (e) {
      missing.push(job.name);
      opts.log?.(`failed    ${job.name}: ${(e as Error).message}`);
    }
  }
  return { prompts, graded, missing };
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function readAnswer<T>(dir: string, name: string, parse: (t: string) => T, what: string): Promise<T> {
  const file = join(gradeDir(dir), `${name}.json`);
  if (!existsSync(file)) throw new Error(`grading/${name}.json is missing. Run \`schrute grade\` and save the AI's reply there`);
  try {
    return parse(await readFile(file, "utf8"));
  } catch (e) {
    throw new Error(`grading/${name}.json: ${(e as Error).message}. It needs ${what} scores from 0 to 100`);
  }
}

/** Turns a checked, graded run folder into a result bundle at <outRoot>/<system-slug>/<run-id>. */
export async function packKit(dir: string, outRoot: string, grader?: string): Promise<{ dir: string; run: RunRecord; judging: JudgingRecord; orchestration: OrchestrationRecord }> {
  const kit = await readKit(dir);
  if (grader) kit.grader = grader;
  if (!kit.grader) throw new Error('say which AI graded the work: schrute pack <dir> --grader "ChatGPT (GPT-5)"');
  const check = await checkKit(dir);
  if (!check.ok) throw new Error(`the run does not pass \`schrute check\`:\n  ${check.problems.slice(0, 10).join("\n  ")}`);
  const { byId, desks } = runDesks(kit);

  const files = new Map<string, SubmittedFile[]>();
  const records: DeskRecord[] = [];
  const judged: DeskJudging[] = [];
  for (const desk of desks) {
    const id = desk.id;
    const work = await readWork(dir, id);
    const t = check.desks[id];
    const delivered = work.length > 0 && Boolean(t);
    files.set(id, delivered ? work : []);
    const releasedAt = t?.startedAt ?? kit.startedAt;
    const finishedAt = t?.finishedAt ?? check.endedAt ?? kit.startedAt;
    const budgetMs = desk.timeBudgetMin * 60_000;
    const released = Date.parse(releasedAt);
    records.push({
      deskId: id,
      status: delivered ? "submitted" : "empty",
      releasedAt,
      deadline: new Date(released + budgetMs).toISOString(),
      graceEndsAt: new Date(released + budgetMs * (1 + GRACE_FRACTION)).toISOString(),
      finishedAt,
      credit: delivered ? 1 : 0,
      elapsedMs: Date.parse(finishedAt) - released,
      files: delivered ? work.map((f) => ({ filename: f.filename, bytes: f.content.length, sha256: sha(f.content) })) : [],
      meta: t ? { agents: [t.agent] } : null,
      error: delivered ? null : "nothing delivered",
    });
    if (!delivered) {
      judged.push(zeroDesk(id, "scored zero: nothing delivered"));
      continue;
    }
    const v = await readAnswer(dir, id, parseScores, "completion, quality, accuracy and handoff");
    judged.push(scoreDesk(id, [{ judge: "self", model: kit.grader, scores: v.scores, notes: v.notes, usage: null }], [], 1, 100));
  }
  const o = await readAnswer(dir, "orchestration", parseOrchScores, "delegation, sequencing, coordination and resilience");
  const { desks: _t, problems: _p, ok: _ok, delivered: _d, missing: _m, traceText: _x, ...traceStats } = check;
  const orchestration: OrchestrationRecord = { grader: kit.grader, scores: o.scores, notes: o.notes, score: orchScore(o.scores), trace: traceStats };

  const full = records.length === byId.size;
  const run: RunRecord = {
    benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION,
    runId: kit.runId, system: kit.system, adapter: { kind: "mission", target: "MISSION.md" },
    selection: full ? { ...kit.selection, mode: "full", value: null } : kit.selection,
    timeScale: 1, division: "open", startedAt: kit.startedAt, endedAt: check.endedAt ?? kit.startedAt, desks: records,
  };
  const judging: JudgingRecord = {
    judgeConfigVersion: SELF_GRADED, promptSha256: promptSha256(), judges: [{ provider: "self", model: kit.grader }],
    judgedAt: new Date().toISOString(), desks: judged,
  };
  const out = join(outRoot, slugify(kit.system), kit.runId);
  if (existsSync(out)) throw new Error(`${out} already exists; delete it to pack again`);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, TRACE_FILE), check.traceText);
  await writeFile(join(out, ORCHESTRATION_FILE), `${JSON.stringify(orchestration, null, 2)}\n`);
  await writeRunBundle(out, run, files);
  await writeJudging(out, judging, { runId: run.runId, system: run.system, ...summarize(run, judged), orchestration: orchestration.score });
  await saveKit(dir, kit);
  return { dir: out, run, judging, orchestration };
}
