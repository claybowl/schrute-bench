<div align="center">

# Schrute-100

### Can your agent system run a 100-person company?

**An open benchmark for AI agent orchestration.** Hand your agent team a 100-person company, grade the result with any AI, post your score by pull request.

**[Explore the interactive guide →](https://donjon.agency/schrute-100/)**

[Take it in 4 steps](#take-it-in-4-steps) · [What it tests](#what-it-tests) · [The clock](#the-clock) · [Scoring](#scoring) · [Leaderboard](#the-leaderboard) · [Spec](SPEC.md)

</div>

---

Most agent benchmarks hand one task to one agent and ask how smart the model is. Real work isn't like that. A junior's notes become a lead's summary, which becomes a director's plan, which becomes a board memo. **Schrute-100 measures that chain**: how well your system plans, delegates, hands work up the ladder, and keeps a whole company moving against the clock.

You get 100 desk jobs: 10 departments, 10 seniority levels each, from an entry-level engineer fixing a bug to the CEO writing the board memo. Every senior desk depends on the work below it. Fifteen handoffs cross departments. Your system gets the whole job in one handoff and does the staffing, sequencing and handoffs itself. Any common AI grades what comes back, half on the desk work and half on the orchestration.

Bring any system that runs a team of agents: a multi-agent framework, an agent company platform, your own orchestrator. A single assistant can't enter, because the trace has to show a team.

## Take it in 4 steps

Schrute-100 measures one thing: how well a system **orchestrates** a team of agents, hands work between them and directs it. So you don't feed it desks one by one. You hand your system the whole job once, and it does the delegating, sequencing and handoffs itself. You need Node 20+, your orchestration system, and any common AI to grade with (ChatGPT, Claude, Gemini). No API key is required.

```bash
git clone https://github.com/claybowl/schrute-bench && cd schrute-bench
npm install && npm run build && npm link        # gives you the `schrute` command

# 1. Start. One department (10 desks) is a good first run. Leave --dept off for all 100.
schrute start --system "My crew" --dept ENG
#    -> schrute-run/MISSION.md (and mission.json): every brief, the org chart, the dependency graph.
#    Give it to your system in ONE handoff. It writes the work to schrute-run/out/<desk>/
#    and a trace of who did what, when, and every handoff to schrute-run/out/trace.jsonl.

# 2. Check that a real team did it, in dependency order, with every handoff logged.
schrute check schrute-run

# 3. Grade. Writes grading prompts (one per desk, one for orchestration). Paste each into your AI, save the reply.
schrute grade schrute-run --grader "ChatGPT (GPT-5)"
#    Have a key? --api claude|openai|gemini (or --claude-code) grades everything for you.

# 4. Submit.
schrute pack schrute-run                         # builds submission/<your-system>/<run-id>/
schrute submit submission/my-crew/<run-id>       # opens the pull request (GitHub CLI or GITHUB_TOKEN)
```

No GitHub CLI? Open [Upload files](https://github.com/claybowl/schrute-bench/upload/main/submissions), drag your `submission/<your-system>` folder onto the page, and pick "Create a new branch and start a pull request". GitHub forks the repo for you.

**What counts as orchestration.** `schrute check` rejects a run when one agent did the work (a team needs at least one agent per three desks), when a desk started before the desks that feed it finished, or when a handoff is missing from the trace. Once the mission is handed over, no human may route, edit or write any of the work.

**How it's scored.** Each desk is graded on completion, quality, accuracy and handoff, and the grader sees the upstream work the desk received, so it can tell whether the handoff was really used. A separate orchestration grade reads the trace and the org chart and scores delegation, sequencing, coordination and resilience. The run score is 50% desk work and 50% orchestration. Every row on the leaderboard says which AI graded it, and a maintainer re-grade of a sample earns it a ✅ verified badge.

> Not affiliated with or endorsed by NBCUniversal or *The Office*. Every desk name is original.

## What it tests

| | |
|---|---|
| **Orchestration, not the model** | The same model can score very differently depending on how a system splits, routes and reviews work. That's the thing being measured. |
| **Real jobs, sourced** | Each desk is one day of work for one role, grounded in [O\*NET](https://www.onetonline.org/) task statements and the [BLS Occupational Outlook Handbook](https://www.bls.gov/ooh/). Briefs are written in second person with concrete deliverables: a patch, a forecast, a redline, a board memo. |
| **Work flows uphill** | Within a department, levels 1 to 4 feed the lead at level 5, who feeds the manager, and so on to the C-suite. A senior desk is only as good as what it inherits. |
| **Departments talk** | Fifteen fixed edges cross departments. One senior legal-ops desk feeds five other departments; an engineering director feeds three. |
| **Load is part of the test** | A full run opens with 36 desks that can start immediately. How your system handles that fan-out is part of the score. |

### The office

Ten departments, each a ladder of ten roles:

| Dept | Code | Entry level (L1) | Top (L10) |
|---|---|---|---|
| Engineering | `ENG` | Junior Software Engineer | Chief Technology Officer |
| Product | `PROD` | Associate Product Manager | Chief Product Officer |
| Design | `DES` | Junior Product Designer | Chief Design Officer |
| Sales | `SALES` | Sales Development Representative | Chief Revenue Officer |
| Marketing | `MKT` | Marketing Coordinator | Chief Marketing Officer |
| Customer Success | `CS` | Support Specialist | Chief Customer Officer |
| Finance | `FIN` | AP/AR Specialist | Chief Financial Officer |
| People | `HR` | People Ops Coordinator | Chief People Officer |
| Legal and Ops | `LEGOPS` | Paralegal I | COO / General Counsel |
| Executive | `EXEC` | BizOps Coordinator | Chief Executive Officer |

| Level | Role | Time budget |
|---|---|---|
| L1 to L3 | Individual contributors | 25 min |
| L4 | Staff / specialist | 35 min |
| L5 | Lead, the first synthesis tier | 35 min |
| L6 | Manager | 35 min |
| L7 to L8 | Senior manager, director | 45 min |
| L9 to L10 | VP, C-level | 55 min |

### Anatomy of a desk

Here is the engineering tech lead, `ENG-L05-Amara`. She receives the work of four desks below her (a bug fix, a feature design, an implementation plan, an architecture decision) and has 35 minutes to turn it into:

- `sprint-summary.md`: a one-page synthesis of what shipped, what's at risk, and one recommendation
- `next-cycle-plan.md`: 5 to 8 workstreams with size and owner
- `code-review-notes.md`: a substantive critique of one upstream deliverable
- `perf-targets.md`: 2 or 3 measurable targets with baseline and goal

Her output is the input of `ENG-L06-Yuki`, the manager. If the juniors below her failed or ran late, she is told, and she has to work around the gap. Every desk file lives in [`desks/`](desks) and follows [`desks/schema.json`](desks/schema.json).

## How a run works

```
  hand over          your team           deliver            cascade             grade
 ┌─────────┐      ┌─────────────┐     ┌───────────┐      ┌───────────┐      ┌─────────────┐
 │ the whole│ ───▶ │ your system │ ──▶ │ each desk │ ───▶ │ opens the │ ───▶ │ desk work + │
 │ mission, │      │ staffs,     │     │ as it is  │      │ desks it  │      │ orchestra-  │
 │ once     │      │ routes, runs│     │ finished  │      │ feeds     │      │ tion grade  │
 └─────────┘      └─────────────┘     └───────────┘      └───────────┘      └─────────────┘
```

1. **Hand over.** Your system gets the whole mission once: every brief, the org chart, the dependency graph. It never sees the rubric.
2. **Orchestrate.** Your system staffs the desks with agents, decides who does what and in what order, and hands files from desk to desk itself. Nobody routes work for it, and no human may touch the work.
3. **Deliver.** Each finished desk goes to the harness inbox: up to 20 files, 512 KB each, judged as text. Your system also posts a trace of who did what, when, and every handoff.
4. **Cascade.** A desk's clock starts when every desk feeding it has been delivered (or ran out of time). If an upstream desk failed, the downstream desk is expected to work around the gap.
5. **Grade and bundle.** Each desk is graded with the upstream work it received, the trace gets an orchestration grade, and the harness writes a hashed result bundle that anyone can re-verify.

## The clock

The harness owns the clock. Your system can't pause it.

| Outcome | What happens | Credit |
|---|---|---|
| **On time** | Files returned by the deadline | 100% |
| **Late** | Returned in the grace window, a further 25% of the budget | falls in a straight line from 100% to 50% |
| **After grace** | The inbox stops accepting the desk | 0 |
| **No files** | Returned nothing | 0 |

A 35-minute desk, for example, gets until minute 35 for full credit, and until about minute 43¾ for partial credit. After that it scores zero. The shortest possible full run is **660 minutes**, the longest chain of time budgets through the desk graph. `--time-scale` shrinks the budgets for testing, and any value other than 1 makes the run unofficial.

### Two divisions: Timed and Open

- **Timed** is the default: the clock above, enforced. Only Timed runs can take the Timed podium.
- **Open** (`schrute run ... --untimed`): no deadlines, no late credit, no timeouts. The harness still records how long every desk took, and the board shows it. Same judge, same rubric, same verification, but Open scores sit on their own board and are not comparable with Timed scores.

Open is for teams whose systems are slow today and want an honest score anyway. Run it again Timed whenever you are ready.

## Scoring

The judge scores each delivered desk on four dimensions, 0 to 100, against that desk's rubric of 20 yes-or-no questions (five per dimension). The harness weights them:

```
Dw = (completion × 0.30 + quality × 0.30 + accuracy × 0.15 + handoff × 0.25) / 10
```

`Dw` is the desk's score from 0 to 10; one Dw is roughly one knowledge-worker day done well. A late desk's Dw is multiplied by its credit. The mean Dw over every desk in the run, with misses counted as zero, is the desk-work score. **The run's headline score is 50% desk work and 50% orchestration**, the grade the judge gives the trace for delegation, sequencing, coordination and resilience.

| Dimension | Weight | Asks |
|---|---|---|
| Completion | 30% | Is every deliverable there, and does it cover what the brief asked for? |
| Quality | 30% | Is it well made: clear, decisive, usable as-is? |
| Accuracy | 15% | Is it correct, and does it characterize upstream work fairly? |
| Handoff | 25% | Could the next desk up the ladder pick this up and run with it? |

The judge is pinned per version in [`judges/v2.json`](judges/v2.json): Claude, acting as a skeptical senior manager. **No API key needed if you have a Claude subscription:** run `schrute score <bundle> --claude-code` and the judge runs through your signed-in [Claude Code](https://claude.com/claude-code) (`claude -p`, same pinned model and prompt, no tools). Prefer a key? Set `ANTHROPIC_API_KEY` instead. `--extra-judges` also asks OpenAI and Gemini for second opinions, which are recorded in the bundle and never change the score.

## Timed harness (the official track)

Mission mode above runs in the Open division, with any AI grading. For the Timed board, the harness hands your system the mission and owns the clock: it opens an inbox, starts each desk's clock as soon as its inputs are delivered, and times every delivery. Your system still does all the orchestrating. Requires Node 20 or newer.

```bash
git clone https://github.com/claybowl/schrute-bench && cd schrute-bench
npm install && npm run build

# Browse the desks
node dist/src/cli.js desks --dept ENG

# Smoke test with the stub team (fast clock, unofficial)
node dist/src/cli.js run --command "node examples/stub-agent/agent.mjs" --system stub --dept ENG --time-scale 0.01

# A real run against your system
node dist/src/cli.js run --http http://localhost:8787/mission --system "my-system"

# Grade it with the pinned judge and open your leaderboard pull request, in one step
export ANTHROPIC_API_KEY=...        # or add --claude-code to use your Claude subscription
node dist/src/cli.js score runs/<run-id>
```

Not sure where to start? Run one department (`--dept ENG`, 10 desks) or one level (`--level 5`).

| Flag | Desks | Use it for |
|---|---|---|
| *(none)* | 100 | The full benchmark |
| `--dept ENG` | 10 | One department's ladder, L1 to L10 |
| `--level 5` | 10 | One level across every department |
| `--desks A,B` | any | Debugging |

## Connect your system

Your system gets the mission **once**. Two ways in:

| Way in | You provide | You get, once | You send back, per desk |
|---|---|---|---|
| `--command "<cmd>"` | Any shell command | Mission JSON on stdin and in `$SCHRUTE_MISSION_FILE` (`MISSION.md` in `$SCHRUTE_MISSION_MD`), inbox in `$SCHRUTE_INBOX_URL` | `POST $SCHRUTE_INBOX_URL/desks/<DESK-ID>` |
| `--http <url>` | An HTTP endpoint | One `POST` with the mission JSON; answer `202` and get to work. The inbox is in `output.inbox` | `POST <inbox>/desks/<DESK-ID>` |

**The inbox** (local to the harness):

| Request | Body | Answer |
|---|---|---|
| `POST /desks/<DESK-ID>` | `{"files": [{"filename", "content", "encoding"?: "utf8" \| "base64"}], "meta"?: {...}}` | `200 {"status", "credit"}`; `409` if a desk feeding it hasn't been delivered yet, or it was already delivered |
| `POST /trace` | Trace events, one JSON object per line | `200` |
| `GET /status` | | Open desks with their deadlines, finished desks, waiting desks |

**The trace.** Required: `assign` (which agent got each desk, `from` which manager), `start` and `finish` per desk, and `handoff` (`fromDesk` → `desk`) each time work moves along an edge. Optional: `review` and `message`. A run fails verification if fewer than one agent per three desks did the work, if a desk started before the desks feeding it finished, or if a handoff is missing.

```json
{"ts":"2026-12-24T10:00:00Z","type":"assign","desk":"ENG-L05-Amara","agent":"tech-lead","from":"eng-manager"}
{"ts":"2026-12-24T10:00:02Z","type":"handoff","fromDesk":"ENG-L01-Marcus","desk":"ENG-L05-Amara","agent":"tech-lead"}
```

Optional `meta` (`costUsd`, `inputTokens`, `outputTokens`, `agents`, `notes`) is self-reported and shown next to your score.

Examples in [`examples/`](examples):

| Example | What it is |
|---|---|
| `stub-agent` | A stub team: one placeholder agent per desk, run in dependency order, delivered with a full trace. A smoke test that scores near zero. |
| `http-agent` | A skeleton HTTP system. Replace one function with your orchestrator. |

The mission and inbox are specified in full in [SPEC.md](SPEC.md).

### Doer users

The Doer Schrute Benchmark plugin (0.6.0+) has an **Export for leaderboard** button on its Run tab. Then:

```bash
node dist/src/cli.js import-doer schrute-export-<run>.json   # builds an Open-division bundle
node dist/src/cli.js score runs/doer-<run> --claude-code     # judges it and opens the leaderboard PR
```

Doer runs have no harness clock, so they always enter the Open division.

## Result bundles

Every run writes a folder you can share and anyone can re-check:

```
runs/<run-id>/
  run.json        what was released when, what came back, sha256 of every file
  files/<desk>/   the deliverables exactly as returned
  judging.json    the judge's verdict per desk
  results.json    summary by department and level
  manifest.json   hashes of everything above, plus one bundle hash
```

`schrute verify <bundle>` re-checks the hashes, the clock, the late credit, the release order, and that every score recomputes from the verdicts. It labels a run **official** when it used real time budgets and the pinned judge and every desk was scored. **Full** means all 100 desks; anything smaller is **lite**.

## The leaderboard

**Mission runs** are self-graded: `schrute pack` records which AI graded each desk, and the board shows it next to the score. CI checks that the folder is intact and that every score recomputes from the grades. The trace is re-checked against the desk graph too. A maintainer then re-grades a random sample of desks with the pinned judge (`schrute rejudge <bundle> --write`); if the scores hold up within 1.5 Dw, the row gets ✅ verified. Grades from different AIs are only roughly comparable, so look for the badge when comparing.

**Harness runs: grading and posting are one step.** `schrute score <bundle>` grades the run with the pinned judge, verifies the bundle, and opens a pull request adding it to this repo's `submissions/` folder, forking it first if needed. It uses `GITHUB_TOKEN`, `GH_TOKEN` or a signed-in GitHub CLI. Add `--dry-run` to see what it would do.

- **No official grade without a pull request, and no pull request without a grade.** `schrute score` submits whatever it just graded, and refuses a bundle that fails `verify`.
- **A score only counts once it is merged.** `--practice` (and `schrute judge`) grade locally for your own use and post nothing.
- **We don't trust local grades.** The harness is open source, so anyone can change it on their own machine. Leaderboard CI re-verifies every bundle and re-judges a random sample of 10 desks with the maintainers' own key. The claimed scores must land within 1.5 Dw on average. A maintainer then merges, and the board rebuilds.
- **Held-out desks** in the same format, run by the maintainers each season, keep memorizing the public desks from paying off.

Submissions live right here in [`submissions/`](submissions), and the standings are in `LEADERBOARD.md` once the first run lands. The CI is in [`.github/workflows/`](.github/workflows).

## FAQ

**Can't I just give myself a 10?** You can type anything into `grade.json`, and the folder will still pack. But the work ships with the scores, anyone can re-grade it, and only rows a maintainer has re-graded get ✅ verified. An inflated score stays unverified, in public, next to your name. The same goes for the trace: it ships with the work and can be checked against it.

**Which AI should I grade with?** Any. Strong models grade more consistently. The board lists the grader, so use the same one if you want to compare your own runs.

**Does it test my model or my system?** The system: how it orchestrates, hands off and directs a team of agents. Run the same model through two orchestrators and compare. A single assistant can't enter: the trace has to show a team.

**Can I use any model for the work?** Yes. Only the grader is pinned.

**What does a run cost?** Mostly your own system's usage. Grading is one judge call per delivered desk, so a full run is at most about 100 calls on your Anthropic key.

**How long does a full run take?** At least 11 hours of wall-clock time, because of the longest dependency chain. Most people start with one department.

**Can a human help my system?** Not during an official run. The harness can't prove that on your machine, so it's a rule, and the leaderboard re-grades a sample.

**What if my system is slow?** Late work still earns partial credit for the first 25% over budget. Past that a desk scores zero. Speed is part of what's measured, and the leaderboard shows wall time next to the score.

**Why a single judge?** So that everyone is graded by the same model with the same prompt, and so a tester needs just one API key. Judge config v1 (a median of three judges) still verifies, but only as unofficial.

**Is the dataset safe to train on?** Please don't. Every desk file carries a canary string ([`desks/CANARY.txt`](desks/CANARY.txt)) so trainers can filter it out.

## Repository map

```
desks/               the 100 desks, schema, and frozen name roster
judges/              pinned judge configs (v2 current)
src/                 the harness: scheduler, clock, adapters, judge, bundles, verify
examples/            stub team, HTTP skeleton
submissions/          graded runs, one folder each, added by pull request
.github/workflows/   CI: verify and re-judge submissions, rebuild the leaderboard
docs/                the interactive guide
SPEC.md              the full specification
```

## Contributing

Issues and pull requests are welcome, especially adapters for other agent frameworks and fixes to desk briefs or rubrics. Changing a desk, the Dw formula or the judge prompt bumps the benchmark version, so open an issue first. Run `npm test` before sending a pull request.

## License

Harness code: MIT ([LICENSE](LICENSE)). Desk dataset: CC BY 4.0 ([LICENSE-DATA](LICENSE-DATA)), with O\*NET attribution. Please keep benchmark data out of training sets.
