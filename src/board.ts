import { readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJudging, readRun, VERIFICATION_FILE } from "./bundle.js";
import { SELF_GRADED } from "./judges.js";
import { ORCHESTRATION_WEIGHT } from "./orchestration.js";
import { verifyBundle } from "./verify.js";

export interface BoardRow {
  system: string;
  runId: string;
  meanDw: number;
  /** Mission runs: orchestration grade 0-10, and the run score they rank by. */
  orchestration: number | null;
  score: number;
  category: "full" | "lite";
  division: "timed" | "open";
  official: boolean;
  /** Who graded it: the pinned judge's model, or the AI a self-graded run names. */
  gradedBy: string;
  selfGraded: boolean;
  /** A maintainer re-graded a sample with the pinned judge and it held up. */
  verified: boolean;
  desks: number;
  late: number;
  missed: number;
  wallTimeMin: number;
  reportedCostUsd: number | null;
  bundleSha256: string;
  path: string;
}

/** Builds the leaderboard from a folder of bundles laid out as <dir>/<system>/<run-id>/. Bundles that fail verify are left out. */
export async function buildBoard(dir: string, log: (l: string) => void = () => {}): Promise<BoardRow[]> {
  const rows: BoardRow[] = [];
  for (const system of existsSync(dir) ? await readdir(dir) : []) {
    for (const runId of await readdir(join(dir, system)).catch(() => [] as string[])) {
      const path = join(dir, system, runId);
      if (!existsSync(join(path, "run.json"))) continue;
      const report = await verifyBundle(path);
      if (!report.ok || !report.summary) {
        log(`skipping ${system}/${runId}: ${report.problems[0] ?? "not judged"}`);
        continue;
      }
      const run = await readRun(path);
      const s = report.summary;
      const judging = await readJudging(path);
      const selfGraded = judging?.judgeConfigVersion === SELF_GRADED;
      const verification = existsSync(join(path, VERIFICATION_FILE)) ? (JSON.parse(await readFile(join(path, VERIFICATION_FILE), "utf8")) as { pass?: boolean; bundleSha256?: string }) : null;
      rows.push({
        system: run.system, runId, meanDw: s.meanDw, orchestration: report.orchestration, score: report.runScore ?? s.meanDw, category: report.category, division: report.division, official: report.official,
        gradedBy: (judging?.judges ?? []).map((j) => j.model).join(", "), selfGraded,
        verified: Boolean(verification?.pass && verification.bundleSha256 === report.bundleSha256), desks: s.desks,
        late: s.byStatus.late ?? 0, missed: (s.byStatus.timeout ?? 0) + (s.byStatus.empty ?? 0) + (s.byStatus.error ?? 0),
        wallTimeMin: s.wallTimeMin, reportedCostUsd: s.reportedCostUsd, bundleSha256: report.bundleSha256, path: `${system}/${runId}`,
      });
    }
  }
  const rank = (r: BoardRow) => (r.division === "open" ? 4 : 0) + (r.category === "full" ? 0 : 2) + (r.official ? 0 : 1);
  return rows.sort((a, b) => rank(a) - rank(b) || b.score - a.score);
}

function grade(r: BoardRow): string {
  if (r.selfGraded) return `${r.gradedBy} (self-graded${r.verified ? ", ✅ verified" : ""})`;
  return `${r.gradedBy} (${r.official ? "official" : "unofficial"} judge)`;
}

export function boardMarkdown(rows: BoardRow[]): string {
  const table = (title: string, list: BoardRow[]) =>
    list.length
      ? [
          `## ${title}`,
          "",
          "| # | System | Score | Desk work (mean Dw) | Orchestration | Graded by | Late | Missed | Wall time | Cost | Run |",
          "|---|---|---|---|---|---|---|---|---|---|---|",
          ...list.map((r, i) =>
            `| ${i + 1} | ${r.system} | **${r.score}** | ${r.meanDw} | ${r.orchestration ?? "n/a"} | ${grade(r)} | ${r.late} | ${r.missed} | ${r.wallTimeMin} min | ${r.reportedCostUsd != null ? `$${r.reportedCostUsd}` : "n/a"} | [${r.runId}](submissions/${r.path}) |`,
          ),
          "",
        ].join("\n")
      : "";
  return [
    "# Schrute-100 leaderboard",
    "",
    `Score (0-10): for mission runs, ${Math.round((1 - ORCHESTRATION_WEIGHT) * 100)}% mean desk Dw plus ${Math.round(ORCHESTRATION_WEIGHT * 100)}% orchestration grade; for harness runs, mean desk Dw. Missed desks count as zero, late desks at reduced credit. Each row says which AI graded it. Self-graded rows are marked ✅ verified once a maintainer re-grades a sample of desks with the pinned judge and the scores hold up.`,
    "",
    "# Timed division",
    "",
    "Deadlines enforced by the harness clock. Only Timed runs can take the Timed podium.",
    "",
    table("Timed: Full (100 desks)", rows.filter((r) => r.division === "timed" && r.category === "full")),
    table("Timed: Lite (department or level slices)", rows.filter((r) => r.division === "timed" && r.category === "lite")),
    "# Open division",
    "",
    "No deadlines and no time penalty; elapsed time is recorded and shown. Same rubric. Mission runs land here. Open scores are not comparable with Timed scores, and scores from different graders are only roughly comparable.",
    "",
    table("Open: Full (100 desks)", rows.filter((r) => r.division === "open" && r.category === "full")),
    table("Open: Lite (department or level slices)", rows.filter((r) => r.division === "open" && r.category === "lite")),
  ].join("\n");
}

export async function writeBoard(dir: string, outDir: string, log?: (l: string) => void): Promise<BoardRow[]> {
  const rows = await buildBoard(dir, log);
  await writeFile(join(outDir, "leaderboard.json"), `${JSON.stringify(rows, null, 2)}\n`);
  await writeFile(join(outDir, "LEADERBOARD.md"), boardMarkdown(rows));
  return rows;
}
