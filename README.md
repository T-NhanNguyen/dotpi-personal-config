# dotpi-personal-config

Personal Pi coding-agent configuration packaged as an installable Pi package.

## Prompt catalog

Reusable Markdown sections live in `prompt-catalog/sections/` as named
TypeScript strings. Entry points import sections and choose their order.

- Start with the [catalog inventory](prompt-catalog/INDEX.md) to find a section,
  agent, or snippet. Edit the TypeScript source rather than the generated Markdown.
- Run `npm run build:prompts` (Node 22.18+) and commit the generated Markdown
  so existing agent discovery, symlinks, and references keep working.
  `npm run check:prompts` checks for stale output without writing files.
- Run `/reload` in Pi after editing bundled snippets; the extension imports
  their TypeScript catalog directly. Additional Markdown snippets may still
  be loaded from disk if their filename is not already owned by the catalog.

The original files from the migration are archived locally in `.texts.old/`
and ignored by Git. Run
`PI_TEST_HOST=/path/to/@earendil-works/pi-coding-agent npm run test:prompts`
for the prompt catalog and snippet delivery checks.

## Install

Install from a local checkout:

```sh
pi install /path/to/dotpi-personal-config
```

Or, from inside this repository:

```sh
pi install .
```

Install from GitHub:

```sh
pi install git:github.com/T-NhanNguyen/dotpi-personal-config
```

Local installs load in place, without copying files: edits here take effect
after `/reload` in Pi. npm/git installs use copies managed by Pi rather than
loading this working checkout.

### Bundled subagent discovery

No links or migration are required for the bundled subagent extension. It
reads the package's `agents/` directly, whether installed from a local checkout
or managed by Pi. Bundled definitions fill gaps in
`${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/agents` and count as user agents for
model overrides and profiles. Existing directory or file symlinks still work
without duplicate agents, and user definitions take precedence by frontmatter
`name`. If you prefer links to definitions stored elsewhere, create those links
manually; the extension never creates them. To hide a bundled agent, add a user
definition with the same `name` and
`disabled: true`. This does not hide project agents of the same name: project
scope still only loads project definitions, and `both` still prefers them.

After a fresh GitHub install, use `/subagent-profile --config` to create, edit,
or copy profiles without touching the managed package. The editor writes
`subagent-models.json` in Pi's agent directory, honoring `PI_CODING_AGENT_DIR`
(default: `~/.pi/agent`). See the [subagent profile guide](extensions/subagent/README.md#session-profiles).

## What loads

Bundled extensions are auto-loaded. `extensions/prompt-snippets/` and
`extensions/subagent/` work without extra setup. `extensions/model-profiles/` does
nothing until you run `/model-profile`.

The [project profile switcher](extensions/profiles/README.md) loads with this
package. Local `profiles/` are ignored by Git and are not shipped.

## Layout

```text
dotpi-personal-config/
├── package.json
├── .gitignore
├── README.md
├── extensions/
│   ├── prompt-snippets/
│   │   ├── index.ts
│   │   └── snippets/
│   ├── subagent/
│   │   ├── index.ts
│   │   ├── agents.ts
│   │   ├── model-picker.ts
│   │   ├── README.md
│   │   └── tests/
│   └── model-profiles/ (optional)
│       ├── index.ts
│       ├── store.ts
│       ├── README.md
│       └── tests/
└── agents/
    ├── explore.md
    ├── worker.md
    ├── test-writer.md
    ├── test-merit-gate.md
    ├── transcript-review.md
    ├── documentation-reviewer.md
    ├── code-auditor.md
    └── references/
        └── test-integrity.md
```

## Adding resources

| Conventional package path | Resource type |
| --- | --- |
| `extensions/<name>/index.ts` | Extension |
| `skills/<name>/SKILL.md` | Skill |
| `prompts/*.md` | Prompt template |
| `themes/*.json` | Theme |

Pi supports conventional resource discovery when there is no `pi` manifest.
This package uses an explicit manifest: `pi.extensions` includes
`extensions/*/index.ts`, so new extension directories with an `index.ts` entry
point are picked up. `pi.skills` explicitly includes `skills`, loading the skill directories
under `skills/` (currently `caveman`, `code-review`, `domain-modeling`, `grilling`,
`grill-with-docs`, and `handoff`). Prompts
and themes must be declared in the manifest when added; their conventional
paths above are not automatically loaded by this explicit manifest.
Run `/reload` in an active Pi session to refresh resources, then use
`/skill:caveman`, `/skill:code-review`, `/skill:grill-with-docs`, or
`/skill:handoff` to load a skill explicitly.

`grill-with-docs` uses the bundled `grilling` and `domain-modeling` skills.
Run `/reload` after updating the package so the current session discovers both.
If either prerequisite is unavailable, the workflow stops and names the missing
skill rather than attempting to run without it.

These two skills are copied unchanged from
[RyderAsKing/dotfiles](https://github.com/RyderAsKing/dotfiles/tree/5de2d16d869a57aa23e04543168b3b417be372b3/agents/.agents/skills)
at commit `5de2d16d869a57aa23e04543168b3b417be372b3`, including their supporting
formats and agent metadata. The upstream MIT notice is preserved in
`skills/LICENSE-mattpocock-skills`. The temporary upstream checkout is kept in
`tmp/dotfiles` and excluded from git.

## prompt-snippets

Press **alt+s** or run **/snippets** to open the menu and toggle prompt rules.
Bundled snippets are defined in `prompt-catalog/snippets/`. Their generated
Markdown mirrors live in `extensions/prompt-snippets/snippets/` for references
and inspection. Check ordering with `python3 snippet_conflict_resolve.py --report`.

## Bundled agents

| Agent | Role |
| --- | --- |
| `explore` | Read-only codebase reconnaissance with evidence-backed findings. |
| `worker` | Implement changes and write tests; run non-test checks, not the test suite. |
| `test-writer` | Propose intent-bound test plans without approving or executing them. |
| `test-merit-gate` | Adjudicate test plans and serve as the sole test runner. |
| `transcript-review` | Review full YouTube transcripts and make narrowly scoped, source-grounded Markdown edits. |
| `code-auditor` | Audit and correct implementation; delegate test execution to the gate. |
| `documentation-reviewer` | Review, correct, and validate changed documentation against the implementation. |

### Preloaded references

Agent definitions can declare a `references:` frontmatter field:

```yaml
references:
  - ../extensions/prompt-snippets/snippets/programming-guideline.md
```

Before spawning the child, the subagent extension resolves each path relative
to the directory containing the definition's `realpath` (the symlink target,
not the installation link). It preloads each referenced file's body, excluding
frontmatter, into the child system prompt. No `read` tool call is needed for
these references.

Relative paths, including `../`, are allowed. References can point to generated
Markdown in `extensions/prompt-snippets/snippets/` or `agents/references/`.
Their source entries are in `prompt-catalog/snippets/` and
`prompt-catalog/references/`, respectively. For example, `test-writer` and
`test-merit-gate` preload `agents/references/test-integrity.md`.
Absolute paths, URLs, and `~` prefixes are
rejected. A missing or unreadable reference is a hard failure before spawn,
not a request for the child to find replacement guidance.

## Review, fix, and verify

Delegate to `documentation-reviewer` or `code-auditor` to inspect changes,
make needed corrections, and arrange relevant verification. Your requested
scope takes precedence. Otherwise, both inspect staged and unstaged changes
plus relevant untracked files. They preserve unrelated user work and do not
commit or push.

| Agent | Work and required snippets |
| --- | --- |
| `documentation-reviewer` | Correct changed docs and READMEs against the implementation using preloaded `files-writing-style.md`, and validate affected docs. |
| `code-auditor` | Correct implementation loose ends using preloaded `programming-guideline.md` and delegate relevant tests to `test-merit-gate`. Also read and apply `c-audit.md` on demand for C or genuinely C-compatible portions, not all C++ code. |

The extension preloads `files-writing-style.md` for `documentation-reviewer` and
`programming-guideline.md` for `code-auditor` fresh before each spawn using their
`references:` declarations. Neither reviewer needs to re-read its preloaded
snippet. Missing or unreadable references prevent spawn.

For the on-demand `c-audit.md` read, use an explicit caller-supplied authoritative
package root, or derive it from the discovered definition's `realpath`. The
root is the parent of the resolved definition's `agents` directory, whether it
was found in the user agent directory or directly in the package. Snippets live
under `<root>/extensions/prompt-snippets/snippets/`. If that root or the required
on-demand guidance is unavailable, the auditor reports a blocker instead of
using remembered guidance.

`test-merit-gate` is the sole test runner in the normal workflow. `worker`
writes tests but does not execute the suite; it runs non-test checks such as
build, lint, and typecheck. `code-auditor` delegates test execution to the gate
via the `subagent` tool, supplying an implementation reference, an explicit test
list, and a budget. If delegation is unavailable or the gate errors, the auditor
runs the checks itself as a fallback and explicitly reports that fallback.

The gate is the test lead: it keeps a project-local test index at
`.dev-vault/tests/toc.md` for quick suite context, runs tests itself, and
commands `test-writer` through the `subagent` tool only when tests must be
created or revised, passing an explicit scope and budget. `test-writer` stays a
leaf with no `subagent` tool, so the chain cannot recurse; it may also be called
directly by the orchestrator for independent, pre-implementation test design.

Each agent returns changed files, corrections, check results, and remaining
issues or blockers. The code auditor also reports readiness within the audited
scope, supported by verification evidence.

Example requests to Pi:

- “Ask documentation-reviewer to review and fix my uncommitted README changes,
  then validate the affected docs.”
- “Ask code-auditor to audit and correct my uncommitted implementation changes,
  including applicable C interfaces, and run relevant tests.”
- “Ask code-auditor to review, fix, and verify my uncommitted changes using the
  authoritative package root `/path/to/dotpi-personal-config`.”

## Update this package from another project

Run `/skill:update-dotpi <change request>` in any Pi session where this package's
skills are enabled. For example:

```text
/skill:update-dotpi add a profile rename example to the profiles README
```

The skill locates this package from its own installed path, verifies the target
checkout, and delegates the requested change there—not in your current project.
This replaces the **Update to dotpi** snippet (`/snippet a12`). Run `/reload`
in existing sessions to discover the new skill. No `/update-dotpi` alias is added.

## Development loop

Edit files in this repository, then run `/reload` in Pi to reload resources
from the local installation.

## Notes

- Before installing this package, remove any overlapping explicit entries from
  `~/.pi/agent/settings.json`. For example, if `extensions` still lists
  `+extensions/prompt-snippets/index.ts`, both that copy and the package copy
  load, and Pi disambiguates the duplicate command as `snippets:1` and
  `snippets:2`. Drop the old entry so `/snippets` resolves to the package copy.
- `agents/` is **not** a native Pi package resource type. The bundled subagent
  extension provides the discovery described above. If you copy definitions,
  preserve their relative reference paths. An explicit authoritative package root
  only helps resolve on-demand guidance; it does not override `references:`
  resolution.
- The bundled `extensions/subagent/` fork loads automatically. Keep any other
  subagent extension disabled, or remove its package entry (for example,
  `pi-interactive-subagents` in `~/.pi/agent/settings.json`). Both extensions
  register a `subagent` tool. Loading two subagent extensions causes a
  **fatal conflict that stops Pi from loading**, not just a warning.
