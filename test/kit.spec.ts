import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoard } from "../src/board.js";
import { VERIFICATION_FILE } from "../src/bundle.js";
import { loadDesks, selectDesks } from "../src/desks.js";
import { checkKit, gradeKit, packKit, startKit } from "../src/kit.js";
import { runScore } from "../src/orchestration.js";
import { verifyBundle } from "../src/verify.js";

const ids = ["ENG-L01-Marcus", "ENG-L02-Priya", "ENG-L03-Chen", "ENG-L04-Sergei", "ENG-L05-Amara"];
const desks = selectDesks(loadDesks(), { mode: "desks", ids });
const deskGrade = (n: number) => `Sure! Here you go:\n\`\`\`json\n{"completion": ${n}, "quality": ${n}, "accuracy": ${n}, "handoff": ${n}, "notes": "fine"}\n\`\`\``;
const orchGrade = (n: number) => `{"delegation": ${n}, "sequencing": ${n}, "coordination": ${n}, "resilience": ${n}, "notes": "ok"}`;

/** Plays an orchestration system: the four ICs in parallel, then the lead, with a trace. */
async function simulate(dir: string, opts: { oneAgent?: boolean; leadTooEarly?: boolean; skip?: string } = {}) {
  const base = Date.now() + 1000;
  const at = (s: number) => new Date(base + s * 1000).toISOString();
  const ev: object[] = [];
  const agent = (id: string) => (opts.oneAgent ? "solo" : `agent-${id.split("-")[1]}`);
  for (const [i, id] of ids.slice(0, 4).entries()) {
    if (id === opts.skip) continue;
    ev.push({ ts: at(0), type: "assign", desk: id, agent: agent(id), from: "eng-manager" });
    ev.push({ ts: at(1), type: "start", desk: id, agent: agent(id) });
    ev.push({ ts: at(10 + i), type: "finish", desk: id, agent: agent(id) });
    await mkdir(join(dir, "out", id), { recursive: true });
    await writeFile(join(dir, "out", id, "out.md"), `work of ${id}`);
  }
  const lead = "ENG-L05-Amara";
  ev.push({ ts: at(0), type: "assign", desk: lead, agent: agent(lead), from: "eng-manager" });
  for (const id of ids.slice(0, 4)) if (id !== opts.skip) ev.push({ ts: at(14), type: "handoff", fromDesk: id, desk: lead, agent: agent(lead) });
  ev.push({ ts: at(opts.leadTooEarly ? 5 : 15), type: "start", desk: lead, agent: agent(lead) });
  ev.push({ ts: at(16), type: "review", desk: ids[0], agent: agent(lead), note: "needs a test" });
  ev.push({ ts: at(30), type: "finish", desk: lead, agent: agent(lead) });
  await mkdir(join(dir, "out", lead), { recursive: true });
  await writeFile(join(dir, "out", lead, "sprint-summary.md"), "summary of the four");
  await writeFile(join(dir, "out", "trace.jsonl"), ev.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

async function newRun() {
  const root = await mkdtemp(join(tmpdir(), "schrute-mission-"));
  const dir = join(root, "run");
  const kit = await startKit(dir, "Kit Test", desks, { mode: "desks", ids });
  return { root, dir, kit };
}

async function gradeAll(dir: string, n = 80, o = 60) {
  const g = await gradeKit(dir, { grader: "Gemini 2.5 Pro", role: "Judge.", maxWorkChars: 10_000 });
  for (const name of g.missing) await writeFile(join(dir, "grading", `${name}.json`), name === "orchestration" ? orchGrade(o) : deskGrade(n));
  return g;
}

describe("mission mode", () => {
  it("hands over the whole graph in one mission file", async () => {
    const { dir } = await newRun();
    const md = await readFile(join(dir, "MISSION.md"), "utf8");
    for (const id of ids) expect(md).toContain(`### ${id}`);
    expect(md).toMatch(/ENG-L05-Amara \| Tech Lead \| L5 \| 35 min \| ENG-L01-Marcus, ENG-L02-Priya, ENG-L03-Chen, ENG-L04-Sergei/);
    expect(md).toContain("no human may assign, route, edit or write");
    expect(JSON.parse(await readFile(join(dir, "mission.json"), "utf8")).desks).toHaveLength(5);
  });

  it("checks, grades (desks see upstream work), packs and verifies a team run", async () => {
    const { root, dir } = await newRun();
    await simulate(dir);
    const check = await checkKit(dir);
    expect(check.problems).toEqual([]);
    expect(check.agents.length).toBe(5);
    expect(check.handoffs).toEqual({ expected: 4, found: 4 });
    expect(check.maxParallel).toBe(4);

    const g = await gradeAll(dir);
    expect(g.missing).toContain("orchestration");
    const leadPrompt = await readFile(join(dir, "grading", "ENG-L05-Amara.md"), "utf8");
    expect(leadPrompt).toContain("work of ENG-L01-Marcus");
    expect(await readFile(join(dir, "grading", "ORCHESTRATION.md"), "utf8")).toContain("Handoffs found 4 of 4");

    const { dir: bundle, orchestration } = await packKit(dir, join(root, "out"));
    expect(orchestration.score).toBe(6);
    const report = await verifyBundle(bundle);
    expect(report.problems).toEqual([]);
    expect(report.summary!.meanDw).toBe(8);
    expect(report.orchestration).toBe(6);
    expect(report.runScore).toBe(runScore(8, 6));
    expect(report.official).toBe(false);
    expect(report.notes.join(" ")).toContain("self-graded with Gemini 2.5 Pro");
  });

  it("rejects one agent doing everything", async () => {
    const { dir } = await newRun();
    await simulate(dir, { oneAgent: true });
    const check = await checkKit(dir);
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toMatch(/a team needs at least 2/);
    await expect(gradeKit(dir, { grader: "x", role: "r", maxWorkChars: 100 })).rejects.toThrow(/schrute check/);
  });

  it("rejects a desk that started before its inputs were ready, and a missing trace", async () => {
    const { dir } = await newRun();
    expect((await checkKit(dir)).problems[0]).toMatch(/no trace/);
    await simulate(dir, { leadTooEarly: true });
    expect((await checkKit(dir)).problems.join(" ")).toMatch(/started before upstream/);
  });

  it("scores a desk that delivered nothing as zero without blocking the run", async () => {
    const { root, dir } = await newRun();
    await simulate(dir, { skip: "ENG-L04-Sergei" });
    expect((await checkKit(dir)).missing).toEqual(["ENG-L04-Sergei"]);
    await gradeAll(dir);
    expect(await readFile(join(dir, "grading", "ENG-L05-Amara.md"), "utf8")).toContain("this desk delivered nothing");
    const { dir: bundle } = await packKit(dir, join(root, "out"));
    expect((await verifyBundle(bundle)).summary!.meanDw).toBe(6.4);
  });

  it("catches tampering after packing, and shows grader, orchestration and verification on the board", async () => {
    const { root, dir } = await newRun();
    await simulate(dir);
    await gradeAll(dir, 70, 90);
    const subs = join(root, "subs");
    const { dir: bundle } = await packKit(dir, subs);
    let [row] = await buildBoard(subs);
    expect(row!.gradedBy).toBe("Gemini 2.5 Pro");
    expect(row!.orchestration).toBe(9);
    expect(row!.score).toBe(runScore(7, 9));
    expect(row!.verified).toBe(false);

    const { bundleSha256 } = await verifyBundle(bundle);
    await writeFile(join(bundle, VERIFICATION_FILE), JSON.stringify({ pass: true, bundleSha256 }));
    [row] = await buildBoard(subs);
    expect(row!.verified).toBe(true);

    const orch = JSON.parse(await readFile(join(bundle, "orchestration.json"), "utf8"));
    orch.score = 10;
    await writeFile(join(bundle, "orchestration.json"), JSON.stringify(orch));
    expect((await verifyBundle(bundle)).ok).toBe(false);
  });
});
