import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeFilename } from "../src/adapters/types.js";
import { commandSystem, httpSystem } from "../src/systems.js";
import { runMission } from "../src/mission-runner.js";
import { fakeSystem, judgeText, missionBundle } from "./fake-system.js";
import { runScore } from "../src/orchestration.js";
import { criticalPathMin, loadDesks, selectDesks } from "../src/desks.js";
import { judgeBundle } from "../src/judge-run.js";
import { loadJudgeConfig, parseScores } from "../src/judges.js";
import { dw } from "../src/scoring.js";
import { verifyBundle } from "../src/verify.js";

const all = loadDesks();
const SCALE = 0.0005; // 1 budget-minute = 30 ms

describe("desks", () => {
  it("has 100 desks whose upstream ids all exist and form no cycle", () => {
    expect(all).toHaveLength(100);
    const ids = new Set(all.map((d) => d.id));
    for (const d of all) for (const u of d.upstreamDeskIds) expect(ids.has(u)).toBe(true);
    expect(criticalPathMin(all)).toBeGreaterThan(0);
    expect(all.every((d) => d.canary?.includes("canary GUID"))).toBe(true);
  });
  it("selects by department and level", () => {
    expect(selectDesks(all, { mode: "dept", dept: "eng" })).toHaveLength(10);
    expect(selectDesks(all, { mode: "level", level: 5 })).toHaveLength(10);
    expect(() => selectDesks(all, { mode: "desks", ids: ["NOPE"] })).toThrow(/unknown desk/);
  });
});

describe("scoring", () => {
  it("folds weighted rubric scores into Dw", () => {
    expect(dw({ completion: 100, quality: 100, accuracy: 100, handoff: 100 })).toBe(10);
    expect(dw({ completion: 80, quality: 70, accuracy: 60, handoff: 50 })).toBe(7.05);
  });
  it("parses judge JSON with surrounding text", () => {
    expect(parseScores('ok {"completion":90,"quality":80,"accuracy":70,"handoff":60,"notes":"n"}').scores.handoff).toBe(60);
    expect(() => parseScores('{"completion":190}')).toThrow();
  });
  it("rejects unsafe filenames", () => {
    expect(safeFilename("a\\b.md")).toBe("a/b.md");
    expect(() => safeFilename("../x")).toThrow();
  });
});

const eng = selectDesks(all, { mode: "desks", ids: ["ENG-L01-Marcus", "ENG-L02-Priya", "ENG-L03-Chen", "ENG-L04-Sergei", "ENG-L05-Amara"] });

describe("mission runner", () => {
  it("hands over the whole mission once, opens a desk only after its upstream is delivered, and refuses early deliveries", async () => {
    const sys = fakeSystem(() => 0);
    let early = "";
    const start = sys.start.bind(sys);
    sys.start = (mission, inbox, signal) => {
      expect(mission.json.desks.map((d) => d.id)).toEqual(eng.map((d) => d.id));
      expect(mission.markdown).toContain("ENG-L05-Amara");
      expect(mission.json.desks[0]).not.toHaveProperty("rubric");
      try {
        inbox.deliver("ENG-L05-Amara", [{ filename: "x.md", content: Buffer.from("x") }], null);
      } catch (e) {
        early = (e as Error).message;
      }
      return start(mission, inbox, signal);
    };
    const out = await runMission(eng, sys, { timeScale: SCALE });
    expect(early).toMatch(/not open yet: deliver ENG-L01-Marcus/);
    expect(out.records.every((r) => r.status === "submitted")).toBe(true);
    expect(sys.released.at(-1)).toBe("ENG-L05-Amara");
    expect(out.trace).toContain('"type":"handoff"');
  });

  it("scores a desk that never arrives as a timeout and still opens the desk downstream", async () => {
    const out = await runMission(eng, fakeSystem((id) => (id === "ENG-L02-Priya" ? null : 0), (id) => id === "ENG-L03-Chen"), { timeScale: SCALE });
    const status = Object.fromEntries(out.records.map((r) => [r.deskId, r.status]));
    expect(status["ENG-L02-Priya"]).toBe("timeout");
    expect(status["ENG-L03-Chen"]).toBe("empty");
    expect(status["ENG-L05-Amara"]).toBe("submitted");
  });
});

describe("systems", () => {
  const one = selectDesks(all, { mode: "desks", ids: ["ENG-L01-Marcus"] });

  it("command system: the stub team delivers every desk with a passing trace", async () => {
    const { dir, out } = await missionBundle(eng, commandSystem("node examples/stub-agent/agent.mjs"), { timeScale: 0.01 });
    expect(out.records.every((r) => r.status === "submitted")).toBe(true);
    expect(out.records[0]!.files.map((f) => f.filename).sort()).toEqual(eng[0]!.deliverables.map((d) => d.filename).sort());
    expect((await verifyBundle(dir)).problems).toEqual([]);
  });

  it("command system is stopped once every desk has run out of time", async () => {
    const started = Date.now();
    const out = await runMission(one, commandSystem("sleep 30"), { timeScale: 0.001 }); // 25 min budget -> 1.9 s with grace
    expect(out.records[0]!.status).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("a system that exits early fails its remaining desks", async () => {
    const out = await runMission(eng, commandSystem("true"), { timeScale: 1 });
    expect(out.records.every((r) => r.status === "error")).toBe(true);
  });

  it("http system: gets the mission once and delivers through the inbox", async () => {
    let posts = 0;
    const server = createServer(async (req, res) => {
      posts++;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const m = JSON.parse(Buffer.concat(chunks).toString());
      res.writeHead(202).end();
      await fetch(`${m.output.inbox}/trace`, { method: "POST", body: "" });
      const r = await fetch(`${m.output.inbox}/desks/${m.desks[0].id}`, { method: "POST", body: JSON.stringify({ files: [{ filename: "a.md", content: "hi" }, { filename: "b.bin", content: Buffer.from([0, 1]).toString("base64"), encoding: "base64" }] }) });
      expect(r.status).toBe(200);
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as { port: number }).port;
    try {
      const out = await runMission(one, httpSystem(`http://127.0.0.1:${port}/mission`), { timeScale: 0.01 });
      expect(posts).toBe(1);
      expect(out.records[0]!.status).toBe("submitted");
      expect(out.files.get("ENG-L01-Marcus")!.map((f) => f.content.length)).toEqual([2, 2]);
    } finally {
      server.close();
    }
  });
});

describe("bundle, judging and verify", () => {
  async function bundle() {
    const { dir } = await missionBundle(eng, fakeSystem(() => 0, (id) => id === "ENG-L04-Sergei"), { timeScale: 1 });
    return dir;
  }

  const scoresBy: Record<string, number> = { claude: 60, openai: 80, gemini: 70 };
  const fakeFetch = (async (url: string) => {
    const provider = url.includes("anthropic") ? "claude" : url.includes("openai") ? "openai" : "gemini";
    const s = scoresBy[provider]!;
    const text = judgeText(s, provider);
    const body = provider === "claude" ? { content: [{ type: "text", text }] } : provider === "openai" ? { choices: [{ message: { content: text } }] } : { candidates: [{ content: { parts: [{ text }] } }] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const env = { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GEMINI_API_KEY: "k" };

  it("uses the one pinned judge, zeroes empty desks, and verifies as official", async () => {
    const dir = await bundle();
    const { summary, judging } = await judgeBundle(dir, { config: loadJudgeConfig(), env: { ANTHROPIC_API_KEY: "k" }, fetchImpl: fakeFetch });
    expect(judging.judges.map((j) => j.provider)).toEqual(["claude"]);
    expect(judging.desks.find((d) => d.deskId === "ENG-L01-Marcus")!.dw).toBe(6);
    expect(judging.desks.find((d) => d.deskId === "ENG-L04-Sergei")!.dw).toBe(0);
    expect(summary.meanDw).toBe(4.8);
    const report = await verifyBundle(dir);
    expect(report.problems).toEqual([]);
    expect(report.orchestration).toBe(6);
    expect(report.runScore).toBe(runScore(4.8, 6));
    expect(report.official).toBe(true);
    expect(report.category).toBe("lite");
  });

  it("records extra judges as second opinions without changing the score", async () => {
    const dir = await bundle();
    const { judging } = await judgeBundle(dir, { config: loadJudgeConfig(), env, extras: true, fetchImpl: fakeFetch });
    const marcus = judging.desks.find((d) => d.deskId === "ENG-L01-Marcus")!;
    expect(marcus.dw).toBe(6);
    expect(marcus.extraVerdicts!.map((v) => v.judge).sort()).toEqual(["gemini", "openai"]);
    expect((await verifyBundle(dir)).official).toBe(true);
  });

  it("v1 bundles (median of three) still verify but are not official", async () => {
    const dir = await bundle();
    const { judging } = await judgeBundle(dir, { config: loadJudgeConfig("1"), env, fetchImpl: fakeFetch });
    expect(judging.desks.find((d) => d.deskId === "ENG-L01-Marcus")!.dw).toBe(7);
    const report = await verifyBundle(dir);
    expect(report.problems).toEqual([]);
    expect(report.official).toBe(false);
  });

  it("refuses to judge without the official judge's key", async () => {
    const dir = await bundle();
    await expect(judgeBundle(dir, { config: loadJudgeConfig(), env: { OPENAI_API_KEY: "k" }, fetchImpl: fakeFetch })).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });

  it("catches an edited deliverable and an edited score", async () => {
    const dir = await bundle();
    await judgeBundle(dir, { config: loadJudgeConfig(), env, fetchImpl: fakeFetch });
    await writeFile(join(dir, "files", "ENG-L01-Marcus", "out.md"), "better work");
    const judgingPath = join(dir, "judging.json");
    const judging = JSON.parse(await readFile(judgingPath, "utf8"));
    judging.desks[1].dw = 9.9;
    await writeFile(judgingPath, JSON.stringify(judging));
    const report = await verifyBundle(dir);
    expect(report.ok).toBe(false);
    expect(report.problems.join("\n")).toMatch(/changed file: files\/ENG-L01-Marcus\/out.md/);
    expect(report.problems.join("\n")).toMatch(/does not match run.json/);
    expect(report.problems.join("\n")).toMatch(/ENG-L02-Priya: Dw 9.9 does not recompute/);
  });
});
