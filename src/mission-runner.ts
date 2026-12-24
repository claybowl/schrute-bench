/**
 * The timed harness, mission style. The system under test gets the whole job in one handoff and
 * runs its own team; the harness only owns the clock. It opens a local inbox, releases each desk
 * the moment every desk feeding it has been delivered (or has run out of time), and times each
 * delivery against that desk's budget. It never routes work: the system does.
 *
 *   POST <inbox>/desks/<DESK-ID>   {"files": [{"filename","content","encoding"?}], "meta"?: {...}}
 *   POST <inbox>/trace             orchestration trace, JSON lines
 *   GET  <inbox>/status            open desks and their deadlines
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { checkFiles, parseMeta } from "./adapters/types.js";
import { upstreamInSet } from "./desks.js";
import { missionJson, missionMarkdown } from "./mission.js";
import { GRACE_FRACTION, isDelivered, lateCredit } from "./scoring.js";
import type { Desk, DeskMeta, DeskRecord, DeskStatus, SubmittedFile } from "./types.js";

export class InboxError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export interface Inbox {
  /** Where systems deliver over HTTP. */
  url: string;
  deliver(deskId: string, files: SubmittedFile[], meta: DeskMeta | null): { status: DeskStatus; credit: number };
  trace(lines: string): void;
  status(): { open: { deskId: string; deadline: string | null; graceEndsAt: string | null }[]; finished: string[]; waiting: string[] };
  /** For in-process systems (and tests): called when a desk's clock starts. */
  onRelease(cb: (deskId: string) => void): void;
}

export interface Mission {
  json: ReturnType<typeof missionJson>;
  markdown: string;
}

/** The system under test. `start` hands it the mission; it resolves when the system stops (a command exits). */
export interface MissionSystem {
  kind: "command" | "http";
  target: string;
  start(mission: Mission, inbox: Inbox, signal: AbortSignal): Promise<void>;
}

export interface MissionRunOptions {
  runId?: string;
  timeScale?: number;
  untimed?: boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export interface MissionOutcome {
  runId: string;
  startedAt: string;
  endedAt: string;
  records: DeskRecord[];
  files: Map<string, SubmittedFile[]>;
  trace: string;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const MAX_BODY = 24 * 1024 * 1024;

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new InboxError(413, "body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runMission(desks: Desk[], system: MissionSystem, opts: MissionRunOptions = {}): Promise<MissionOutcome> {
  if (!desks.length) throw new Error("no desks selected");
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const timeScale = opts.timeScale ?? 1;
  const untimed = opts.untimed ?? false;
  const runId = opts.runId ?? `${new Date(now()).toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;
  const selected = new Set(desks.map((d) => d.id));
  const byId = new Map(desks.map((d) => [d.id, d]));
  const records = new Map<string, DeskRecord>();
  const files = new Map<string, SubmittedFile[]>();
  const open = new Map<string, { releasedAtMs: number; deadlineMs: number; graceMs: number; timer: NodeJS.Timeout | null }>();
  const listeners: ((id: string) => void)[] = [];
  let traceText = "";
  let stopped: string | null = null;

  let resolveAll!: () => void;
  const allDone = new Promise<void>((r) => (resolveAll = r));

  const finish = (desk: Desk, status: DeskStatus, out: SubmittedFile[], meta: DeskMeta | null, error: string | null) => {
    const o = open.get(desk.id)!;
    if (o.timer) clearTimeout(o.timer);
    open.delete(desk.id);
    const finishedMs = now();
    const credit = isDelivered(status) ? (untimed ? 1 : lateCredit(finishedMs, o.deadlineMs, o.graceMs)) : 0;
    records.set(desk.id, {
      deskId: desk.id, status,
      releasedAt: new Date(o.releasedAtMs).toISOString(),
      deadline: new Date(o.deadlineMs).toISOString(),
      graceEndsAt: new Date(o.graceMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      credit, elapsedMs: finishedMs - o.releasedAtMs,
      files: out.map((f) => ({ filename: f.filename, bytes: f.content.length, sha256: sha256(f.content) })),
      meta, error,
    });
    files.set(desk.id, out);
    log(`${status.padEnd(9)} ${desk.id} (${Math.round((finishedMs - o.releasedAtMs) / 1000)}s, ${out.length} files${status === "late" ? `, ${Math.round(credit * 100)}% credit` : ""})${error ? ` ${error}` : ""}`);
    if (records.size === desks.length) resolveAll();
    else releaseReady();
    return { status, credit };
  };

  const release = (desk: Desk) => {
    const releasedAtMs = now();
    const budgetMs = desk.timeBudgetMin * 60_000 * timeScale;
    // Whole milliseconds, so the ISO timestamps in the bundle recompute the same credit.
    const deadlineMs = Math.round(releasedAtMs + budgetMs);
    const graceMs = Math.round(deadlineMs + budgetMs * GRACE_FRACTION);
    open.set(desk.id, { releasedAtMs, deadlineMs, graceMs, timer: null });
    log(`released  ${desk.id} (budget ${desk.timeBudgetMin} min${timeScale !== 1 ? ` x${timeScale}` : ""})`);
    if (stopped) return finish(desk, "error", [], null, stopped);
    if (!untimed) open.get(desk.id)!.timer = setTimeout(() => open.has(desk.id) && finish(desk, "timeout", [], null, "grace window ended"), graceMs - releasedAtMs);
    for (const cb of listeners) cb(desk.id);
  };

  const releaseReady = () => {
    for (const desk of desks) {
      if (open.has(desk.id) || records.has(desk.id)) continue;
      if (upstreamInSet(desk, selected).every((id) => records.has(id))) release(desk);
    }
  };

  const inbox: Inbox = {
    url: "",
    deliver(deskId, delivered, meta) {
      const desk = byId.get(deskId);
      if (!desk) throw new InboxError(404, `${deskId} is not in this mission`);
      if (records.has(deskId)) throw new InboxError(409, `${deskId} is already ${records.get(deskId)!.status}`);
      if (!open.has(deskId)) {
        const waiting = upstreamInSet(desk, selected).filter((id) => !records.has(id));
        throw new InboxError(409, `${deskId} is not open yet: deliver ${waiting.join(", ")} first`);
      }
      const checked = checkFiles(delivered);
      const o = open.get(deskId)!;
      const t = now();
      if (!untimed && t > o.graceMs) return finish(desk, "timeout", [], meta, "delivered after the grace window");
      return finish(desk, !checked.length ? "empty" : !untimed && t > o.deadlineMs ? "late" : "submitted", checked, meta, null);
    },
    trace(lines) {
      traceText += lines.endsWith("\n") || !lines ? lines : `${lines}\n`;
    },
    status() {
      return {
        open: [...open.entries()].map(([deskId, o]) => ({ deskId, deadline: untimed ? null : new Date(o.deadlineMs).toISOString(), graceEndsAt: untimed ? null : new Date(o.graceMs).toISOString() })),
        finished: [...records.keys()],
        waiting: desks.map((d) => d.id).filter((id) => !open.has(id) && !records.has(id)),
      };
    },
    onRelease(cb) {
      listeners.push(cb);
    },
  };

  const reply = (res: ServerResponse, code: number, value: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "GET" && path === "/status") return reply(res, 200, inbox.status());
      if (req.method === "POST" && path === "/trace") {
        inbox.trace(await body(req));
        return reply(res, 200, { ok: true });
      }
      const m = /^\/desks\/([^/]+)$/.exec(path);
      if (req.method === "POST" && m) {
        let json: { files?: unknown; meta?: unknown };
        try {
          json = JSON.parse(await body(req)) as typeof json;
        } catch {
          throw new InboxError(400, "body must be JSON");
        }
        if (!Array.isArray(json.files)) throw new InboxError(400, "body needs a files array");
        const delivered: SubmittedFile[] = json.files.map((f: any) => {
          if (typeof f?.filename !== "string" || typeof f?.content !== "string") throw new InboxError(400, "each file needs filename and content strings");
          return { filename: f.filename, content: Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8") };
        });
        return reply(res, 200, inbox.deliver(decodeURIComponent(m[1]!), delivered, parseMeta(json.meta)));
      }
      reply(res, 404, { error: "not found" });
    } catch (e) {
      reply(res, e instanceof InboxError ? e.code : 400, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  await new Promise<void>((r) => server.listen(Number(process.env.SCHRUTE_INBOX_PORT ?? 0), "127.0.0.1", r));
  inbox.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const mission: Mission = { json: missionJson(runId, desks, "inbox", inbox.url), markdown: missionMarkdown(runId, desks, "inbox", inbox.url) };
  const startedAt = new Date(now()).toISOString();
  const controller = new AbortController();
  log(`mission   ${desks.length} desks handed to ${system.kind} ${system.target}; inbox ${inbox.url}`);

  const stop = (why: string) => {
    if (stopped || records.size === desks.length) return;
    stopped = why;
    log(`stopped   ${why}`);
    for (const id of [...open.keys()]) if (open.has(id)) finish(byId.get(id)!, "error", [], null, why);
  };
  // Hand over first, then start the clocks of the desks that can begin right away.
  system.start(mission, inbox, controller.signal).then(
    () => stop("the system stopped before delivering"),
    (e: unknown) => stop(`the system failed: ${e instanceof Error ? e.message : String(e)}`),
  );
  releaseReady();
  if (!open.size && records.size < desks.length) {
    controller.abort();
    server.close();
    throw new Error("no desk can start: the selected desks form a cycle");
  }
  await allDone;
  controller.abort();
  const closed = new Promise<void>((r) => server.close(() => r()));
  server.closeAllConnections?.();
  await closed;

  return { runId, startedAt, endedAt: new Date(now()).toISOString(), records: desks.map((d) => records.get(d.id)!), files, trace: traceText };
}
