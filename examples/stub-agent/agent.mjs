// Smoke-test "team": one stub agent per desk, managed by a stub orchestrator. Writes placeholders, so it
// scores near zero on desk work, but it shows the whole mission protocol: read the mission once, run desks
// in dependency order, deliver each to the inbox, and post the trace.
// schrute run --command "node examples/stub-agent/agent.mjs" --system stub --dept ENG --time-scale 0.01
import { readFileSync } from "node:fs";

const mission = JSON.parse(readFileSync(process.env.SCHRUTE_MISSION_FILE, "utf8"));
const inbox = process.env.SCHRUTE_INBOX_URL;
const post = (path, body) => fetch(`${inbox}${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
const trace = (events) => post("/trace", events.map((e) => JSON.stringify({ ts: new Date().toISOString(), ...e })).join("\n"));
const agentFor = (desk) => `stub-${desk.id.toLowerCase()}`;
const managerFor = (desk) => `stub-${desk.dept.toLowerCase()}-manager`;

const done = new Set();
const pending = new Set(mission.desks.map((d) => d.id));
while (pending.size) {
  const ready = mission.desks.filter((d) => pending.has(d.id) && d.upstream.every((u) => done.has(u)));
  if (!ready.length) throw new Error("no desk is ready: the mission graph has a cycle");
  await Promise.all(ready.map(async (desk) => {
    await trace([
      { type: "assign", desk: desk.id, agent: agentFor(desk), from: managerFor(desk) },
      ...desk.upstream.map((u) => ({ type: "handoff", fromDesk: u, desk: desk.id, agent: agentFor(desk) })),
      { type: "start", desk: desk.id, agent: agentFor(desk) },
    ]);
    const files = desk.deliverables.map((d) => ({ filename: d.filename, content: `# ${d.filename}\n\n[stub] ${d.description}\n\nUsed: ${desk.upstream.join(", ") || "the brief"}\n` }));
    await trace([{ type: "finish", desk: desk.id, agent: agentFor(desk) }]);
    const res = await post(`/desks/${encodeURIComponent(desk.id)}`, { files, meta: { costUsd: 0, agents: [agentFor(desk)] } });
    if (!res.ok) throw new Error(`${desk.id}: ${res.status} ${await res.text()}`);
    pending.delete(desk.id);
    done.add(desk.id);
  }));
}
