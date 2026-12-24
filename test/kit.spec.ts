import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoard } from "../src/board.js";
import { VERIFICATION_FILE } from "../src/bundle.js";
import { loadDesks, selectDesks } from "../src/desks.js";
import { advanceKit, gradeKit, packKit, startKit } from "../src/kit.js";
import { verifyBundle } from "../src/verify.js";

const ids = ["ENG-L01-Marcus", "ENG-L02-Priya", "ENG-L03-Chen", "ENG-L04-Sergei", "ENG-L05-Amara"];
const desks = selectDesks(loadDesks(), { mode: "desks", ids });
const grade = (n: number) => `Sure! Here you go:\n\`\`\`json\n{"completion": ${n}, "quality": ${n}, "accuracy": ${n}, "handoff": ${n}, "notes": "fine"}\n\`\`\``;

async function finishedRun() {
  const root = await mkdtemp(join(tmpdir(), "schrute-kit-"));
  const dir = join(root, "run");
  const { released } = await startKit(dir, "Kit Test", desks, { mode: "desks", ids });
  expect(released).toEqual(ids.slice(0, 4));
  expect(existsSync(join(dir, "ENG-L05-Amara", "PROMPT.md"))).toBe(false);
  for (const id of ids.slice(0, 3)) await writeFile(join(dir, id, "work", "out.md"), `work of ${id}`);
  const st = await advanceKit(dir, ["ENG-L04-Sergei"]);
  expect(st.released).toEqual(["ENG-L05-Amara"]);
  const prompt = await readFile(join(dir, "ENG-L05-Amara", "PROMPT.md"), "utf8");
  expect(prompt).toContain("work of ENG-L01-Marcus");
  expect(prompt).toContain("This desk delivered nothing");
  await writeFile(join(dir, "ENG-L05-Amara", "work", "sprint-summary.md"), "summary");
  expect((await advanceKit(dir)).done.length).toBe(5);
  return { root, dir };
}

describe("Prompt Kit", () => {
  it("releases desks as upstream work lands, grades by paste, and packs a verifiable self-graded bundle", async () => {
    const { root, dir } = await finishedRun();
    const g = await gradeKit(dir, { grader: "Gemini 2.5 Pro", role: "Judge.", maxWorkChars: 1000 });
    expect(g.missing).toEqual(ids.filter((id) => id !== "ENG-L04-Sergei"));
    expect(await readFile(join(dir, "ENG-L01-Marcus", "GRADE-PROMPT.md"), "utf8")).toContain("work of ENG-L01-Marcus");
    await expect(packKit(dir, join(root, "out"))).rejects.toThrow(/grade\.json/);
    for (const id of g.missing) await writeFile(join(dir, id, "grade.json"), grade(80));

    const { dir: bundle } = await packKit(dir, join(root, "out"));
    expect(bundle).toBe(join(root, "out", "kit-test", JSON.parse(await readFile(join(dir, "kit.json"), "utf8")).runId));
    const report = await verifyBundle(bundle);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.official).toBe(false);
    expect(report.division).toBe("open");
    expect(report.summary!.meanDw).toBe(6.4); // 4 desks at 8.0, one skipped at 0
    expect(report.notes.join(" ")).toContain("self-graded with Gemini 2.5 Pro");
  });

  it("grades automatically when given a grader call", async () => {
    const { dir } = await finishedRun();
    const spec = { provider: "openai" as const, model: "gpt-x", apiKeyEnv: "K", baseUrl: "", role: "r" };
    const g = await gradeKit(dir, { auto: { spec, call: async () => ({ scores: { completion: 50, quality: 50, accuracy: 50, handoff: 50 }, notes: "n" }) }, role: "r", maxWorkChars: 1000 });
    expect(g.graded.length).toBe(4);
    expect(JSON.parse(await readFile(join(dir, "kit.json"), "utf8")).grader).toBe("openai:gpt-x");
  });

  it("catches a tampered self-grade, and shows grader and verification on the board", async () => {
    const { root, dir } = await finishedRun();
    await gradeKit(dir, { grader: "ChatGPT", role: "r", maxWorkChars: 1000 });
    for (const id of ids) if (id !== "ENG-L04-Sergei") await writeFile(join(dir, id, "grade.json"), grade(70));
    const subs = join(root, "subs");
    const { dir: bundle } = await packKit(dir, subs);

    let [row] = await buildBoard(subs);
    expect(row!.gradedBy).toBe("ChatGPT");
    expect(row!.selfGraded).toBe(true);
    expect(row!.verified).toBe(false);

    const { bundleSha256 } = await verifyBundle(bundle);
    await writeFile(join(bundle, VERIFICATION_FILE), JSON.stringify({ pass: true, bundleSha256 }));
    expect((await verifyBundle(bundle)).ok).toBe(true);
    [row] = await buildBoard(subs);
    expect(row!.verified).toBe(true);

    const judging = JSON.parse(await readFile(join(bundle, "judging.json"), "utf8"));
    judging.desks[0].dw = 10;
    await writeFile(join(bundle, "judging.json"), JSON.stringify(judging));
    expect((await verifyBundle(bundle)).ok).toBe(false);
  });

  it("refuses to pack before every desk is finished", async () => {
    const root = await mkdtemp(join(tmpdir(), "schrute-kit-"));
    const dir = join(root, "run");
    await startKit(dir, "x", desks, { mode: "desks", ids });
    await expect(packKit(dir, join(root, "out"), "ChatGPT")).rejects.toThrow(/not finished/);
  });
});
