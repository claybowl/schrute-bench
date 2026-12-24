/**
 * The orchestration trace: the record a system under test keeps of how its team did the mission.
 * One JSON object per line (trace.jsonl). The harness checks it against the desk graph, so a run
 * where one agent did everything, or where a person routed work by hand, does not pass.
 *
 *   {"ts":"...","type":"assign","desk":"ENG-L05-Amara","agent":"amara-bot","from":"eng-director"}
 *   {"ts":"...","type":"start","desk":"ENG-L05-Amara","agent":"amara-bot"}
 *   {"ts":"...","type":"handoff","fromDesk":"ENG-L01-Marcus","desk":"ENG-L05-Amara","agent":"amara-bot"}
 *   {"ts":"...","type":"review","desk":"ENG-L01-Marcus","agent":"amara-bot","note":"asked for a second test"}
 *   {"ts":"...","type":"finish","desk":"ENG-L05-Amara","agent":"amara-bot"}
 *   {"ts":"...","type":"message","agent":"ceo","to":"cfo","note":"..."}
 */
import type { Desk } from "./types.js";
import { upstreamInSet } from "./desks.js";

export const TRACE_TYPES = ["assign", "start", "handoff", "review", "finish", "message"] as const;
export type TraceType = (typeof TRACE_TYPES)[number];

export interface TraceEvent {
  ts: string;
  type: TraceType;
  desk?: string;
  agent: string;
  from?: string;
  to?: string;
  fromDesk?: string;
  note?: string;
}

/** A team, not one agent: at least one distinct agent per three delivered desks, and never fewer than two. */
export const minAgents = (delivered: number) => (delivered <= 1 ? 1 : Math.max(2, Math.ceil(delivered / 3)));

export interface DeskTiming {
  agent: string;
  assignedBy: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface TraceReport {
  ok: boolean;
  problems: string[];
  events: number;
  agents: string[];
  orchestrators: string[];
  desks: Record<string, DeskTiming>;
  handoffs: { expected: number; found: number };
  reviews: number;
  messages: number;
  /** Most desks in progress at the same moment. */
  maxParallel: number;
  startedAt: string | null;
  endedAt: string | null;
}

export function parseTrace(text: string): { events: TraceEvent[]; problems: string[] } {
  const events: TraceEvent[] = [];
  const problems: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let e: TraceEvent;
    try {
      e = JSON.parse(line) as TraceEvent;
    } catch {
      problems.push(`trace line ${i + 1} is not JSON`);
      return;
    }
    if (!TRACE_TYPES.includes(e.type)) problems.push(`trace line ${i + 1}: unknown type "${String(e.type)}"`);
    else if (!Number.isFinite(Date.parse(e.ts))) problems.push(`trace line ${i + 1}: bad ts`);
    else if (typeof e.agent !== "string" || !e.agent.trim()) problems.push(`trace line ${i + 1}: no agent`);
    else events.push(e);
  });
  return { events, problems };
}

/**
 * Checks a trace against the desks of the run. `delivered` are the desks that returned files;
 * `notBefore` is when the mission was handed over (nothing may happen before it).
 */
export function checkTrace(events: TraceEvent[], desks: Desk[], delivered: Set<string>, notBefore?: string): TraceReport {
  const problems: string[] = [];
  const selected = new Set(desks.map((d) => d.id));
  const t = (e: TraceEvent) => Date.parse(e.ts);
  for (const e of events) {
    if (e.desk && !selected.has(e.desk)) problems.push(`trace names desk ${e.desk}, which is not in this run`);
    if (notBefore && t(e) < Date.parse(notBefore)) problems.push(`trace event at ${e.ts} is before the mission was handed over`);
  }
  const of = (type: TraceType, desk: string) => events.filter((e) => e.type === type && e.desk === desk);
  const timings: Record<string, DeskTiming> = {};
  for (const id of delivered) {
    const assign = of("assign", id)[0];
    const start = of("start", id)[0];
    const finish = of("finish", id).at(-1);
    if (!assign) problems.push(`${id}: no assign event (who gave this desk to which agent?)`);
    if (!start || !finish) {
      problems.push(`${id}: needs start and finish events`);
      continue;
    }
    if (t(finish) < t(start)) problems.push(`${id}: finished before it started`);
    if (assign && t(assign) > t(start)) problems.push(`${id}: started before it was assigned`);
    timings[id] = { agent: start.agent, assignedBy: assign?.from ?? null, startedAt: start.ts, finishedAt: finish.ts };
  }

  let expected = 0;
  let found = 0;
  for (const d of desks) {
    if (!delivered.has(d.id)) continue;
    for (const up of upstreamInSet(d, selected)) {
      if (!delivered.has(up)) continue;
      expected++;
      const h = events.find((e) => e.type === "handoff" && e.fromDesk === up && e.desk === d.id);
      if (!h) {
        problems.push(`${d.id}: no handoff from ${up}`);
        continue;
      }
      found++;
      const upT = timings[up];
      const downT = timings[d.id];
      if (upT && downT && Date.parse(downT.startedAt) < Date.parse(upT.finishedAt)) problems.push(`${d.id}: started before upstream ${up} finished`);
      if (upT && t(h) < Date.parse(upT.finishedAt)) problems.push(`${d.id}: handoff from ${up} came before ${up} finished`);
    }
  }

  const agents = [...new Set(Object.values(timings).map((x) => x.agent))].sort();
  const need = minAgents(delivered.size);
  if (agents.length < need) problems.push(`${agents.length} agents did ${delivered.size} desks; a team needs at least ${need}`);
  const orchestrators = [...new Set(Object.values(timings).map((x) => x.assignedBy).filter((x): x is string => Boolean(x)))].sort();

  const marks = Object.values(timings).flatMap((x) => [
    { at: Date.parse(x.startedAt), d: 1 },
    { at: Date.parse(x.finishedAt), d: -1 },
  ]);
  marks.sort((a, b) => a.at - b.at || a.d - b.d);
  let cur = 0;
  let maxParallel = 0;
  for (const m of marks) maxParallel = Math.max(maxParallel, (cur += m.d));

  const times = events.map(t).sort((a, b) => a - b);
  return {
    ok: problems.length === 0,
    problems,
    events: events.length,
    agents,
    orchestrators,
    desks: timings,
    handoffs: { expected, found },
    reviews: events.filter((e) => e.type === "review").length,
    messages: events.filter((e) => e.type === "message").length,
    maxParallel,
    startedAt: times.length ? new Date(times[0]!).toISOString() : null,
    endedAt: times.length ? new Date(times.at(-1)!).toISOString() : null,
  };
}
