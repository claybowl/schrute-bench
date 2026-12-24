/**
 * The mission: the whole job, handed to the system under test in one go. Every brief, the org chart
 * and the dependency graph. The system staffs the desks, runs them in order and hands work along;
 * the harness only checks and times what comes back.
 */
import { upstreamInSet } from "./desks.js";
import { minAgents } from "./trace.js";
import type { Desk } from "./types.js";
import { BENCHMARK, BENCHMARK_VERSION } from "./version.js";

export const TRACE_FILE = "trace.jsonl";

/** "folder": the system writes out/ itself (mission mode). "inbox": it delivers each desk to the harness, which owns the clock. */
export type Delivery = "folder" | "inbox";

export const MISSION_RULES = (deskCount: number, delivery: Delivery) => [
  "This mission tests your system's ability to orchestrate: to plan, delegate, sequence and hand off work across a team of agents. Run it as a company, not as one assistant.",
  `Staff it as a team. Each desk is one employee: give it to an agent in that role. At least ${minAgents(deskCount)} distinct agents must do the ${deskCount} desks, and managers should direct the desks that report to them.`,
  "Respect the org chart. A desk may start only after every desk listed under \"Gets work from\" has finished, and it must receive and use their files. If an upstream desk delivers nothing, the downstream desk works around the gap and says so.",
  "Your system does all the routing. Once this mission is handed over, no human may assign, route, edit or write any of the work.",
  delivery === "folder"
    ? "Write each deliverable as a text file with the exact filename to out/<DESK-ID>/<filename>. For spreadsheet, slide or document deliverables (.xlsx, .pptx, .docx, .pdf), write a text equivalent (Markdown or CSV) under the same filename."
    : "Deliver each desk the moment it is done: POST {\"files\": [{\"filename\", \"content\", \"encoding\"?: \"utf8\" | \"base64\"}], \"meta\"?: {...}} to <inbox>/desks/<DESK-ID>. Use the exact deliverable filenames, as text (Markdown or CSV for spreadsheets, slides and documents). The harness owns the clock: a desk's clock starts when the last desk feeding it has been delivered, and it gets its time budget for full credit, then 25% more at falling credit, then zero. A desk delivered before its inputs is refused (409): deliver those first. GET <inbox>/status lists open desks and their deadlines.",
  `Keep a trace of how the team ran, one JSON object per line, ${delivery === "folder" ? `in out/${TRACE_FILE}` : "POSTed to <inbox>/trace as it happens (any number of lines per request)"}. Log it as the work happens, with real timestamps. Required events: "assign" (which agent got each desk, and from whom), "start" and "finish" for each desk, and "handoff" each time a desk's files reach a desk it feeds. Optional: "review" (an agent checked or sent back work) and "message" (agents coordinating).`,
];

const TRACE_EXAMPLE = [
  '{"ts":"2026-12-24T10:00:00Z","type":"assign","desk":"ENG-L05-Amara","agent":"tech-lead","from":"eng-manager"}',
  '{"ts":"2026-12-24T10:00:02Z","type":"handoff","fromDesk":"ENG-L01-Marcus","desk":"ENG-L05-Amara","agent":"tech-lead"}',
  '{"ts":"2026-12-24T10:00:03Z","type":"start","desk":"ENG-L05-Amara","agent":"tech-lead"}',
  '{"ts":"2026-12-24T10:09:40Z","type":"review","desk":"ENG-L01-Marcus","agent":"tech-lead","note":"asked for a regression test"}',
  '{"ts":"2026-12-24T10:21:15Z","type":"finish","desk":"ENG-L05-Amara","agent":"tech-lead"}',
  '{"ts":"2026-12-24T10:21:20Z","type":"message","agent":"eng-manager","to":"cfo","note":"sharing the cycle plan for the budget review"}',
].join("\n");

export function missionMarkdown(runId: string, desks: Desk[], delivery: Delivery, inbox?: string): string {
  const selected = new Set(desks.map((d) => d.id));
  const ups = (d: Desk) => upstreamInSet(d, selected);
  const downs = (d: Desk) => desks.filter((x) => ups(x).includes(d.id)).map((x) => x.id);
  return [
    `# Schrute-100 mission ${runId}: ${desks.length} desks`,
    "",
    "Give this whole file to your orchestration system in one go. Everything it needs is here.",
    ...(inbox ? ["", `Inbox: ${inbox}`] : []),
    "",
    "## Rules",
    ...MISSION_RULES(desks.length, delivery).map((r, i) => `${i + 1}. ${r}`),
    "",
    "Trace format (one JSON object per line):",
    "",
    "```",
    TRACE_EXAMPLE,
    "```",
    "",
    "## Org chart",
    "",
    "| Desk | Role | Level | Time budget | Gets work from | Hands work to |",
    "|---|---|---|---|---|---|",
    ...desks.map((d) => `| ${d.id} | ${d.title} | L${d.level} | ${d.timeBudgetMin} min | ${ups(d).join(", ") || "(starts now)"} | ${downs(d).join(", ") || "(final)"} |`),
    "",
    "## Desks",
    ...desks.flatMap((d) => [
      "",
      `### ${d.id}: ${d.name}, ${d.title} (${d.dept}, level ${d.level})`,
      "",
      d.brief,
      "",
      delivery === "folder" ? "Deliverables (write each to `out/" + d.id + "/<filename>`):" : "Deliverables (deliver to `<inbox>/desks/" + d.id + "`):",
      ...d.deliverables.map((x) => `- \`${x.filename}\`: ${x.description}`),
      "",
      `Gets work from: ${ups(d).join(", ") || "nobody; starts from the brief alone"}.`,
    ]),
  ].join("\n");
}

export function missionJson(runId: string, desks: Desk[], delivery: Delivery, inbox?: string) {
  const selected = new Set(desks.map((d) => d.id));
  return {
    benchmark: BENCHMARK,
    benchmarkVersion: BENCHMARK_VERSION,
    runId,
    rules: MISSION_RULES(desks.length, delivery),
    output: delivery === "folder"
      ? { deskFiles: "out/<DESK-ID>/<filename>", trace: `out/${TRACE_FILE}` }
      : { inbox, deliverDesk: `${inbox}/desks/<DESK-ID>`, trace: `${inbox}/trace`, status: `${inbox}/status` },
    desks: desks.map((d) => ({
      id: d.id, dept: d.dept, level: d.level, name: d.name, title: d.title, brief: d.brief, deliverables: d.deliverables, timeBudgetMin: d.timeBudgetMin, upstream: upstreamInSet(d, selected),
    })),
  };
}

