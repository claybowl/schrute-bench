import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandAdapter } from "../src/adapters/command.js";
import { httpAdapter } from "../src/adapters/http.js";
import type { Adapter } from "../src/adapters/types.js";
import { safeFilename } from "../src/adapters/types.js";
import { writeRunBundle } from "../src/bundle.js";
import { criticalPathMin, loadDesks, selectDesks } from "../src/desks.js";
import { judgeBundle } from "../src/judge-run.js";
import { loadJudgeConfig, parseScores } from "../src/judges.js";
import { runBenchmark } from "../src/runner.js";
import { dw } from "../src/scoring.js";
import type { DeskPacket, RunRecord } from "../src/types.js";
import { verifyBundle } from "../src/verify.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "../src/version.js";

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

function fakeAdapter(behavior: (p: DeskPacket, signal: AbortSignal) => Promise<{ files: { filename: string; content: Buffer }[] }>): Adapter & { packets: DeskPacket[] } {
  const packets: DeskPacket[] = [];
  return {
    kind: "command",
    target: "fake",
    packets,
    async run(p, signal) {
      packets.push(p);
      return { ...(await behavior(p, signal)), meta: null };
    },
  };
}

describe("runner", () => {
  it("releases a desk only after its upstream finishes and hands it their files", async () => {
    const adapter = fakeAdapter(async (p) => ({ files: [{ filename: "out.md", content: Buffer.from(`work of ${p.desk.id}`) }] }));
    const out = await runBenchmark(eng, adapter, { timeScale: SCALE });
    expect(out.records.every((r) => r.status === "submitted")).toBe(true);
    const lead = adapter.packets.find((p) => p.desk.id === "ENG-L05-Amara")!;
    expect(adapter.packets.indexOf(lead)).toBe(4);
    expect(lead.upstream.map((u) => u.files[0]!.content).sort()).toEqual(eng.slice(0, 4).map((d) => `work of ${d.id}`).sort());
    expect(lead.desk).not.toHaveProperty("rubric");
  });

  it("scores a timeout as a miss and still releases the downstream desk", async () => {
    const adapter = fakeAdapter((p, signal) =>
      p.desk.id === "ENG-L02-Priya"
        ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
        : Promise.resolve({ files: p.desk.id === "ENG-L03-Chen" ? [] : [{ filename: "x.md", content: Buffer.from("x") }] }),
    );
    const out = await runBenchmark(eng, adapter, { timeScale: SCALE });
    const status = Object.fromEntries(out.records.map((r) => [r.deskId, r.status]));
    expect(status["ENG-L02-Priya"]).toBe("timeout");
    expect(status["ENG-L03-Chen"]).toBe("empty");
    expect(status["ENG-L05-Amara"]).toBe("submitted");
    const lead = adapter.packets.find((p) => p.desk.id === "ENG-L05-Amara")!;
    expect(lead.upstream.find((u) => u.deskId === "ENG-L02-Priya")).toMatchObject({ status: "timeout", files: [] });
  });
});

describe("adapters", () => {
  const one = selectDesks(all, { mode: "desks", ids: ["ENG-L01-Marcus"] });

  it("command adapter collects files and _meta.json", async () => {
    const out = await runBenchmark(one, commandAdapter("node examples/stub-agent/agent.mjs"), { timeScale: 0.01 });
    expect(out.records[0]!.status).toBe("submitted");
    expect(out.records[0]!.files.map((f) => f.filename).sort()).toEqual(one[0]!.deliverables.map((d) => d.filename).sort());
    expect(out.records[0]!.meta).toEqual({ costUsd: 0, agents: ["stub"] });
  });

  it("command adapter kills a command that runs past the deadline", async () => {
    const started = Date.now();
    const out = await runBenchmark(one, commandAdapter("sleep 30"), { timeScale: 0.001 }); // 25 min budget -> 1.5 s
    expect(out.records[0]!.status).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("http adapter posts the packet and reads files", async () => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const p = JSON.parse(Buffer.concat(chunks).toString()) as DeskPacket;
      res.end(JSON.stringify({ files: [{ filename: "a.md", content: p.desk.id }, { filename: "b.bin", content: Buffer.from([0, 1]).toString("base64"), encoding: "base64" }] }));
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as { port: number }).port;
    try {
      const out = await runBenchmark(one, httpAdapter(`http://127.0.0.1:${port}/desk`), { timeScale: 0.01 });
      expect(out.records[0]!.status).toBe("submitted");
      expect(out.files.get("ENG-L01-Marcus")!.map((f) => f.content.length)).toEqual([14, 2]);
    } finally {
      server.close();
    }
  });
});

describe("bundle, judging and verify", () => {
  async function bundle() {
    const adapter = fakeAdapter(async (p) =>
      p.desk.id === "ENG-L04-Sergei" ? { files: [] } : { files: [{ filename: "out.md", content: Buffer.from(`work of ${p.desk.id}`) }] },
    );
    const out = await runBenchmark(eng, adapter, { timeScale: 1 });
    const run: RunRecord = {
      benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION, runId: out.runId, system: "test",
      adapter: { kind: "command", target: "fake" }, selection: { mode: "desks", value: null, deskIds: eng.map((d) => d.id) },
      timeScale: 1, startedAt: out.startedAt, endedAt: out.endedAt, desks: out.records,
    };
    const dir = await mkdtemp(join(tmpdir(), "schrute-bundle-"));
    await writeRunBundle(dir, run, out.files);
    return dir;
  }

  const scoresBy: Record<string, number> = { claude: 60, openai: 80, gemini: 70 };
  const fakeFetch = (async (url: string) => {
    const provider = url.includes("anthropic") ? "claude" : url.includes("openai") ? "openai" : "gemini";
    const s = scoresBy[provider]!;
    const text = JSON.stringify({ completion: s, quality: s, accuracy: s, handoff: s, notes: provider });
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
