// Skeleton HTTP adapter. Replace handleDesk() with a call into your orchestration system.
// node examples/http-agent/server.mjs   then   schrute run --http http://localhost:8787/desk --system my-system
import { createServer } from "node:http";

async function handleDesk(packet) {
  // packet.desk has the brief and deliverables; packet.upstream has upstream desks' files;
  // packet.deadline is when the harness stops waiting.
  return {
    files: packet.desk.deliverables.map((d) => ({ filename: d.filename, content: `# ${d.filename}\n\nTODO: ${d.description}\n` })),
    meta: { costUsd: 0, agents: ["example"] },
  };
}

createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    const result = await handleDesk(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (err) {
    res.writeHead(500).end(String(err));
  }
}).listen(Number(process.env.PORT ?? 8787), () => console.log(`listening on :${process.env.PORT ?? 8787}`));
