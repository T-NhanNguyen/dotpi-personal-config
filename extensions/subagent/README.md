# Portable subagent model and thinking picker

Run `/reload` after installing or changing this extension.

## Session profiles

Use `/subagent-profile muse` to switch all installed user agents in this session.
A single-model profile inherits thinking from each agent's saved override or,
if there is no override, its definition. An override that uses child thinking
defaults keeps that behavior; the actual child-selected level is not known here.
Switching profiles does not inherit thinking from the previous session profile,
the configured default profile, or the parent session.

A profile can also be a per-agent map. `provider/model` and
`provider/model:inherit` inherit thinking just like a single-model profile.
`provider/model:level` pins a level, and `provider/model:default` leaves thinking
up to child Pi. Bare map entries used to use child defaults; add `:default` to
keep that behavior. Agents a map does not list keep their own saved or definition
model.

Built-in profiles:

| Profile | Model |
| --- | --- |
| `muse` | Muse Spark 1.3 Contributor |
| `gpt` | GPT 6.2 Sol |
| `deepseek` | Per agent: `deepseek-v4-pro:high` for code-auditor and test-lead; `deepseek-flash` with inherited thinking for the rest |
| `kimi` | Per agent: `k3-256k:high` for code-auditor and test-lead; `kimi-for-coding:high` for test-writer and worker; `kimi-for-coding` with child thinking defaults for documentation-reviewer, transcript-review and explore |

- `/subagent-profile` lists profiles and the current selection.
- `/subagent-profile clear` returns this session to configured defaults.
- `/subagent-profile --config` opens the terminal editor. Press `a` to create a profile, `c` to copy a user or built-in profile under a new name, or `e` to edit a user profile. Copying keeps the stored model specs and thinking policies, not the active session's resolved values. Built-ins are read-only; copy one to customize it.
- In a per-agent map, **Set all** replaces every model without changing thinking policies. Highlight an agent and press `t` to change only its thinking policy. When editing a shared-model profile, conversion to a per-agent map keeps the shared model and uses `:inherit` on each row. Both profile menus wrap and keep your row selected when you return.
- Saving an edit to an explicitly selected profile updates future runs in this session immediately. The editor validates the updated profile before saving it. Other sessions' snapshots and already-running agents are unchanged. Editing a different profile does not switch to it, and editing a configured default does not create a session selection.

For a configured `omlx` provider, choose **Refresh from OMLX server…** in the model list to query the configured server's OpenAI-compatible `/models` endpoint. Models the server reports but Pi cannot use are marked **not available in Pi**; register or enable them in Pi before selecting them. The refresh does not edit `models.json`. **Enter model ID manually…** remains available if discovery fails and validates against the models already available in Pi.
- `/subagent-model list` shows the effective model, thinking, and source.
- `video-maker` is shelved in agent discovery: it cannot be listed or called by the subagent tool, but its saved settings are retained.

Activation resolves the actual provider-qualified model ID from the available
registry. It validates every explicit thinking level before writing anything.
Missing or ambiguous models and unsupported thinking levels reject the whole
change. Thinking is never silently raised, lowered, or removed. Project agents,
the parent model, and already-running children are unchanged.

The resolved assignments are a snapshot in a hidden `subagent-profile` custom
session entry, not in global preferences and not in model context. Parallel
sessions in the same directory remain independent. Resume, continue, reload,
and compaction retain the selection. Branch navigation uses the marker on that
branch; forks inherit the selection at the fork point. Clear appends a reset
entry rather than deleting history. Sessions started without disk persistence
keep the selection only while that process lives. Do not open the *same session
file* concurrently in multiple processes; separate sessions are the isolation
boundary.

The inspector and each spawn read the active branch directly, so no lifecycle
cache can carry a choice into another session. A model removed after activation
blocks affected runs with explicit thinking rather than silently choosing a
fallback. Reapply a supported profile or clear it. Newly installed agents not
in a snapshot use their normal defaults until the profile is reapplied.

The editor works on a fresh GitHub install without links or changes to bundled
agents. It saves user profiles in `subagent-models.json` in Pi's agent directory
(`getAgentDir()`, which honors `PI_CODING_AGENT_DIR`). Local agent links are
optional and must be set up manually. The file can also specify a default profile
for sessions without a selection:

```json
{
  "version": 2,
  "agents": {},
  "profiles": { "backup": "provider/model-id" },
  "defaultProfile": "backup"
}
```

A profile may instead map agent names to model specs. A level, `:inherit`, or
`:default` is recognized as a suffix only when the whole string is not a
registered model ID. This preserves literal IDs containing colons:

```json
{
  "version": 2,
  "agents": {},
  "profiles": {
    "backup": {
      "worker": "provider/model-id:high",
      "explore": "provider/cheap-model-id"
    }
  }
}
```

The default remains shared configuration. Use session activation when you want
a stable snapshot that other sessions cannot change. Clear returns to that
default if present, otherwise saved per-agent preferences and agent definitions.
Existing `/subagent-model set` and picker saves still update global preferences;
while a session profile is active, the command warns that it takes precedence.
Profile activation itself never writes the global file.

The bundled `test-merit-gate` agent is now `test-lead`. If you saved a model
or thinking override under the old name in `agents`, or used the old name in
any per-agent map under `profiles`, rename those keys in `subagent-models.json`.
After `/reload`, reapply an active profile to refresh its session snapshot. If
you installed a separate copy or link of `agents/test-merit-gate.md`, remove
that stale copy or link to avoid keeping the old agent alongside `test-lead`.

Commands use notifications in TUI and dialog-capable RPC clients such as
PiChamber, and stderr in headless modes. No custom terminal UI is required.

## Usage

- `/subagent-model`: choose a user agent; labels show its current model and thinking preference.
- `/subagent-model explore`: skip agent selection.
- Choose **Search models…**, enter a filter, then choose a model. Matching is case-insensitive across provider, ID and name; all typed words must match. Blank input clears the filter. If no models match, Search remains available.
- After choosing a specific `provider/model-id`, select its thinking level. Options come from pi's public `getSupportedThinkingLevels()` helper, not a private picker or custom compatibility table.
- Choosing **Use child thinking defaults (may be high)** leaves thinking up to the spawned pi process's settings. It does not read the parent session's thinking level.
- **Use pi default (child settings; thinking may be high)** clears the fixed model and thinking override. This uses the child process's configured defaults, not the parent's current model/thinking.
- **Use agent definition** removes both saved overrides and restores original frontmatter/default behavior.

For predictable low-cost delegation, choose a specific model and an explicit supported level such as `low` or `off`. An explicit level is passed via `--thinking`, taking precedence over global/per-model defaults and model thinking suffixes. Explicit thinking is intentionally paired with a fixed model so compatibility can be checked reliably; choosing a dynamic pi-default model clears it.

The flow uses only built-in `ctx.ui.input`, `ctx.ui.select` and notifications, supporting both pi TUI and dialog-capable RPC clients without custom rendering. Search is a separate input dialog, not live filtering inside a custom terminal list. JSON/print modes cannot open the picker. Canceling any dialog leaves saved preferences unchanged; model and thinking are committed together after the entire flow completes.

## Preferences and safeguards

Preferences live in `<pi agent directory>/subagent-models.json` (normally `~/.pi/agent/subagent-models.json`). Existing version-1 model-only preferences are read unchanged and migrated to version 2 on the next save:

```json
{
  "version": 2,
  "agents": {
    "explore": { "model": "provider/model-id", "thinking": "low" },
    "worker": { "model": null }
  }
}
```

Only installed user agents are listed; project agents are intentionally unaffected. Each invocation reads preferences and refreshes the model registry. Preferences apply to future single, parallel, chain, and parallel edit runs, not already-running children. The parent session, global settings and agent Markdown remain unchanged.

Explicit thinking is revalidated against pi's model metadata before spawning. If the selected model disappears or no longer supports the saved level, the run fails with instructions to use `/subagent-model <agent>` again. No automatic clamping or upward thinking escalation is applied. Malformed preferences produce an error rather than being silently overwritten. Old model-only preferences continue using child thinking defaults until the user explicitly configures thinking.

A fixed model must also be available in the child pi process. Providers registered only in the parent session may not be usable there. Model metadata changed by child-specific project configuration can differ from the parent's registry; the child CLI applies its own compatibility rules as well. For consistent behavior, use models available in both contexts and avoid differing capability overrides.

## Parallel edits

Use `edits` to delegate independent feature edits in **one trusted Git repository**. Single (`agent` + `task`), ordinary parallel (`tasks`), and `chain` calls keep their existing behavior and do not get isolated worktrees. Ordinary parallel calls are **not automatically read-only**: for read-only investigation, choose agents and tools that match that intent.

Start Pi **at the repository root** and approve Pi's project trust for that session. The tool relies on the host's effective trust decision, including temporary decisions; it refuses to run recipes if the host declines trust or cannot report it. Use `agentScope: "user"` (the default) with installed user or bundled agents. Edits refuse a selected project-local agent before creating any worktree or running setup, even if a project definition only shadows a user agent under `agentScope: "both"`. Edits exclude installed definitions whose real paths are in the edit repository or its registered linked worktrees, and reject selected references resolving there. An installed symlink to a definition outside those checkouts is allowed; references resolve relative to that definition's real location. If this package is loaded from the repository being edited, its repository-resident bundled agents are also excluded: install a separate copy outside those worktrees or use an external user agent. Selected prompts and references are loaded before any edit worktree, recipe hook, or worker starts. `confirmProjectAgents` still controls confirmation for legacy calls but cannot override the edit restriction or grant project trust. Child Pi processes resolve their own project configuration in their worktree; the parent does not force those checkouts to be trusted.

Call `subagent` with arguments such as:

```json
{
  "edits": [
    {
      "agent": "worker",
      "task": "Improve CSV export and update its unit tests.",
      "owns": ["src/export", "tests/export"],
      "forbidden": ["src/router.ts", "package.json"]
    },
    {
      "agent": "worker",
      "task": "Add pagination to the reports view.",
      "owns": ["src/reports"],
      "forbidden": ["src/router.ts", "package.json"]
    }
  ]
}
```

`edits` accepts one to eight tasks, with up to four running concurrently. Omit `agent`, `task`, `tasks`, `chain`, and `cwd` at the top level even if they would be empty. Each edit needs an existing agent, a task, nonempty `owns`, and explicit `forbidden` (use `[]` if none). A directory claim covers its descendants. Claims must not overlap across edits or with excluded paths. Leave shared router, index, or schema edits for a separate integration task.

Entries in `owns` and `forbidden` are literal repository-relative paths, not globs. Each claim is at most 1,024 characters and has at most 64 nonempty components separated by `/`. Components use printable ASCII, excluding <code>\ : * ? &quot; &lt; &gt; | ~ [ ]</code>, and cannot end in a space or dot (so `.` and `..` are invalid). A component cannot be `.git` or a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`, `CONIN$`, `CONOUT$`), ignoring case. Device names are also rejected before a dot, including when spaces appear before that dot.

These spelling rules apply to the claims you enter, not to what Git can name. The controller separately audits the actual Git filenames against the claims; for example, a filename with non-ASCII characters cannot be entered as a claim even though Git can store it.

### Commit the recipe first

The controller reads `.pi/parallel-edits.json` from the same base commit used for every task worktree. Uncommitted changes to code, the recipe, or wrapper scripts in the caller checkout are not inputs, and the caller's checkout is not staged, reset, or cleaned. Each field is an argument vector: the first item is an executable, and the remaining items are literal arguments. There is no implicit shell, variable expansion, or pipeline. `verify` is required; `setup` and `teardown` are optional but must be supplied together. Commit the recipe and everything it needs before invoking `edits`.

On Windows, `.cmd` and `.bat` shims (including `npm.cmd` and some package scripts on `PATH`) cannot be launched directly as recipe executables. Use a native executable or an explicit interpreter and a script, such as `["node", "scripts/edit-verify.mjs"]`. A Node wrapper can invoke a package CLI via its JavaScript entry point. If you need shell features, explicitly invoke a shell with a reviewed, committed script; do not concatenate untrusted arguments into a command string.

**Verify-only** for a library or another repo that doesn't need a runtime:

```json
{
  "verify": ["node", "--test", "tests/library.test.mjs"]
}
```

Install or provision any required dependencies in the isolated worktree as part of a deliberate repository recipe. A verify-only recipe creates no container, port, or database by default.

### Example: isolated Compose database

Commit a recipe like this (adapt the scripts and the verify command to your project):

```json
{
  "setup": ["sh", "scripts/edit-setup.sh"],
  "verify": ["sh", "scripts/edit-verify.sh"],
  "teardown": ["sh", "scripts/edit-teardown.sh"]
}
```

The controller gives setup, the worker, verification, and teardown the same unique `PI_EDIT_RUN_ID`, `COMPOSE_PROJECT_NAME`, and `PI_EDIT_DB_NAME` for each edit. `PI_EDIT_WORKTREE` always names the original edit worktree. Setup, the worker, and verification run there, but teardown runs in a separate, clean controller checkout of the original base commit, including during recovery. Teardown must use its own checkout for scripts and configuration. The original path is for identification only: it may be modified or missing, and teardown must not source code or config from it. Identify resources by the run identity, not by the current directory. This example uses Docker Compose v2 with `up --wait`. `compose.edits.yaml` uses a project-scoped default network and a project-scoped volume. Docker assigns the host port on loopback; there is no fixed port, external volume, external network, or shared database. Use only disposable credentials.

```yaml
services:
  db:
    image: postgres:17
    environment:
      POSTGRES_USER: edits
      POSTGRES_PASSWORD: local-test-only
      POSTGRES_DB: ${PI_EDIT_DB_NAME:?set by parallel edits}
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "edits"]
      interval: 2s
      timeout: 3s
      retries: 30
    ports:
      - "127.0.0.1::5432"
    volumes:
      - db-data:/var/lib/postgresql/data
      - ./fixtures/edits:/fixtures:ro
volumes:
  db-data:
```

In `scripts/edit-setup.sh`, wait for a fresh database, then migrate and seed it from versioned SQL. Use your project's migration command if it has one:

```sh
set -eu
: "${COMPOSE_PROJECT_NAME:?}" "${PI_EDIT_DB_NAME:?}"
compose() { docker compose -p "$COMPOSE_PROJECT_NAME" -f compose.edits.yaml "$@"; }
compose up -d --wait db
compose exec -T db psql -v ON_ERROR_STOP=1 -U edits -d "$PI_EDIT_DB_NAME" \
  -f /fixtures/schema.sql -f /fixtures/seed.sql
```

In `scripts/edit-verify.sh`, discover the port from this edit's Compose project. A worker that needs the DB can use the same lookup; a shell export in setup does **not** carry over to the worker or verification.

```sh
set -eu
: "${COMPOSE_PROJECT_NAME:?}" "${PI_EDIT_DB_NAME:?}"
endpoint=$(docker compose -p "$COMPOSE_PROJECT_NAME" -f compose.edits.yaml port db 5432)
port=${endpoint##*:}
case "$port" in ''|*[!0-9]*) echo 'Missing isolated database port' >&2; exit 1 ;; esac
DATABASE_URL="postgresql://edits:local-test-only@127.0.0.1:$port/$PI_EDIT_DB_NAME" npm run test:integration
```

In `scripts/edit-teardown.sh`, use the committed Compose file relative to the teardown checkout and target only this run by the explicit project name. Teardown must work after partial setup and when called again during recovery:

```sh
set -eu
: "${COMPOSE_PROJECT_NAME:?}"
docker compose -p "$COMPOSE_PROJECT_NAME" -f compose.edits.yaml down --volumes --remove-orphans
```

### Trust, handoff, and recovery

Worktrees and path audits coordinate cooperative agents; **they are not an OS sandbox**. Recipe hooks are trusted executable code and run with your permissions. Review invoked tools, wrapper scripts, Compose files, and any configuration they load, not just the JSON. Known Git/Compose/Docker and database environment overrides are filtered before runtime execution, but the worker and hooks still inherit other environment variables and can access user settings, credentials, caches, files, and services. Never point a recipe at production or a shared dev database.

Workers and hooks must run in the foreground and wait for subprocesses to finish. Do not detach, daemonize, or leave background jobs running. An intentionally provisioned service such as the Compose DB is separate: setup must wait for readiness and teardown must remove only that run's resources. The controller tracks and attempts to stop foreground workloads on cancellation or interruption. If it cannot establish that tracked processes stopped, it reports outstanding cleanup rather than risking teardown or deleting the worktree. In particular, a forced stop on Windows may require manual confirmation that the whole process tree is gone. This is not a guarantee against a process that breaks the foreground contract.

The controller checks cancellation between operations in a multi-step Git workflow. It does not interrupt an in-flight Git command when you cancel; that command can continue until it exits or reaches its time limit.

Workers leave their edits uncommitted in the task worktree. The controller checks changes against the declared paths, snapshots the candidate commit, verifies it with the runtime still available, and attempts teardown even on failure or cancellation. The tool returns one result per input in order, with exit codes (`not run` when absent), branch, commit, cleanup status, and the worktree path if retained. It never merges. Review a successful commit with `git show <commit>` and integrate it explicitly after reviewing the other edits.

If Git declines non-forced removal of a clean, verified worktree (for example, because it contains a populated submodule), the tool reports the retained worktree and a warning. This still counts as success when the branch is verified and runtime cleanup is complete. It does not mean cleanup is outstanding, and the controller does not force-remove the worktree.

For a failed or canceled edit, first inspect any retained worktree with `git -C "<worktree>" status --short` and `git -C "<worktree>" diff HEAD`. Review untracked files separately. A failure during verification can leave a candidate commit on the task branch even when the worktree is clean; inspect the branch history and diff against the base before removing either the worktree or branch. A cleanup failure is separate from code failure: fix the reported problem and retry through `edits` in a trusted session so the controller can check for abandoned runtime resources without tearing down live siblings. If you intervene manually, confirm the supervisor and workload tree are no longer active before clearing a reported process guard; target only that run's exact resources. Runtime cleanup does not mean dirty code has been discarded.

## Tests

```sh
node ~/.pi/agent/extensions/subagent/tests/model-picker.test.mjs
node ~/.pi/agent/extensions/subagent/tests/session-profiles.test.mjs
```

The model-picker and session-profile tests discover a global npm Pi installation, or accept `PI_TEST_HOST` for other layouts. Tests use a temporary agent directory, mocked built-in dialogs and real child processes running a fake pi fixture. They do not change real preferences or make provider requests. They cover search, cancellation, native compatibility lookup, legacy migration, independent thinking and CLI flags in all three spawn modes. Live TUI/RPC appearance and actual model-provider requests require manual smoke testing after reload.

### Parallel edits JSONL runner

Run from the package root with Node 26 and Git on `PATH`. For runs that include `parallel-edits-tool`, set `PI_TEST_HOST` to the installed `@earendil-works/pi-coding-agent` package directory. That suite uses disposable Git repositories and fake Pi children to check the public tool through handoff. The other suites do not require `PI_TEST_HOST`.

```sh
node extensions/subagent/tests/run-parallel-edits.mjs --all --failures-only
node extensions/subagent/tests/run-parallel-edits.mjs --case 'parallel-edits :: rejects invalid batches before creating worktrees or launching workers or hooks > directory and descendant owners overlap'
```

`--all` is the default. Repeat `--case` to select exact, case-sensitive names: use the suite filename without `.test.mjs`, then ` :: `, then the test name and any nested names separated by ` > `. Copy the `case` value from `report.jsonl`; those two separators are reserved. Selecting a nested case runs its entire enclosing top-level test (including siblings) because the parent registers its subtests at runtime. Every outcome in that subtree counts, and an exact name that never appears is invalid. Each selected suite runs in its own Node child. If that child crashes, the runner retains received outcomes, marks incomplete evidence invalid, and proceeds to the next suite.

Stdout is JSONL: case results, a summary per suite and a rollup. Containers do not contribute an extra pass or repeat a child's failure, but their own failures count. Skips, TODOs, and missing evidence are invalid, not passes. A failure or invalid result makes the command exit nonzero. `--failures-only` omits passing records from stdout, not from the report. Use `--human` instead of `--failures-only` to print the log rather than JSONL.

Each run writes `report.jsonl` and a readable `run.log` (native test events, child output, and full errors) in a unique ignored `.dev-vault/tests/runs/*-parallel-edits-*/` directory. Summary records give both absolute paths. The runner does not prune artifacts; delete old parallel-edits run directories locally when no run is using them.

For a runner-only smoke check without exercising product tests, use a disposable copy of the runner at the same relative path with synthetic files named like the four suites. Check an exact nested selector and a typo; include a passing child, a skipped child, an assertion with a multiline message, and a child process that exits abruptly after an observed failure. Verify that `--failures-only` retains passes in the report, that the crash does not erase the assertion or suppress later suites, and that `--human` prints the log.
