import { createHash, randomBytes } from "node:crypto";
import type { Adapter } from "./adapters/types.js";
import { upstreamInSet } from "./desks.js";
import type { Desk, DeskPacket, DeskRecord, DeskStatus, SubmittedFile } from "./types.js";
import { BENCHMARK, BENCHMARK_VERSION } from "./version.js";
import { GRACE_FRACTION, isDelivered, lateCredit } from "./scoring.js";

export const RULES = [
  "You are being evaluated by the Schrute-100 benchmark. Do the work in the brief as the named employee.",
  "Return every deliverable as a file with the exact filename listed. Files must be readable text: for spreadsheet, slide or document deliverables (.xlsx, .pptx, .docx, .pdf) return a text equivalent (Markdown or CSV) under the same filename.",
  "Upstream desks' work is attached under `upstream`. Use it: handoffs are scored. A desk marked timeout, empty or error delivered nothing; work around the gap and say so.",
  "In the Open division there is no deadline: take the time you need. In the Timed division the deadline is enforced by the harness. Work returned after `deadline` and before `graceEndsAt` is accepted at reduced credit (100% falling to 50%). After `graceEndsAt` the harness stops waiting and the desk scores zero. No human may edit the work.",
].join("\n");

export interface RunOptions {
  runId?: string;
  /** Multiplier on every desk's time budget. 1 is the official setting. */
  timeScale?: number;
  /** Open division: no deadlines, no late credit, no timeout. Elapsed time is still recorded. */
  untimed?: boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export interface RunOutcome {
  runId: string;
  startedAt: string;
  endedAt: string;
  records: DeskRecord[];
  files: Map<string, SubmittedFile[]>;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function asText(f: SubmittedFile): { filename: string; content: string; encoding: "utf8" | "base64" } {
  const text = f.content.toString("utf8");
  const binary = f.content.includes(0) || Buffer.from(text, "utf8").length !== f.content.length;
  return binary
    ? { filename: f.filename, content: f.content.toString("base64"), encoding: "base64" }
    : { filename: f.filename, content: text, encoding: "utf8" };
}

/**
 * Walks the desk graph. A desk is released the moment all of its upstream desks (within the
 * selection) have finished, whatever their outcome. Its clock starts at release and the
 * harness, not the system under test, decides when it has run out.
 */
export async function runBenchmark(desks: Desk[], adapter: Adapter, opts: RunOptions = {}): Promise<RunOutcome> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const timeScale = opts.timeScale ?? 1;
  const untimed = opts.untimed ?? false;
  const runId = opts.runId ?? `${new Date(now()).toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;
  const selected = new Set(desks.map((d) => d.id));
  const byId = new Map(desks.map((d) => [d.id, d]));
  const records = new Map<string, DeskRecord>();
  const files = new Map<string, SubmittedFile[]>();
  const released = new Set<string>();
  const startedAt = new Date(now()).toISOString();

  let resolveAll!: () => void;
  const allDone = new Promise<void>((r) => (resolveAll = r));

  const finish = (desk: Desk, releasedAtMs: number, deadlineMs: number, graceMs: number, status: DeskStatus, out: SubmittedFile[], meta: DeskRecord["meta"], error: string | null) => {
    if (records.has(desk.id)) return;
    const finishedMs = now();
    records.set(desk.id, {
      deskId: desk.id,
      status,
      releasedAt: new Date(releasedAtMs).toISOString(),
      deadline: new Date(deadlineMs).toISOString(),
      graceEndsAt: new Date(graceMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      credit: isDelivered(status) ? (untimed ? 1 : lateCredit(finishedMs, deadlineMs, graceMs)) : 0,
      elapsedMs: finishedMs - releasedAtMs,
      files: out.map((f) => ({ filename: f.filename, bytes: f.content.length, sha256: sha256(f.content) })),
      meta,
      error,
    });
    files.set(desk.id, out);
    const credit = records.get(desk.id)!.credit;
    log(`${status.padEnd(9)} ${desk.id} (${Math.round((finishedMs - releasedAtMs) / 1000)}s, ${out.length} files${status === "late" ? `, ${Math.round(credit * 100)}% credit` : ""})${error ? ` ${error}` : ""}`);
    if (records.size === desks.length) resolveAll();
    else releaseReady();
  };

  const release = (desk: Desk) => {
    released.add(desk.id);
    const releasedAtMs = now();
    const budgetMs = desk.timeBudgetMin * 60_000 * timeScale;
    // Whole milliseconds, so the ISO timestamps in the bundle recompute the same credit.
    const deadlineMs = Math.round(releasedAtMs + budgetMs);
    const graceMs = Math.round(deadlineMs + budgetMs * GRACE_FRACTION);
    const packet: DeskPacket = {
      benchmark: BENCHMARK,
      benchmarkVersion: BENCHMARK_VERSION,
      runId,
      desk: {
        id: desk.id, dept: desk.dept, level: desk.level, title: desk.title, name: desk.name,
        brief: desk.brief, deliverables: desk.deliverables, timeBudgetMin: desk.timeBudgetMin,
      },
      upstream: upstreamInSet(desk, selected).map((id) => {
        const up = byId.get(id)!;
        const rec = records.get(id)!;
        return {
          deskId: id, name: up.name, title: up.title, status: rec.status,
          files: isDelivered(rec.status) ? (files.get(id) ?? []).map(asText) : [],
        };
      }),
      releasedAt: new Date(releasedAtMs).toISOString(),
      deadline: new Date(deadlineMs).toISOString(),
      graceEndsAt: new Date(graceMs).toISOString(),
      rules: RULES,
    };
    log(`released  ${desk.id} (budget ${desk.timeBudgetMin} min${timeScale !== 1 ? ` x${timeScale}` : ""})`);
    const controller = new AbortController();
    const timer = untimed
      ? setTimeout(() => {}, 0)
      : setTimeout(() => {
          controller.abort();
          finish(desk, releasedAtMs, deadlineMs, graceMs, "timeout", [], null, "grace window ended");
        }, graceMs - releasedAtMs);
    adapter.run(packet, controller.signal).then(
      (res) => {
        clearTimeout(timer);
        const t = now();
        if (!untimed && t > graceMs) return finish(desk, releasedAtMs, deadlineMs, graceMs, "timeout", [], res.meta, "returned after the grace window");
        const status: DeskStatus = !res.files.length ? "empty" : !untimed && t > deadlineMs ? "late" : "submitted";
        finish(desk, releasedAtMs, deadlineMs, graceMs, status, res.files, res.meta, null);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (controller.signal.aborted) return; // timeout already recorded
        finish(desk, releasedAtMs, deadlineMs, graceMs, "error", [], null, err instanceof Error ? err.message : String(err));
      },
    );
  };

  const releaseReady = () => {
    for (const desk of desks) {
      if (released.has(desk.id)) continue;
      if (upstreamInSet(desk, selected).every((id) => records.has(id))) release(desk);
    }
  };

  if (!desks.length) throw new Error("no desks selected");
  releaseReady();
  if (!released.size) throw new Error("no desk can start: the selected desks form a cycle");
  await allDone;

  return {
    runId,
    startedAt,
    endedAt: new Date(now()).toISOString(),
    records: desks.map((d) => records.get(d.id)!),
    files,
  };
}
