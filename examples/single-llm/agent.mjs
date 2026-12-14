// Baseline: one Claude call per desk, no orchestration. Every multi-agent system should beat this.
// ANTHROPIC_API_KEY=... schrute run --command "node examples/single-llm/agent.mjs" --system "single-llm baseline"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const model = process.env.SCHRUTE_BASELINE_MODEL ?? "claude-sonnet-5-5";
const packet = JSON.parse(readFileSync(process.env.SCHRUTE_DESK_FILE, "utf8"));
const upstream = packet.upstream
  .map((u) => `### ${u.deskId} (${u.name}, ${u.title}): ${u.status}\n${u.files.filter((f) => f.encoding === "utf8").map((f) => `--- ${f.filename} ---\n${f.content}`).join("\n\n")}`)
  .join("\n\n");
const prompt = [
  packet.rules, "", `# Brief for ${packet.desk.name}, ${packet.desk.title}`, packet.desk.brief, "",
  "# Deliverables", ...packet.desk.deliverables.map((d) => `- ${d.filename}: ${d.description}`), "",
  "# Upstream work", upstream || "(none)", "",
  'Reply with JSON only: {"files": [{"filename": string, "content": string}]}, one entry per deliverable.',
].join("\n");

const res = await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model, max_tokens: 32000, messages: [{ role: "user", content: prompt }] }),
});
if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
const json = await res.json();
const text = json.content.filter((b) => b.type === "text").map((b) => b.text).join("");
const { files } = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
for (const f of files) {
  const path = join(process.env.SCHRUTE_OUT_DIR, f.filename);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, f.content);
}
writeFileSync(join(process.env.SCHRUTE_OUT_DIR, "_meta.json"), JSON.stringify({
  inputTokens: json.usage?.input_tokens, outputTokens: json.usage?.output_tokens, agents: [model],
}));
