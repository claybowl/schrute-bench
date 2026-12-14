// Regenerates docs/desks.json from desks/ so the GitHub Pages guide never drifts from the dataset.
// Run from the repo root: node scripts/build-site.mjs
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
const keys = ["id","dept","level","title","name","timeBudgetMin","brief","deliverables","citations","upstreamDeskIds","downstreamDeskIds","rubric"];
const out = [];
for (const dir of readdirSync("desks").sort()) {
  if (!statSync(join("desks", dir)).isDirectory()) continue;
  for (const f of readdirSync(join("desks", dir)).filter((f) => /^L\d+\.json$/.test(f)).sort()) {
    const d = JSON.parse(readFileSync(join("desks", dir, f), "utf8"));
    out.push(Object.fromEntries(keys.map((k) => [k, d[k]])));
  }
}
writeFileSync("docs/desks.json", JSON.stringify(out));
console.log(`docs/desks.json: ${out.length} desks`);
