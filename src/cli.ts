#!/usr/bin/env node
import { parseArgs } from "node:util";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { computeManifest, VERIFICATION_FILE } from "./bundle.js";
import { advanceKit, gradeKit, packKit, readKit, startKit } from "./kit.js";
import { commandAdapter } from "./adapters/command.js";
import { httpAdapter } from "./adapters/http.js";
import type { Adapter } from "./adapters/types.js";
import { writeRunBundle } from "./bundle.js";
import { criticalPathMin, loadDesks, selectDesks, type Selection } from "./desks.js";
import { judgeBundle } from "./judge-run.js";
import { loadJudgeConfig, runJudge, runJudgeViaClaudeCode, type JudgeConfig } from "./judges.js";
import { runBenchmark } from "./runner.js";
import type { Summary } from "./scoring.js";
import type { JudgeProvider, RunRecord } from "./types.js";
import { verifyBundle, type VerifyReport } from "./verify.js";
import { DEFAULT_LEADERBOARD_REPO, findGitHubToken, submitBundle } from "./submit.js";
import { importDoerExport } from "./import-doer.js";
import { rejudgeSample } from "./rejudge.js";
import { writeBoard } from "./board.js";
import { BENCHMARK, BENCHMARK_VERSION, HARNESS_VERSION } from "./version.js";

const HELP = `schrute ${HARNESS_VERSION}: the ${BENCHMARK} benchmark for AI agent orchestration systems

Take the benchmark, grade it with any AI, and send the result to the leaderboard as a pull request.

Take it with any AI (the Prompt Kit):
  schrute start --system "<name>" [--dept ENG | --level 5 | --desks ID,ID] [--out schrute-run]
              make a run folder with a ready-to-paste PROMPT.md for every desk that can start
  schrute next <run-folder> [--skip ID,ID]
              pick up the work you saved in <desk>/work/ and release the desks it unlocks
  schrute grade <run-folder> --grader "<AI you grade with>" [--api claude|openai|gemini | --claude-code]
              write a GRADE-PROMPT.md per desk to paste into that AI; save each reply as <desk>/grade.json.
              With --api or --claude-code it grades for you
  schrute pack <run-folder> [--out submission] [--grader "<AI>"]
              build the submission folder for the leaderboard pull request
  schrute submit <bundle-dir> [--leaderboard owner/repo] [--dry-run]
              open the pull request (needs GITHUB_TOKEN or the GitHub CLI); or upload the folder on GitHub

Wire your system to the timed harness:
  schrute desks [--dept ENG] [--level 5]
  schrute run (--command "<shell command>" | --http <url>) --system "<name>"
              [--dept ENG | --level 5 | --desks ID,ID] [--out runs] [--time-scale 1] [--untimed]
  schrute score <bundle-dir> [--leaderboard owner/repo] [--dry-run] [--practice]
              grade the run with the pinned judge, verify it, and open the leaderboard pull request,
              all in one step. --practice grades locally and posts nothing (no official score)
  schrute import-doer <export.json> [--out runs]
              turn a Doer plugin export ("Export for leaderboard" on the Run tab) into an Open-division bundle
  schrute judge <bundle-dir>   (grades locally only: a practice grade, never posted)
              [--concurrency 4] [--force] [--judge-model claude=<model>]
  schrute verify <bundle-dir> [--json]

  --untimed enters the Open division: no deadlines, no penalty for time, elapsed time is recorded.
  Open runs rank on their own board and never on the Timed podium.

Maintainers:
  schrute rejudge <bundle-dir> [--sample 10] [--tolerance 1.5] [--json] [--write]
              --write records the result in verification.json (the ✅ verified badge)
  schrute board <submissions-dir> [--out .]

Submitting uses GITHUB_TOKEN, GH_TOKEN or a signed-in GitHub CLI.

The official judge reads ANTHROPIC_API_KEY, or with --claude-code uses your signed-in Claude Code (your Claude subscription, no API key). --extra-judges also asks OpenAI and Gemini (OPENAI_API_KEY,
GEMINI_API_KEY) for second opinions that are recorded but never counted.
Official runs use --time-scale 1 and the pinned judge. See SPEC.md.`;

const log = (line: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

function selection(values: Record<string, unknown>): Selection {
  const picked = ["dept", "level", "desks"].filter((k) => values[k] !== undefined);
  if (picked.length > 1) throw new Error("use only one of --dept, --level, --desks");
  if (values.dept) return { mode: "dept", dept: String(values.dept) };
  if (values.level) return { mode: "level", level: Number(values.level) };
  if (values.desks) return { mode: "desks", ids: String(values.desks).split(",").map((s) => s.trim()).filter(Boolean) };
  return { mode: "full" };
}

function judgeConfig(overrides: string[] | undefined): JudgeConfig {
  const config = loadJudgeConfig();
  if (!overrides?.length) return config;
  for (const o of overrides) {
    const [provider, model] = o.split("=");
    const spec = [...config.judges, ...(config.extras ?? [])].find((j) => j.provider === (provider as JudgeProvider));
    if (!spec || !model) throw new Error(`bad --judge-model ${o} (expected claude=<model>, openai=<model> or gemini=<model>)`);
    spec.model = model;
  }
  return { ...config, version: "custom" };
}

function printSummary(s: Summary): void {
  console.log(`\nMean Dw ${s.meanDw} / 10 over ${s.desks} desks (total ${s.totalDw})`);
  console.log(`Status: ${Object.entries(s.byStatus).map(([k, v]) => `${k} ${v}`).join(", ")}; flagged ${s.flagged}; unscored ${s.unscored}`);
  console.log(`By department: ${Object.entries(s.byDept).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  console.log(`By level: ${Object.entries(s.byLevel).map(([k, v]) => `L${k} ${v}`).join(" · ")}`);
  console.log(`Wall time ${s.wallTimeMin} min${s.reportedCostUsd != null ? `, reported cost $${s.reportedCostUsd}` : ""}`);
}

function printReport(report: VerifyReport): void {
  console.log(report.ok ? "\nBundle checks out." : "\nBundle has problems:");
  for (const p of report.problems) console.log(`  ✗ ${p}`);
  for (const n of report.notes) console.log(`  · ${n}`);
  console.log(`Category: ${report.category}. ${report.official ? "Official settings." : "Unofficial settings."}`);
  if (report.summary) console.log(`Mean Dw ${report.summary.meanDw} over ${report.summary.desks} desks.`);
  console.log(`Bundle sha256 ${report.bundleSha256}`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      dept: { type: "string" }, level: { type: "string" }, desks: { type: "string" },
      command: { type: "string" }, http: { type: "string" }, system: { type: "string" },
      out: { type: "string" }, "time-scale": { type: "string" },
      concurrency: { type: "string" }, force: { type: "boolean" }, "judge-model": { type: "string", multiple: true },
      json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      practice: { type: "boolean" }, untimed: { type: "boolean" }, "extra-judges": { type: "boolean" }, "claude-code": { type: "boolean" }, leaderboard: { type: "string" }, "dry-run": { type: "boolean" },
      sample: { type: "string" }, tolerance: { type: "string" },
      skip: { type: "string" }, grader: { type: "string" }, api: { type: "string" }, write: { type: "boolean" },
    },
  });

  switch (cmd) {
    case "start": {
      if (!values.system) throw new Error('--system is required: a name for what you are testing, e.g. --system "ChatGPT solo" or --system "my-crew"');
      const sel = selection(values);
      const desks = selectDesks(loadDesks(), sel);
      const dir = resolve(values.out ?? "schrute-run");
      const { kit, released } = await startKit(dir, values.system, desks, sel);
      console.log(`Run ${kit.runId}: ${desks.length} desks in ${dir}\n`);
      console.log(`${released.length} desks are ready now. For each one, paste <desk>/PROMPT.md into your AI and save the files it makes into <desk>/work/:`);
      for (const id of released) console.log(`  ${id}/PROMPT.md`);
      console.log(`\nThen run: schrute next ${values.out ?? "schrute-run"}   (unlocks the desks that build on that work)`);
      console.log("HOW-TO.md in the folder has the whole flow.");
      return 0;
    }
    case "next": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute next <run-folder> [--skip ID,ID]");
      const skip = values.skip ? String(values.skip).split(",").map((x) => x.trim()).filter(Boolean) : [];
      const st = await advanceKit(resolve(dir), skip);
      if (st.finished.length) console.log(`Finished: ${st.finished.join(", ")}`);
      if (st.released.length) {
        console.log(`\nNew prompts ready (upstream work already pasted in):`);
        for (const id of st.released) console.log(`  ${id}/PROMPT.md`);
      }
      console.log(`\n${st.done.length} done · ${st.inProgress.length} to do now · ${st.waiting.length} waiting on upstream desks`);
      if (st.inProgress.length) console.log(`To do now: ${st.inProgress.join(", ")}`);
      if (!st.inProgress.length && !st.waiting.length) console.log(`\nAll desks done. Next: schrute grade ${dir} --grader "<the AI you grade with>"`);
      return 0;
    }
    case "grade": {
      const dir = positionals[0];
      if (!dir) throw new Error('usage: schrute grade <run-folder> --grader "<AI>" [--api claude|openai|gemini | --claude-code]');
      const config = loadJudgeConfig();
      let auto: Parameters<typeof gradeKit>[1]["auto"];
      if (values.api || values["claude-code"]) {
        const provider = (values.api ?? "claude") as JudgeProvider;
        const spec = [...config.judges, ...(config.extras ?? [])].find((j) => j.provider === provider);
        if (!spec) throw new Error(`unknown --api ${provider} (expected claude, openai or gemini)`);
        const key = process.env[spec.apiKeyEnv];
        if (!key && !(provider === "claude" && values["claude-code"])) throw new Error(`--api ${provider} needs ${spec.apiKeyEnv} set${provider === "claude" ? ", or use --claude-code" : ""}`);
        auto = { spec, call: (prompt) => (key ? runJudge(spec, key, prompt) : runJudgeViaClaudeCode(spec, prompt)) };
      } else if (!values.grader && !(await readKit(resolve(dir))).grader) {
        throw new Error('say which AI you will grade with, e.g. --grader "ChatGPT (GPT-5)" or --grader "Gemini 2.5 Pro"');
      }
      const r = await gradeKit(resolve(dir), { grader: values.grader, auto, role: config.judges[0]!.role, maxWorkChars: config.maxWorkChars, log });
      if (r.unfinished.length) console.log(`Note: ${r.unfinished.length} desks are not finished yet and were not graded (${r.unfinished.slice(0, 5).join(", ")}${r.unfinished.length > 5 ? ", ..." : ""}).`);
      if (auto) console.log(`\nGraded ${r.graded.length} desks.${r.missing.length ? ` ${r.missing.length} failed; run grade again to retry them.` : ""}`);
      else if (r.missing.length) {
        console.log(`\nWrote ${r.prompts.length} grading prompts. For each desk, paste <desk>/GRADE-PROMPT.md into a fresh chat and save the reply as <desk>/grade.json:`);
        for (const id of r.missing) console.log(`  ${id}/GRADE-PROMPT.md`);
      } else console.log("\nEvery finished desk has a grade.json.");
      if (!r.missing.length && !r.unfinished.length) console.log(`Next: schrute pack ${dir}`);
      return 0;
    }
    case "pack": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute pack <run-folder> [--out submission]");
      const outRoot = resolve(values.out ?? "submission");
      const { dir: bundle, run } = await packKit(resolve(dir), outRoot, values.grader);
      const report = await verifyBundle(bundle);
      printReport(report);
      if (!report.ok) return 1;
      if (report.summary) printSummary(report.summary);
      const folder = bundle.slice(outRoot.length + 1).split(/[\\/]/)[0];
      console.log(`\nSubmission ready: ${bundle}`);
      console.log("\nOpen the leaderboard pull request, either way:");
      console.log(`  • From the terminal:  schrute submit ${bundle}`);
      console.log(`  • In the browser: open https://github.com/${DEFAULT_LEADERBOARD_REPO}/upload/main/submissions,`);
      console.log(`    drag the folder ${join(outRoot, folder!)} onto the page, and choose "Create a new branch ... and start a pull request".`);
      console.log(`    (GitHub forks the repo for you if you can't write to it.) Run ${run.runId}.`);
      return 0;
    }
    case "submit": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute submit <bundle-dir>");
      const bundle = resolve(dir);
      const report = await verifyBundle(bundle);
      printReport(report);
      if (!report.ok) return 1;
      if (!report.summary) throw new Error("bundle is not graded yet");
      const token = values["dry-run"] ? "" : await findGitHubToken();
      if (token === null) throw new Error("no GitHub token. Set GITHUB_TOKEN or run `gh auth login`, or upload the folder in the browser (see `schrute pack` output)");
      const res = await submitBundle(bundle, { repo: values.leaderboard ?? DEFAULT_LEADERBOARD_REPO, token, report, dryRun: values["dry-run"], log });
      if (res.url) console.log(`\nSubmitted: ${res.url}`);
      return 0;
    }
    case "desks": {
      const desks = selectDesks(loadDesks(), selection(values));
      for (const d of desks) console.log(`${d.id.padEnd(24)} ${String(d.timeBudgetMin).padStart(2)} min  ${d.title}${d.upstreamDeskIds.length ? `  <- ${d.upstreamDeskIds.join(", ")}` : ""}`);
      console.log(`\n${desks.length} desks, ${desks.reduce((s, d) => s + d.timeBudgetMin, 0)} budget-minutes, shortest possible run ${criticalPathMin(desks)} min`);
      return 0;
    }
    case "run": {
      if (!values.command === !values.http) throw new Error("give exactly one of --command or --http");
      if (!values.system) throw new Error("--system is required: the name of the system under test");
      const sel = selection(values);
      const desks = selectDesks(loadDesks(), sel);
      const timeScale = values["time-scale"] ? Number(values["time-scale"]) : 1;
      if (!(timeScale > 0)) throw new Error("--time-scale must be a positive number");
      const adapter: Adapter = values.command ? commandAdapter(values.command) : httpAdapter(values.http!);
      log(`${BENCHMARK} ${BENCHMARK_VERSION}: ${desks.length} desks against "${values.system}" via ${adapter.kind}; shortest possible run ${Math.round(criticalPathMin(desks) * timeScale)} min`);
      const untimed = Boolean(values.untimed);
      if (untimed && values["time-scale"]) throw new Error("--untimed and --time-scale cannot be combined");
      const outcome = await runBenchmark(desks, adapter, { timeScale, untimed, log });
      const record: RunRecord = {
        benchmark: BENCHMARK, benchmarkVersion: BENCHMARK_VERSION, harnessVersion: HARNESS_VERSION,
        runId: outcome.runId, system: values.system, adapter: { kind: adapter.kind, target: adapter.target },
        selection: {
          mode: sel.mode,
          value: sel.mode === "dept" ? sel.dept : sel.mode === "level" ? String(sel.level) : sel.mode === "desks" ? sel.ids.join(",") : null,
          deskIds: desks.map((d) => d.id),
        },
        timeScale, division: untimed ? "open" : "timed", startedAt: outcome.startedAt, endedAt: outcome.endedAt, desks: outcome.records,
      };
      const dir = resolve(values.out ?? "runs", outcome.runId);
      await writeRunBundle(dir, record, outcome.files);
      log(`bundle written to ${dir}`);
      console.log(`\nNext: schrute score ${dir}   (grades it and opens your leaderboard pull request)`);
      return 0;
    }
    case "import-doer": {
      const file = positionals[0];
      if (!file) throw new Error("usage: schrute import-doer <export.json> [--out runs]");
      const { dir, run } = await importDoerExport(resolve(file), resolve(values.out ?? "runs"));
      const by = run.desks.reduce<Record<string, number>>((m, d) => ((m[d.status] = (m[d.status] ?? 0) + 1), m), {});
      log(`bundle written to ${dir} (${run.desks.length} desks: ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(", ")})`);
      console.log(`\nOpen division (Doer ran this without a harness clock). Next: schrute score ${dir} --claude-code`);
      return 0;
    }
    case "judge": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute judge <bundle-dir>");
      const { summary, manifest } = await judgeBundle(resolve(dir), {
        config: judgeConfig(values["judge-model"]), concurrency: Number(values.concurrency ?? 4), force: values.force, extras: values["extra-judges"], claudeCode: values["claude-code"], log,
      });
      printSummary(summary);
      console.log(`Bundle sha256 ${manifest.bundleSha256}`);
      return 0;
    }
    case "verify": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute verify <bundle-dir>");
      const report = await verifyBundle(resolve(dir));
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else printReport(report);
      return report.ok ? 0 : 1;
    }
    case "score": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute score <bundle-dir>");
      const bundle = resolve(dir);
      const { summary } = await judgeBundle(bundle, { config: judgeConfig(values["judge-model"]), concurrency: Number(values.concurrency ?? 4), extras: values["extra-judges"], claudeCode: values["claude-code"], log });
      printSummary(summary);
      const report = await verifyBundle(bundle);
      printReport(report);
      if (!report.ok) return 1;
      if (values.practice) {
        console.log("\nPractice grade: nothing was posted. A score only counts once it is on the leaderboard: run `schrute score` without --practice.");
        return 0;
      }
      const token = values["dry-run"] ? "" : await findGitHubToken();
      if (token === null) throw new Error(`graded, but not submitted: no GitHub token. Set GITHUB_TOKEN or run \`gh auth login\`, then run \`schrute score ${dir}\` again (graded desks are not re-judged)`);
      const res = await submitBundle(bundle, { repo: values.leaderboard ?? DEFAULT_LEADERBOARD_REPO, token, report, dryRun: values["dry-run"], log });
      if (res.url) console.log(`\nSubmitted: ${res.url}`);
      return 0;
    }
    case "rejudge": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute rejudge <bundle-dir>");
      const report = await rejudgeSample(resolve(dir), {
        config: loadJudgeConfig(), sample: Number(values.sample ?? 10), tolerance: values.tolerance ? Number(values.tolerance) : undefined, log,
      });
      if (values.write) {
        const { bundleSha256 } = await computeManifest(resolve(dir));
        await writeFile(join(resolve(dir), VERIFICATION_FILE), `${JSON.stringify({ ...report, bundleSha256, judgedWith: loadJudgeConfig().judges.map((j) => `${j.provider}:${j.model}`).join(","), checkedAt: new Date().toISOString() }, null, 2)}\n`);
      }
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else console.log(`Re-judged ${report.sampled.length} desks: mean |diff| ${report.meanAbsDiff}, max ${report.maxAbsDiff}, tolerance ${report.tolerance}. ${report.pass ? "PASS" : "FAIL"}`);
      return report.pass ? 0 : 1;
    }
    case "board": {
      const dir = positionals[0];
      if (!dir) throw new Error("usage: schrute board <submissions-dir> [--out .]");
      const rows = await writeBoard(resolve(dir), resolve(values.out ?? "."), log);
      console.log(`Leaderboard: ${rows.length} runs`);
      return 0;
    }
    default:
      console.log(HELP);
      return cmd && cmd !== "help" ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
