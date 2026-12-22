# NightGuard

An overnight JavaScript maintenance team for the WeMakeDevs Night Shift hackathon. Three Omega agents inspect committed code, ask headless Tirion for one narrow repair per isolated branch, and check the patch and tests. **NightGuard never merges, pushes, or changes the target checkout.** A successful repair is a proposal for human review.

## Quick start

Use Node.js 22.18+, npm, Git, and Tirion on a single Linux host. Configure an authenticated Tirion provider in your terminal first. `tirion --help` must list `--prompt`, `--mode`, `--access`, `--prompt-permission-mode` and `--timeout`. Integration was exercised with Tirion 0.6.0.998+810b44006d6a and Omega 1.9.0.

```sh
cd omega-team
npm ci
npm test
npm run sample
cp .env.example .env   # only for a new configuration
npm start              # one real inspection and repair pass
```

`npm run sample` creates a separate Git repository at `runs/sample` from `sample/` and keeps it on subsequent runs. It contains a standalone `debugger;` and a redundant empty statement, plus two tests. No hosted model or scanner is needed for `npm test`: it uses temporary Git repositories and controlled Tirion/Cloud doubles. `npm start` uses **real Tirion** and can incur provider charges. It prints the output directory. Read `morning.html` in any browser, or open `morning.md`.

## Start the overnight run

1. Set `TARGET_REPO` in `.env` to the root of a **trusted** local Git checkout with a commit. Keep NightGuard and its `runs/` outside your target. Check the branch and commit yourself. No fetch or pull is performed. Uncommitted edits aren't inspected.
2. Configure `TEST_ARGV`, e.g. `["node","--test"]` or `["npm","test"]`. It is an argv array, not shell text. Confirm it works in a fresh clone. Local `node_modules`, ignored files and secrets are not copied. Use a trusted external test wrapper if dependencies must be provisioned. The repair checkout must remain free of additional files, including ignored build outputs, after testing. Tests have a five-minute timeout. Don't use a watch command.
3. Decide whether to enable SonarCloud **before** the first pass. Keep the machine awake and the terminal or process supervisor running. Choose a repository with enough eligible tasks for the event; the tiny sample is for validation only.

```sh
npm run overnight
# equivalent: npm start -- --continuous
```

The continuous worker inspects immediately and polls again after each batch (`POLL_SECONDS=300`, range 1–3600). It accepts new commits while running, checks the unmodified target in a disposable clone on new revisions and hourly, and retains real baseline results. It doesn't manufacture work when the queue is empty. `RUN_HOURS=6` is the minimum and default (up to 168). The worker finishes an in-flight task before stopping. Ctrl+C or SIGTERM requests a graceful stop. Restart the same command after interruption; each new continuous invocation gets a fresh time budget. A one-shot run and an overnight run share task history for the same repository path.

## How repairs are bounded

- **Inspector** reads committed Git blobs, parses JavaScript with Acorn and compares syntax trees before and after removing a standalone `debugger;` or `;`. It declines edits that change surrounding syntax. It considers regular `.js`, `.mjs` and `.cjs` files up to 256 KB with simple paths. It excludes common build, vendor, fixture, test and minified paths. Unsupported syntax is reported. Sonar code smells at locally validated candidate lines get priority; other Cloud findings stay visible for manual review. Cloud descriptions never become CLI instructions.
- **Repair** creates a fresh `git clone --no-local` per attempt, switches to `nightguard/<task-id>` at the captured base, and removes `origin`. It runs `tirion --mode build --access workspace --prompt-permission-mode fail-on-ask --timeout 300 --prompt ...` there. The CLI receives no Sonar environment variables. There is no fallback that silently substitutes a scripted edit for Tirion.
- **Verification** requires a zero CLI exit, unchanged base and branch, one unstaged regular-file change, the exact predicted deletion, a clean `git diff --check` and passing tests. It checks the patch again after tests and after any required scanner run. A failed or unavailable required gate rejects the repair. Tests and Git isolation are not a security sandbox. Only run trusted projects and test commands, under a least-privilege account. The target's scripts can execute code as that account.

## SonarQube Cloud (optional)

The default `SONAR_MODE=off` makes no Cloud requests and displays `NOT_RUN`, **not** a passing gate. For Cloud, set `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY` and export `SONAR_TOKEN` privately. This MVP targets `https://sonarcloud.io` (EU). Use a narrowly scoped token. Set `SONAR_BRANCH` to match the checkout if not using the Cloud project's main branch.

- `discover`: [search unresolved issues](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search) from existing analyses, up to 10,000 findings. No scanner or upload. A failed discovery request is recorded as an error, not an empty scan.
- `verify`: also requires `sonar-scanner` on PATH, project analysis permissions and a Cloud plan/configuration supporting [branch analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/analysis-parameters/parameters-not-settable-in-ui). This **uploads analysis of the isolated checkout** under its NightGuard branch. Configure sources and exclusions in the target project. NightGuard reads that scanner invocation's metadata, polls its compute task and [checks the quality gate by analysis ID](https://api-docs.sonarsource.com/content/home/usage-examples/check-analysis-quality-gate). Only `OK` passes. It never uses a prior green main-branch status. The top-level `sonar-project.properties` here is for NightGuard itself, not the target.

## Recovery, evidence and approval

`runs/<repository-path-hash>/` contains:

- `state.json` — atomic queue and outcomes; `events.jsonl` — UTC step events; `worker.json` — single-host PID ownership while running.
- `morning.html` and `morning.md` — standalone cumulative results and current session duration, regenerated after checkpoints. `baseline-*.json` holds unmodified test output.
- `<task-id>/omega.jsonl` — Omega `FileOmegaDurableTaskJournalStore` for `runOmegaDurableTaskEpoch` repair and verification activities. `<task-id>/repair.json` and `verify.json` are flushed and renamed before each activity returns.
- `<task-id>/checkout-*` — independent clone with the proposal **unstaged** on its branch. `change.patch` captures the tracked diff; `tirion.json` and, if executed, `tests.json` contain exit codes, elapsed times and output. Treat all run artifacts as private. Keep enough disk for one clone per attempt.

Identity is the path, file-content hash, line and statement within a repository. Completed proposals and rejections are terminal, not retried every day. Unrelated commits in other files don't repeat work. Changing the file yields new candidates. A restart replays succeeded activities and can reclaim an interrupted activity after confirming the previous local worker is gone. Work interrupted before a durable checkpoint may run again; repair attempts use fresh clones. Do not share this directory across hosts or PID namespaces. Keep the same configuration when recovering. Infrastructure errors are recorded and pending tasks can resume. The command exits nonzero for workflow errors; rejected proposals are recorded outcomes, not worker crashes.

For review, use the exact checkout and base in the report. Inspect `git status`, `git diff`, `change.patch`, test output and the gate. Recheck that the target hasn't moved. Each proposal is independent, not stacked; combining changes and rerunning tests is a human decision. Nothing is automatically committed to the target or published.

Design references: Omega cookbook [39: crash-safe workflow](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/39-crash-safe-workflow/index.mjs) and [41: scheduled agent](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs).
