# Schrute-100 leaderboard (repo template)

Copy this folder into the public leaderboard repo (`claybowl/schrute-leaderboard`, [Prototype Placeholder]).

## How a submission flows

1. A tester runs the benchmark, then `schrute score runs/<run-id> --submit`.
2. The harness judges the run, verifies the bundle, and opens a pull request (from a fork if needed) adding `submissions/<system>/<run-id>/`.
3. **Verify submission** checks that the PR only adds that one folder, runs `schrute verify`, re-judges 10 random desks with our keys, and comments the result.
4. A maintainer reviews and merges.
5. **Update leaderboard** rebuilds `LEADERBOARD.md` and `leaderboard.json`.

## Setup

Repository secrets:

| Secret | Used for |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Re-judging the sample (about 10 desks × 3 judges per submission) |
| `HARNESS_TOKEN` | Read access to the harness repo while it's private. Remove once it's public |

Before launch, pin `HARNESS_REF` in both workflows to a release tag, and protect `main` so merges need a maintainer's review.

## Why `pull_request_target`

Fork PRs can't see secrets under `pull_request`, and re-judging needs our judge keys. `pull_request_target` runs our workflow file from `main`, never the PR's. The workflow checks out the PR's bundle as data into `./pr` and only our pinned harness reads it. Don't add a step that runs anything from `./pr`.
