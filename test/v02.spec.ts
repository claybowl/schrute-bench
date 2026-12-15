import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter } from "../src/adapters/types.js";
import { buildBoard, boardMarkdown } from "../src/board.js";
import { writeRunBundle } from "../src/bundle.js";
import { loadDesks, selectDesks } from "../src/desks.js";
import { judgeBundle } from "../src/judge-run.js";
import { loadJudgeConfig } from "../src/judges.js";
import { rejudgeSample } from "../src/rejudge.js";
import { runBenchmark } from "../src/runner.js";
import { lateCredit } from "../src/scoring.js";
import { submitBundle } from "../src/submit.js";
import type { DeskPacket, RunRecord } from "../src/types.js";
import { verifyBundle } from "../src/verify.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "../src/version.js";

const all = loadDesks();
const eng = selectDesks(all, { mode: "desks", ids: ["ENG-L01-Marcus", "ENG-L02-Priya", "ENG-L03-Chen", "ENG-L04-Sergei", "ENG-L05-Amara"] });
const SCALE = 0.0005; // 25 min budget = 750 ms, grace ends at 937.5 ms

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function adapter(delayFor: (p: DeskPacket) => number | null): Adapter {
  return {
    kind: "command",
    target: "fake",
    async run(p, signal) {
      const delay = delayFor(p);
      if (delay == null) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      await sleep(delay);
      return { files: [{ filename: "out.md", content: Buffer.from(`work of ${p.desk.id}`) }], meta: { costUsd: 0.5 } };
    },
  };
}

async function bundleFrom(adp: Adapter, timeScale: number, system = "test-system") {
  const out = await runBenchmark(eng, adp, { timeScale });
  const run: RunRecord = {
    benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION, runId: out.runId, system,
    adapter: { kind: "command", target: "fake" }, selection: { mode: "desks", value: null, deskIds: eng.map((d) => d.id) },
    timeScale, startedAt: out.startedAt, endedAt: out.endedAt, desks: out.records,
  };
  const dir = await mkdtemp(join(tmpdir(), "schrute-v02-"));
  await writeRunBundle(dir, run, out.files);
  return { dir, run };
}

const judgeFetch = (score: number) =>
  (async (url: string) => {
    const text = JSON.stringify({ completion: score, quality: score, accuracy: score, handoff: score, notes: "n" });
    const body = url.includes("anthropic") ? { content: [{ type: "text", text }] } : url.includes("openai") ? { choices: [{ message: { content: text } }] } : { candidates: [{ content: { parts: [{ text }] } }] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
const env = { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GEMINI_API_KEY: "k" };

describe("late window", () => {
  it("credit is 1 on time, falls linearly to 0.5 at the end of grace, 0 after", () => {
    expect(lateCredit(100, 100, 200)).toBe(1);
    expect(lateCredit(150, 100, 200)).toBe(0.75);
    expect(lateCredit(200, 100, 200)).toBe(0.5);
    expect(lateCredit(201, 100, 200)).toBe(0);
  });

  it("accepts late work at reduced credit, times out after grace, and the score carries the credit", async () => {
    const { dir, run } = await bundleFrom(
      adapter((p) => (p.desk.id === "ENG-L01-Marcus" ? 840 : p.desk.id === "ENG-L02-Priya" ? null : 0)),
      SCALE,
    );
    const marcus = run.desks.find((d) => d.deskId === "ENG-L01-Marcus")!;
    expect(marcus.status).toBe("late");
    expect(marcus.credit).toBeGreaterThan(0.5);
    expect(marcus.credit).toBeLessThan(1);
    const priya = run.desks.find((d) => d.deskId === "ENG-L02-Priya")!;
    expect(priya.status).toBe("timeout");
    expect(Date.parse(priya.finishedAt) - Date.parse(priya.releasedAt)).toBeGreaterThanOrEqual(930);

    const { judging } = await judgeBundle(dir, { config: loadJudgeConfig(), env, fetchImpl: judgeFetch(80) });
    const m = judging.desks.find((d) => d.deskId === "ENG-L01-Marcus")!;
    expect(m.rawDw).toBe(8);
    expect(m.dw).toBe(Math.round(8 * marcus.credit * 100) / 100);
    expect((await verifyBundle(dir)).problems).toEqual([]);
  });
});

describe("rejudge", () => {
  it("passes when scores agree and fails when the bundle inflated them", async () => {
    const { dir } = await bundleFrom(adapter(() => 0), 1);
    await judgeBundle(dir, { config: loadJudgeConfig(), env, fetchImpl: judgeFetch(90) });
    const same = await rejudgeSample(dir, { config: loadJudgeConfig(), sample: 3, env, fetchImpl: judgeFetch(90) });
    expect(same.pass).toBe(true);
    expect(same.sampled).toHaveLength(3);
    const lower = await rejudgeSample(dir, { config: loadJudgeConfig(), sample: 3, env, fetchImpl: judgeFetch(40) });
    expect(lower.pass).toBe(false);
    expect(lower.meanAbsDiff).toBe(5);
  });
});

describe("submit and board", () => {
  it("forks, uploads the bundle and opens a pull request", async () => {
    const { dir } = await bundleFrom(adapter(() => 0), 1, "Acme Agents v2");
    await judgeBundle(dir, { config: loadJudgeConfig(), env, fetchImpl: judgeFetch(70) });
    const report = await verifyBundle(dir);
    const calls: string[] = [];
    let blobs = 0;
    let treePaths: string[] = [];
    let prBody: any = null;
    const gh = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      const method = init.method ?? "GET";
      calls.push(`${method} ${path}`);
      const body = init.body ? JSON.parse(String(init.body)) : null;
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (path === "/user") return json({ login: "tester" });
      if (path.endsWith("/forks")) return json({ full_name: "tester/schrute-bench" }, 202);
      if (path.includes("/git/ref/heads/main")) return json({ object: { sha: "basesha" } });
      if (path.includes("/git/commits/basesha")) return json({ tree: { sha: "basetree" } });
      if (path.endsWith("/merge-upstream")) return json({});
      if (path.endsWith("/git/blobs")) return json({ sha: `blob${++blobs}` }, 201);
      if (path.endsWith("/git/trees")) {
        treePaths = body.tree.map((t: any) => t.path);
        return json({ sha: "newtree" }, 201);
      }
      if (path.endsWith("/git/commits")) return json({ sha: "newcommit" }, 201);
      if (path.endsWith("/git/refs")) return json({}, 201);
      if (path.endsWith("/pulls")) {
        prBody = body;
        return json({ html_url: "https://github.com/org/schrute-bench/pull/1" }, 201);
      }
      return json({ message: "unexpected" }, 404);
    }) as unknown as typeof fetch;

    const res = await submitBundle(dir, { repo: "org/schrute-bench", token: "t", report, fetchImpl: gh });
    expect(res.url).toBe("https://github.com/org/schrute-bench/pull/1");
    expect(calls).toContain("POST /repos/org/schrute-bench/forks");
    expect(calls.filter((c) => c.startsWith("POST /repos/tester/schrute-bench/git/blobs"))).toHaveLength(treePaths.length);
    expect(treePaths.every((p) => p.startsWith("submissions/acme-agents-v2/"))).toBe(true);
    expect(treePaths.some((p) => p.endsWith("/manifest.json"))).toBe(true);
    expect(prBody.head).toMatch(/^tester:submit\/acme-agents-v2-/);
    expect(prBody.body).toContain("Mean Dw | **7**");
  });

  it("refuses a bundle that fails verification", async () => {
    const { dir } = await bundleFrom(adapter(() => 0), 1);
    const report = await verifyBundle(dir);
    await expect(submitBundle(dir, { repo: "o/r", token: "t", report: { ...report, ok: false } })).rejects.toThrow(/verification/);
  });

  it("ranks verified bundles on the leaderboard", async () => {
    const root = await mkdtemp(join(tmpdir(), "schrute-board-"));
    for (const [system, score] of [["alpha", 60], ["beta", 90]] as const) {
      const { dir, run } = await bundleFrom(adapter(() => 0), 1, system);
      await judgeBundle(dir, { config: loadJudgeConfig(), env, fetchImpl: judgeFetch(score) });
      await mkdir(join(root, system), { recursive: true });
      await cp(dir, join(root, system, run.runId), { recursive: true });
    }
    const rows = await buildBoard(root);
    expect(rows.map((r) => [r.system, r.meanDw])).toEqual([["beta", 9], ["alpha", 6]]);
    expect(boardMarkdown(rows)).toContain("| 1 | beta | **9** |");
  });
});

describe("open division", () => {
  it("never times out, gives full credit, verifies as open", async () => {
    // 5 desks at 25-min budgets would time out at SCALE: here the clock is off, so a slow desk still counts.
    const adp = adapter(() => 1200);
    const out = await runBenchmark(eng, adp, { timeScale: 1, untimed: true });
    expect(out.records.every((r) => r.status === "submitted" && r.credit === 1)).toBe(true);
    const run: RunRecord = {
      benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION, runId: out.runId, system: "open-sys",
      adapter: { kind: "command", target: "fake" }, selection: { mode: "desks", value: null, deskIds: eng.map((d) => d.id) },
      timeScale: 1, division: "open", startedAt: out.startedAt, endedAt: out.endedAt, desks: out.records,
    };
    const dir = await mkdtemp(join(tmpdir(), "open-"));
    await writeRunBundle(dir, run, out.files);
    const report = await verifyBundle(dir);
    expect(report.problems).toEqual([]);
    expect(report.division).toBe("open");
    expect(report.notes.join(" ")).toContain("Open division");
  });
});

describe("claude-code judge backend", () => {
  it("judges through the CLI with no API key and still verifies", async () => {
    const { writeFile, chmod } = await import("node:fs/promises");
    const bin = join(await mkdtemp(join(tmpdir(), "fakeclaude-")), "claude");
    await writeFile(bin, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({is_error:false,result:JSON.stringify({completion:80,quality:70,accuracy:60,handoff:50,notes:"ok"}),total_cost_usd:0})));\n`);
    await chmod(bin, 0o755);
    const out = await runBenchmark(eng, adapter(() => 5), { timeScale: 1, untimed: true });
    const run: RunRecord = {
      benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION, runId: out.runId, system: "cli-judged",
      adapter: { kind: "command", target: "fake" }, selection: { mode: "desks", value: null, deskIds: eng.map((d) => d.id) },
      timeScale: 1, division: "open", startedAt: out.startedAt, endedAt: out.endedAt, desks: out.records,
    };
    const dir = await mkdtemp(join(tmpdir(), "cc-"));
    await writeRunBundle(dir, run, out.files);
    await expect(judgeBundle(dir, { config: loadJudgeConfig(), env: {} })).rejects.toThrow(/--claude-code/);
    const { summary } = await judgeBundle(dir, { config: loadJudgeConfig(), env: {}, claudeCode: true, claudeBin: bin });
    expect(summary.unscored).toBe(0);
    const report = await verifyBundle(dir);
    expect(report.problems).toEqual([]);
    expect(report.official).toBe(true);
  });
});

describe("import-doer", () => {
  it("builds an Open bundle from a Doer export that verifies and judges", async () => {
    const { writeFile } = await import("node:fs/promises");
    const { importDoerExport } = await import("../src/import-doer.js");
    let t = Date.parse("2026-12-11T10:00:00Z");
    const desks = eng.map((d, i) => {
      const releasedAt = new Date(t).toISOString();
      t += 3_600_000;
      return { deskId: d.id, status: i === 2 ? ("empty" as const) : ("submitted" as const), releasedAt, finishedAt: new Date(t).toISOString(), files: i === 2 ? [] : [{ filename: "work.md", content: `work ${d.id}` }], error: null };
    });
    const dir0 = await mkdtemp(join(tmpdir(), "doer-"));
    const file = join(dir0, "export.json");
    await writeFile(file, JSON.stringify({ format: "doer-export/1", runId: "r1", system: "Doer DON", startedAt: desks[0]!.releasedAt, endedAt: new Date(t).toISOString(), desks }));
    const { dir, run } = await importDoerExport(file, dir0);
    expect(run.division).toBe("open");
    expect(run.desks[2]!.credit).toBe(0);
    const before = await verifyBundle(dir);
    expect(before.problems).toEqual([]);
    expect(before.division).toBe("open");
  });
});
