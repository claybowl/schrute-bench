import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRunBundle } from "../src/bundle.js";
import { runMission, type MissionRunOptions, type MissionSystem } from "../src/mission-runner.js";
import type { Desk, RunRecord } from "../src/types.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "../src/version.js";

/**
 * An in-process "team": when the harness opens a desk, an agent for it delivers after `delayFor(id)` ms
 * (null: never; files: [] when emptyFor(id)). It logs a full trace, so runs pass the orchestration checks.
 */
export function fakeSystem(delayFor: (deskId: string) => number | null, emptyFor: (deskId: string) => boolean = () => false): MissionSystem & { released: string[] } {
  const released: string[] = [];
  return {
    kind: "command",
    target: "fake",
    released,
    start(mission, inbox, signal) {
      const ups = new Map(mission.json.desks.map((d) => [d.id, d.upstream]));
      inbox.onRelease((id) => {
        released.push(id);
        const delay = delayFor(id);
        const agent = `agent-${id}`;
        const ev = (type: string, extra: object = {}) => JSON.stringify({ ts: new Date().toISOString(), type, desk: id, agent, ...extra });
        inbox.trace([ev("assign", { from: "manager" }), ...ups.get(id)!.map((u) => JSON.stringify({ ts: new Date().toISOString(), type: "handoff", fromDesk: u, desk: id, agent })), ev("start")].join("\n"));
        if (delay == null) return;
        setTimeout(() => {
          if (signal.aborted) return;
          inbox.trace(ev("finish"));
          try {
            inbox.deliver(id, emptyFor(id) ? [] : [{ filename: "out.md", content: Buffer.from(`work of ${id}`) }], { costUsd: 0.5 });
          } catch {
            // timed out already
          }
        }, delay);
      });
      return new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
    },
  };
}

export async function missionBundle(desks: Desk[], system: MissionSystem, opts: MissionRunOptions & { system?: string } = {}) {
  const out = await runMission(desks, system, opts);
  const run: RunRecord = {
    benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION, runId: out.runId, system: opts.system ?? "test-system",
    adapter: { kind: system.kind, target: system.target }, mission: true, selection: { mode: "desks", value: null, deskIds: desks.map((d) => d.id) },
    timeScale: opts.timeScale ?? 1, ...(opts.untimed ? { division: "open" as const } : {}), startedAt: out.startedAt, endedAt: out.endedAt, desks: out.records,
  };
  const dir = await mkdtemp(join(tmpdir(), "schrute-mission-bundle-"));
  await writeFile(join(dir, "trace.jsonl"), out.trace);
  await writeRunBundle(dir, run, out.files);
  return { dir, run, out };
}

/** Judge reply carrying desk and orchestration scores, so one fake serves both prompts. */
export const judgeText = (s: number, notes = "n") =>
  JSON.stringify({ completion: s, quality: s, accuracy: s, handoff: s, delegation: s, sequencing: s, coordination: s, resilience: s, notes });
