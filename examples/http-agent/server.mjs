// Skeleton HTTP system. The harness POSTs the whole mission here once; answer 202 right away, then run
// your team and deliver each desk to the inbox as it finishes. Replace runMission() with your orchestrator.
// node examples/http-agent/server.mjs   then   schrute run --http http://localhost:8787/mission --system my-system
import { createServer } from "node:http";

async function runMission(mission) {
  const inbox = mission.output.inbox;
  // Your orchestrator goes here: staff mission.desks with agents, run them in the order of desk.upstream,
  // hand files along, and for each finished desk:
  //   POST `${inbox}/desks/${desk.id}`  {"files": [{"filename", "content"}], "meta": {...}}
  //   POST `${inbox}/trace`             JSON lines: assign / start / handoff / review / finish / message
  // GET `${inbox}/status` shows which desks are open and their deadlines.
  console.log(`mission ${mission.runId}: ${mission.desks.length} desks, inbox ${inbox}`);
}

createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const mission = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.writeHead(202).end();
  runMission(mission).catch((err) => console.error(err));
}).listen(Number(process.env.PORT ?? 8787), () => console.log(`listening on :${process.env.PORT ?? 8787}`));
