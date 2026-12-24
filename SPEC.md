# Schrute-100 specification, v1.0

## 1. Desks

A desk is one job for one employee on one day. 100 desks: departments `EXEC ENG PROD DES SALES MKT CS FIN HR LEGOPS`, levels 1 to 10. Each desk file (`desks/<dept>/L<nn>.json`, schema `desks/schema.json`) has a brief, 2 to 5 deliverables, a rubric of 5 questions per dimension, upstream and downstream desk ids, and a time budget in minutes (L1–L3: 25, L4–L6: 35, L7–L8: 45, L9–L10: 55).

Within a department, L1–L4 feed L5, then L5 → L6 → … → L10. Fifteen fixed edges cross departments.

## 2. The run

The benchmark measures orchestration: the system under test plans, delegates, sequences and hands off the work itself. The harness never routes work between desks.

1. **Mission.** The harness hands the system the whole selection once (section 3) and opens an inbox.
2. **Release.** A desk is released, and its clock starts, the moment every desk feeding it (within the selection) has finished, whatever their outcome: `budget = timeBudgetMin × 60 s × timeScale`, `deadline = releasedAt + budget`, `graceEndsAt = deadline + 0.25 × budget` (both rounded to whole milliseconds). A delivery for a desk that is not released yet is refused (409).
3. The desk finishes with one status:
   - `submitted`: one or more files delivered by the deadline. Credit 1.
   - `late`: files delivered after the deadline but by `graceEndsAt`. Credit `1 − 0.5 × (finishedAt − deadline) / (graceEndsAt − deadline)`, so 1 down to 0.5, rounded to 4 decimals.
   - `timeout`: `graceEndsAt` passed first. The inbox no longer accepts it.
   - `empty`: delivered in time with no files.
   - `error`: the system stopped (its command exited, or it failed) before delivering.
4. `submitted` and `late` desks are judged, and their Dw is multiplied by their credit. All others score Dw 0.
5. The run ends when every desk has finished. The harness then stops the system.

**Mission mode** (`schrute start`) is the same mission without the harness: the system writes `out/<DESK-ID>/` and `out/trace.jsonl` itself, the desk timings come from the trace, and the run is in the Open division and self-graded (section 5).

### 2.1 Divisions

`run.json` carries `division`: `"timed"` (default when absent) or `"open"`. In an Open run no deadline is enforced: statuses are only `submitted`, `empty` or `error`, every delivered desk has credit 1, and elapsed time is recorded for display. `timeScale` must be 1. Open runs are ranked on their own board and never on the Timed podium.

## 3. Mission and inbox

The mission (`mission.json`; `MISSION.md` is the same in prose):

```json
{
  "benchmark": "schrute-100", "benchmarkVersion": "1.0", "runId": "2026-12-24-a1b2c3",
  "rules": ["..."],
  "output": { "inbox": "http://127.0.0.1:43123", "deliverDesk": ".../desks/<DESK-ID>", "trace": ".../trace", "status": ".../status" },
  "desks": [{ "id": "ENG-L05-Amara", "dept": "ENG", "level": 5, "name": "Amara", "title": "Tech Lead", "brief": "...",
              "deliverables": [{ "filename": "sprint-summary.md", "description": "..." }], "timeBudgetMin": 35,
              "upstream": ["ENG-L01-Marcus", "ENG-L02-Priya", "ENG-L03-Chen", "ENG-L04-Sergei"] }]
}
```

The command way in gets it on stdin and in `$SCHRUTE_MISSION_FILE`, with the inbox URL in `$SCHRUTE_INBOX_URL`. The HTTP way in gets one `POST` and should answer 2xx at once. The inbox accepts `POST /desks/<DESK-ID>` (`{"files": [...], "meta"?: {...}}`), `POST /trace` (JSON lines), and `GET /status`.

The rubric is not sent. Systems may read the public desk files, but held-out desks (section 7) keep that from paying off.

### 3.1 Trace

One JSON object per line: `ts` (ISO time), `type`, `agent`, and per type `desk`, `from`, `to`, `fromDesk`, `note`. Types: `assign` (`desk`, `agent` = worker, `from` = assigning agent), `start`, `finish`, `handoff` (`fromDesk` → `desk`), `review`, `message`. A run passes only if:

- every delivered desk has `assign`, `start` and `finish`, with assign ≤ start ≤ finish;
- every edge between two delivered desks has a `handoff`, after the upstream desk's finish, and the downstream desk starts after it;
- at least `max(2, ceil(delivered / 3))` distinct agents did the delivered desks;
- nothing is dated before the mission was handed over.

## 4. Submissions

- Up to 20 files per desk, 512 KB each, relative paths, no `..`.
- Deliverables are judged as text. For `.xlsx`, `.pptx`, `.docx` or `.pdf` deliverables, return a Markdown or CSV equivalent under the listed filename.
- Deliver to the inbox: `{"files": [{"filename", "content", "encoding": "utf8" | "base64"}], "meta": {...}}`.
- `meta` (optional, self-reported): `costUsd`, `inputTokens`, `outputTokens`, `agents` (names of agents that worked the desk), `notes`.
- No human may edit the work during a run.

## 5. Judging

The judge and its persona are pinned in `judges/v<n>.json`. v2 (current): one official judge, Claude (skeptical senior manager). v1 used a median of Claude, OpenAI (pragmatic VP) and Gemini (neutral auditor) and is no longer official. v2 also lists those two as optional **extra judges**: with `--extra-judges` their verdicts are stored as `extraVerdicts` beside each desk, and never change its score. The judge receives the brief, deliverable list, rubric, up to 200,000 characters of the submitted files and up to 100,000 characters of the upstream work the desk received (prompt template v2, so handoff can be scored against what was actually handed over), and returns `completion`, `quality`, `accuracy`, `handoff` (0–100) and notes.

- Combined score per dimension: the median of the pinned judges' scores (with one judge, that judge's scores; v1 used the median of three).
- `rawDw = (completion × 0.40 + quality × 0.35 + accuracy × 0.15 + handoff × 0.10) / 10`, two decimals.
- `Dw = rawDw × credit`, two decimals.
- A desk is flagged when a pinned judge did not answer, or (with several pinned judges) two differ by more than 25 points on a dimension. A run where any delivered desk lacks a pinned judge's verdict is not official.
- Desk-work score: mean Dw over every selected desk. Unscored desks count as zero.
- **Orchestration grade**: one per mission run, from the org graph and the trace: `delegation`, `sequencing`, `coordination`, `resilience` (0–100); `orchestration = mean / 10`, two decimals. Stored in `orchestration.json` with its grader. Timed runs use the pinned judge; a run is official only if it did.
- **Run score** = `0.7 × desk-work + 0.3 × orchestration`, two decimals (weight proposed, pending maintainer sign-off).
- **Self-graded** runs (mission mode): `judgeConfigVersion: "self"`, one grader named in free text, the same prompts pasted into any AI. They verify, are never official, and show the grader on the board. A maintainer re-grade of a sample with the pinned judge (`schrute rejudge --write`, stored as `verification.json` outside the bundle hash) marks them verified.

## 6. Bundles and verification

A run produces a bundle (see README). `schrute verify` checks:

- every file's sha256 against `manifest.json` and `run.json`;
- each deadline equals its desk's budget × time scale;
- each grace window equals 25% of the budget;
- no `submitted` desk finished after its deadline, and every `late` desk finished inside its grace window;
- each desk's credit recomputes from its timestamps;
- no desk was released before its upstream desks finished;
- non-submitted desks score 0, and every Dw recomputes from its verdicts;
- the judge config is the current version and the judge, model and prompt match it.

**Official** = time scale 1, the current pinned judge and prompt, every desk scored by it. **Full** = all 100 desks; anything smaller is **lite**.

## 7. Submitting

`schrute score <bundle>` grades the run with the pinned judge and, in the same step, opens a pull request to this repository (the leaderboard lives in `submissions/` here) adding the bundle at `submissions/<system-slug>/<run-id>/`. There is no official score without that pull request: a grade made with `--practice` or `schrute judge` is local only. Leaderboard CI accepts a PR only if it adds exactly one new bundle folder and nothing else, the bundle verifies, and a random sample of 10 delivered desks re-judged with the maintainers' keys lands within a mean absolute difference of 1.5 raw Dw of the claimed scores. A maintainer merges.

## 8. Integrity, and what the harness can't prove

A bundle produced on someone else's machine can be fabricated by someone determined to. The checks above catch accidents and lazy edits. Leaderboard trust comes from:

- **Verified** results: the maintainers re-judge the submitted bundle with their own keys.
- **Held-out desks**: a private set in the same format, run by the maintainers against systems that submit an endpoint, rotated each season.
- **Canary**: every desk file carries the string in `desks/CANARY.txt`.

## 9. Versioning

Changing a desk, the Dw formula or the judge prompt bumps the benchmark version. Changing the pinned judge or its model bumps the judge config version (now 2). Scores are comparable only within the same pair.
