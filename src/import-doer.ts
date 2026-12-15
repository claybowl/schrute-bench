import { readFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { writeRunBundle } from "./bundle.js";
import { loadDesks } from "./desks.js";
import { GRACE_FRACTION } from "./scoring.js";
import type { DeskRecord, RunRecord, SubmittedFile } from "./types.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "./version.js";

interface DoerExport {
  format: string;
  runId: string;
  system: string;
  startedAt: string;
  endedAt: string;
  desks: { deskId: string; status: "submitted" | "empty" | "error"; releasedAt: string; finishedAt: string; files: { filename: string; content: string }[]; error: string | null }[];
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * Turns a Doer plugin export into a result bundle in the Open division. Doer ran the work with
 * no harness clock, so the bundle says so: division "open", adapter "doer-plugin". Nothing is
 * invented: the release and finish times are the ones Doer recorded.
 */
export async function importDoerExport(file: string, outRoot: string): Promise<{ dir: string; run: RunRecord }> {
  const data = JSON.parse(await readFile(file, "utf8")) as DoerExport;
  if (data.format !== "doer-export/1") throw new Error(`unsupported export format "${data.format}" (expected doer-export/1)`);
  const known = new Map(loadDesks().map((d) => [d.id, d]));
  const files = new Map<string, SubmittedFile[]>();
  const records: DeskRecord[] = data.desks.map((d) => {
    const desk = known.get(d.deskId);
    if (!desk) throw new Error(`export has unknown desk ${d.deskId}`);
    const out: SubmittedFile[] = d.status === "submitted" ? d.files.map((f) => ({ filename: f.filename, content: Buffer.from(f.content, "utf8") })) : [];
    files.set(d.deskId, out);
    const released = Date.parse(d.releasedAt);
    const finished = Date.parse(d.finishedAt);
    if (!Number.isFinite(released) || !Number.isFinite(finished) || finished < released) throw new Error(`${d.deskId}: bad timestamps in export`);
    const budgetMs = desk.timeBudgetMin * 60_000;
    const deadline = Math.round(released + budgetMs);
    return {
      deskId: d.deskId,
      status: d.status,
      releasedAt: new Date(released).toISOString(),
      deadline: new Date(deadline).toISOString(),
      graceEndsAt: new Date(Math.round(deadline + budgetMs * GRACE_FRACTION)).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      credit: d.status === "submitted" ? 1 : 0,
      elapsedMs: finished - released,
      files: out.map((f) => ({ filename: f.filename, bytes: f.content.length, sha256: sha(f.content) })),
      meta: null,
      error: d.error,
    };
  });
  const ids = records.map((r) => r.deskId);
  const full = ids.length === known.size;
  const run: RunRecord = {
    benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION,
    runId: `doer-${data.runId}`, system: data.system, adapter: { kind: "doer-plugin", target: "doer-schrute-benchmark" },
    selection: { mode: full ? "full" : "desks", value: full ? null : ids.join(","), deskIds: ids },
    timeScale: 1, division: "open", startedAt: data.startedAt, endedAt: data.endedAt, desks: records,
  };
  const dir = resolve(outRoot, run.runId);
  await mkdir(dir, { recursive: true });
  await writeRunBundle(dir, run, files);
  return { dir, run };
}
