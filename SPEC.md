# Schrute-100 specification, v1.0

## 1. Desks

A desk is one job for one employee on one day. 100 desks: departments `EXEC ENG PROD DES SALES MKT CS FIN HR LEGOPS`, levels 1 to 10. Each desk file (`desks/<dept>/L<nn>.json`, schema `desks/schema.json`) has a brief, 2 to 5 deliverables, a rubric of 5 questions per dimension, upstream and downstream desk ids, and a time budget in minutes (L1–L3: 25, L4–L6: 35, L7–L8: 45, L9–L10: 55).

Within a department, L1–L4 feed L5, then L5 → L6 → … → L10. Fifteen fixed edges cross departments.

## 2. The run

1. The harness releases every desk whose upstream desks (within the selected set) have all finished, whatever their outcome.
2. On release it sends the system a **desk packet** and starts the clock: `budget = timeBudgetMin × 60 s × timeScale`, `deadline = releasedAt + budget`, `graceEndsAt = deadline + 0.25 × budget` (both rounded to whole milliseconds).
3. The desk finishes with one status:
   - `submitted`: one or more files returned by the deadline. Credit 1.
   - `late`: files returned after the deadline but by `graceEndsAt`. Credit `1 − 0.5 × (finishedAt − deadline) / (graceEndsAt − deadline)`, so 1 down to 0.5, rounded to 4 decimals.
   - `timeout`: `graceEndsAt` passed first. The harness kills the command or aborts the request.
   - `empty`: returned in time with no files.
   - `error`: the adapter failed.
4. `submitted` and `late` desks are judged, and their Dw is multiplied by their credit. All others score Dw 0.
5. The run ends when every desk has finished.

### 2.1 Divisions

`run.json` carries `division`: `"timed"` (default when absent) or `"open"`. In an Open run no deadline is enforced: statuses are only `submitted`, `empty` or `error`, every delivered desk has credit 1, and elapsed time is recorded for display. `timeScale` must be 1. Open runs are ranked on their own board and never on the Timed podium.

## 3. Desk packet

```json
{
  "benchmark": "schrute-100",
  "benchmarkVersion": "1.0",
  "runId": "2026-12-14-a1b2c3",
  "desk": { "id": "ENG-L05-Amara", "dept": "ENG", "level": 5, "title": "Tech Lead", "name": "Amara",
            "brief": "...", "deliverables": [{ "filename": "sprint-summary.md", "description": "..." }],
            "timeBudgetMin": 35 },
  "upstream": [{ "deskId": "ENG-L01-Marcus", "name": "Marcus", "title": "...", "status": "submitted",
                 "files": [{ "filename": "pr-summary.md", "content": "...", "encoding": "utf8" }] }],
  "releasedAt": "2026-12-14T10:00:00.000Z",
  "deadline": "2026-12-14T10:35:00.000Z",
  "graceEndsAt": "2026-12-14T10:43:45.000Z",
  "rules": "..."
}
```

The rubric is not sent. Systems may read the public desk files, but held-out desks (section 7) keep that from paying off.

## 4. Submissions

- Up to 20 files per desk, 512 KB each, relative paths, no `..`.
- Deliverables are judged as text. For `.xlsx`, `.pptx`, `.docx` or `.pdf` deliverables, return a Markdown or CSV equivalent under the listed filename.
- Command adapter: write files to `$SCHRUTE_OUT_DIR`; exit 0. `_meta.json` in that folder is optional telemetry.
- HTTP adapter: respond `200` with `{"files": [{"filename", "content", "encoding": "utf8" | "base64"}], "meta": {...}}`.
- `meta` (optional, self-reported): `costUsd`, `inputTokens`, `outputTokens`, `agents` (names of agents that worked the desk), `notes`.
- No human may edit the work during a run.

## 5. Judging

The judge and its persona are pinned in `judges/v<n>.json`. v2 (current): one official judge, Claude (skeptical senior manager). v1 used a median of Claude, OpenAI (pragmatic VP) and Gemini (neutral auditor) and is no longer official. v2 also lists those two as optional **extra judges**: with `--extra-judges` their verdicts are stored as `extraVerdicts` beside each desk, and never change its score. The judge receives the brief, deliverable list, rubric and up to 200,000 characters of the submitted files, and returns `completion`, `quality`, `accuracy`, `handoff` (0–100) and notes.

- Combined score per dimension: the median of the pinned judges' scores (with one judge, that judge's scores; v1 used the median of three).
- `rawDw = (completion × 0.40 + quality × 0.35 + accuracy × 0.15 + handoff × 0.10) / 10`, two decimals.
- `Dw = rawDw × credit`, two decimals.
- A desk is flagged when a pinned judge did not answer, or (with several pinned judges) two differ by more than 25 points on a dimension. A run where any delivered desk lacks a pinned judge's verdict is not official.
- Run score: mean Dw over every selected desk. Unscored desks count as zero.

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
