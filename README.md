# Schrute-100

**[Explore the benchmark: the office floor, every desk, the clock and the scoring →](https://claybowl.github.io/schrute-bench/)**

**A benchmark for AI agent orchestration systems.** Not "how smart is the model", but "how well does your system run a company".

100 desks: 10 departments × 10 seniority levels, from an entry-level engineer fixing a bug to the CEO writing the board memo. Every senior desk depends on the work of the desks below it, and 15 handoffs cross departments. Each desk has a hard time limit. A pinned frontier LLM judge scores the work on completion, quality, accuracy and handoff.

Bring any system: a multi-agent framework, an agent company platform, a single prompt, a team of interns. If it can take a JSON brief and return files, it can run Schrute-100.

> Not affiliated with or endorsed by NBCUniversal or *The Office*. Every desk name is original.

## Quick start

```bash
git clone https://github.com/claybowl/schrute-bench && cd schrute-bench
npm install && npm run build

# See the desks
node dist/src/cli.js desks --dept ENG

# Smoke test with the stub agent (fast clock, unofficial)
node dist/src/cli.js run --command "node examples/stub-agent/agent.mjs" --system stub --level 1 --time-scale 0.01

# Real run against your system
node dist/src/cli.js run --http http://localhost:8787/desk --system "my-system"

# Score it: this grades the run and opens your leaderboard pull request in one step
export ANTHROPIC_API_KEY=...        # the one official judge
node dist/src/cli.js score runs/<run-id>
```

## Connect your system

The harness hands your system one desk at a time, the moment that desk's upstream desks finish. Two ways in:

| Adapter | You provide | You get | You return |
|---|---|---|---|
| `--command "<cmd>"` | Any shell command | The desk packet on stdin and in `$SCHRUTE_DESK_FILE` | Files written to `$SCHRUTE_OUT_DIR` (plus optional `_meta.json`) |
| `--http <url>` | An HTTP endpoint | `POST` with the desk packet as JSON | `{"files": [{"filename", "content", "encoding"?}], "meta"?: {...}}` |

Examples in [`examples/`](examples): a stub agent for smoke tests, an HTTP server skeleton, and a **single-LLM baseline** (one Claude call per desk, no orchestration) that every orchestration system should beat.

The packet carries the brief, the required deliverables, every upstream desk's files, and the deadline. It doesn't carry the rubric. Full format in [SPEC.md](SPEC.md).

## Time limits

Each desk gets its budget (25 to 55 minutes, by level) starting when the harness releases it. The harness owns the clock:

- **On time:** full credit.
- **Late:** a grace window of another 25% of the budget. Credit falls in a straight line from 100% at the deadline to 50% at the end of grace.
- **After grace:** the harness kills the command or drops the HTTP request, and the desk scores zero.

A desk that returns no files scores zero. Downstream desks are released when their upstream desks finish, late or not, and they're told which upstream work is missing.

Desks run as soon as they're ready, so a full run starts with 36 desks at once. How your system handles that load is part of the test. The shortest possible full run is 660 minutes, the longest chain of budgets through the graph.

`--time-scale` shrinks the budgets for testing. Any value other than 1 makes the run unofficial.

## Scoring

The judge scores four dimensions 0 to 100 against the desk's 20 rubric questions. The harness weights them:

```
Dw = (completion × 0.40 + quality × 0.35 + accuracy × 0.15 + handoff × 0.10) / 10
```

A late desk's Dw is multiplied by its credit. A run's headline number is the mean Dw over every selected desk, with misses counted as zero. The judge is pinned per version in [`judges/v2.json`](judges/v2.json): Claude, acting as a skeptical senior manager. One key is all a tester needs (`ANTHROPIC_API_KEY`). `--extra-judges` also asks OpenAI and Gemini (`OPENAI_API_KEY`, `GEMINI_API_KEY`) for second opinions that are recorded in the bundle but never change the score. Judge config v1 (a median of three) still verifies, but only as unofficial.

## Result bundles

Every run writes a folder you can share and anyone can re-check:

```
runs/<run-id>/
  run.json        what was released when, what came back, sha256 of every file
  files/<desk>/   the deliverables exactly as returned
  judging.json    every judge's verdict per desk
  results.json    summary by department and level
  manifest.json   hashes of everything above, plus one bundle hash
```

`schrute verify` re-checks the hashes, the clock, the late credit, the release order, and that every score recomputes from the verdicts. It labels a run **official** when it used real time budgets, the pinned judge and scored every desk.

## Leaderboard

`schrute score <bundle>` grades the run, verifies the bundle, and opens a pull request adding it to the leaderboard repo, forking it first if needed. It uses `GITHUB_TOKEN`, `GH_TOKEN` or a signed-in GitHub CLI. Add `--dry-run` to see what it would do.

**Grading and posting are one step.** There is no official grade without a pull request, and no pull request without a grade: `schrute score` submits whatever it just graded, and refuses to submit a bundle that fails `verify`. A score only counts once a maintainer has merged it onto the leaderboard. `--practice` (and `schrute judge`) grade locally for your own use and post nothing. Because the harness is open source, a determined cheater can change it on their own machine, so the leaderboard never trusts a local grade: CI re-verifies the bundle and re-judges a sample with our key before anything is merged.

On the leaderboard side, CI verifies the bundle and re-judges a random sample of desks with the maintainers' own keys. A maintainer merges, and the board rebuilds. The workflows are in [`leaderboard-template/`](leaderboard-template).

## Run sizes

| Flag | Desks | Use it for |
|---|---|---|
| *(none)* | 100 | The full benchmark |
| `--dept ENG` | 10 | One department's ladder, L1 to L10 |
| `--level 5` | 10 | One level across every department |
| `--desks A,B` | any | Debugging |

## License

Harness code: MIT ([LICENSE](LICENSE)). Desk dataset: CC BY 4.0 ([LICENSE-DATA](LICENSE-DATA)). Desk files carry a canary string ([desks/CANARY.txt](desks/CANARY.txt)): please keep benchmark data out of training sets.
