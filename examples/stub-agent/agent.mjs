// Smoke-test adapter: writes a placeholder for every deliverable. Scores near zero by design.
// schrute run --command "node examples/stub-agent/agent.mjs" --system stub --level 1 --time-scale 0.01
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const packet = JSON.parse(readFileSync(process.env.SCHRUTE_DESK_FILE, "utf8"));
for (const d of packet.desk.deliverables) {
  const path = join(process.env.SCHRUTE_OUT_DIR, d.filename);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `# ${d.filename}\n\n[stub] ${d.description}\n\nUpstream received: ${packet.upstream.map((u) => `${u.deskId} (${u.status})`).join(", ") || "none"}\n`);
}
writeFileSync(join(process.env.SCHRUTE_OUT_DIR, "_meta.json"), JSON.stringify({ costUsd: 0, agents: ["stub"] }));
