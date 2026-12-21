# vefkit

Archive your AI sessions into git, and block any secret before a single file is copied.

[![npm version](https://img.shields.io/npm/v/%40vefkhq%2Fvefkit)](https://www.npmjs.com/package/@vefkhq/vefkit)
[![CI](https://github.com/VefkHQ/vefkit/actions/workflows/ci.yml/badge.svg)](https://github.com/VefkHQ/vefkit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-20%2B-brightgreen)](package.json)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)

<img src="https://raw.githubusercontent.com/VefkHQ/vefkit/main/docs/demo.gif" width="720" alt="Terminal recording: vefkit init, then vefkit archive is blocked by a GitHub token in one file and nothing is copied; after the line is removed, vefkit archive commits three files; vefkit scan reports a clean folder.">

```bash
npm install -g @vefkhq/vefkit
```

This README follows `main`. Features listed under *Unreleased* in the
[CHANGELOG](CHANGELOG.md), such as Markdown sessions, `vefkit doctor` and
`scan --gitignore`, ship in the next npm release.

[30-second quickstart ↓](#30-second-quickstart)

**`vefkit archive`** copies your AI session exports, agent outputs and project
notes into a git repo, **scans them for secrets before anything is written**,
and commits with a tidy `<area>: <what>` message. **`vefkit scan`** runs the
same check on any folder, with no setup.

Your work with Claude, Cursor and Codex ends up scattered over export folders
and project directories. A git archive makes it searchable, diffable and backed
up. The catch is that session logs are exactly where API keys get pasted.
`vefkit archive` is the copy-and-commit step with a seatbelt.

- Zero runtime dependencies, Node 20+
- Sources are read-only: vefkit never modifies or deletes anything in them
- A secret blocks the whole run before a single file is copied, and each
  finding links to the provider page where you rotate the key
- [Antigravity, OpenCode and Muse Code](#archive-antigravity-opencode-and-muse-code-sessions)
  can each have their own Markdown archive
- Claude Code transcripts can be archived as readable Markdown pages with a
  project index ([how](#archive-claude-code-sessions-as-markdown))

## Why archive?

[Claude Code](https://code.claude.com/docs/en/claude-directory) normally deletes
local CLI transcripts older than 30 days. You can set `cleanupPeriodDays` in
[`~/.claude/settings.json`](https://code.claude.com/docs/en/settings).

vefkit skips raw `*.jsonl` transcripts by default. To keep selected sessions,
copy them into a private export folder before cleanup. This example assumes
`../exports` is next to the archive repo containing `vefkit.config.json`.

```json
{
  "archive": {
    "sources": [{ "from": "../exports", "to": "sessions" }],
    "exclude": ["!*.jsonl"],
    "mirror": false
  }
}
```

Run `vefkit archive --dry-run --verbose` first. Check which files would be
copied or skipped. Raw transcripts can grow your git history quickly and
contain secrets the scanner misses. Files over 10 MB are skipped by default.
With `mirror: false`, the last archived copy stays in the current tree even
if the source file disappears or grows past the limit.

## 30-second quickstart

```bash
npm install -g @vefkhq/vefkit

mkdir my-archive && cd my-archive && git init
vefkit init ~/Documents/claude-exports   # writes vefkit.config.json with that folder as a source
vefkit archive --dry-run                 # see what would happen
vefkit archive                           # copy, scan, commit
```

```text
✓ /Users/you/Documents/claude-exports → claude-exports/  +12 ~0 -0, 0 unchanged, 3 excluded
    + claude-exports/2026-12-01-logo-brief.md
    …
✓ commit 3f9a2c1  claude-exports: sync 12 files (+12 ~0 -0)
```

`vefkit init` takes any number of folders. Without one it writes a starter file
with two placeholder sources for you to edit.

To locate existing sessions before choosing a source, run
[`vefkit doctor --sessions`](#find-saved-sessions).

Just want to check a folder for secrets? `npx @vefkhq/vefkit scan .` needs no setup.

Add `--push` to push after the commit, or `--pull --push` to catch up with another machine first
(see [Two machines](#two-machines)). Without installing: `npx @vefkhq/vefkit archive --dry-run`.

## Configuration

`vefkit.config.json` lives in the folder you run `vefkit` from (usually the
archive repo itself). Use `--config <path>` to point elsewhere.

```json
{
  "$schema": "https://raw.githubusercontent.com/VefkHQ/vefkit/main/schema/vefkit.config.schema.json",
  "archive": {
    "repo": ".",
    "sources": [
      { "from": "~/Documents/claude-exports", "to": "claude-sessions", "area": "claude" },
      { "from": "~/Documents/projects/acme/notes", "to": "projects/acme" }
    ],
    "exclude": ["*.log", "drafts/"],
    "maxFileSize": "10MB",
    "mirror": true
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `repo` | config file's folder | The git repo that receives the copies. `~` and relative paths work. |
| `sources[].from` | required | Folder to copy from. Missing folders are skipped with a note. |
| `sources[].to` | required | Folder inside the archive repo. Must stay inside the repo. |
| `sources[].area` | first segment of `to` | The `<area>` in the commit message. |
| `sources[].sessions` | off | Set to `"markdown"` to convert sessions into pages and a folder index. |
| `sources[].sessionFormat` | `"claude-code"` | In Markdown mode, select `"claude-code"`, `"antigravity"`, `"opencode"` or `"muse"`. |
| `sources[].toolResultLines` | `20` | Claude Code only. Lines to keep per tool result. Use `0` to omit result text. |
| `exclude` | `[]` | Extra patterns, added to the built-in list below. |
| `allowSecrets` | `[]` | Patterns for files that are archived without a secret scan. See below. |
| `maxFileSize` | `10MB` | Larger files are skipped. |
| `mirror` | `true` | Delete archive files whose source is gone (like `rsync --delete`). |

Unknown keys inside `archive` or a `sources[]` entry are rejected with a
`did you mean` hint, so a typo like `exlude` cannot silently turn a rule off.

The `$schema` line is optional. `vefkit init` writes it, and editors that
understand JSON Schema (VS Code, JetBrains, Zed) use it for completion and
inline errors while you type. vefkit itself never fetches it; the same file
ships in the package as `schema/vefkit.config.schema.json`.

A JavaScript config (`vefkit.config.mjs` or `.js` with a default export) works
too, but only when you name it: `vefkit archive --config vefkit.config.mjs`.
vefkit never loads one just because it is in the folder, since loading it runs
its code. Each command reads its own top-level key, so future commands will not
collide with `archive`.

### Find saved sessions

Run `vefkit doctor --sessions` in the same environment as the agent. It checks
file names without opening transcripts or databases, running an agent or loading
a config. Each `✓` means at least one regular file matched the displayed path.
A missing or inaccessible location gets a note. No git repo is required.

The defaults below start at your home directory (`$HOME` on macOS and Linux,
usually `%USERPROFILE%` on Windows). A tool running in WSL can have its own
Linux home. Run the command in WSL to check that home.

| Agent | Default path under the home directory |
| --- | --- |
| [Antigravity CLI (`agy`)](https://antigravity.google/docs/hooks/) | `.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` |
| Antigravity app and IDE | Same layout under `.gemini/antigravity` and `.gemini/antigravity-ide`, respectively |
| [OpenCode](https://opencode.ai/docs/cli/) | `.local/share/opencode/opencode.db` |
| [Muse Code](https://dev.meta.ai/docs/cookbook/deterministic-replay) | `.local/share/muse/sessions/YYYY/MM/DD/*/session.jsonl` |
| [Claude Code](https://code.claude.com/docs/en/claude-directory) | `.claude/projects/*/*.jsonl` |
| [Codex](https://developers.openai.com/codex/config-advanced/) | `.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` and `.codex/archived_sessions/rollout-*.jsonl`, including `.zst` copies |
| [Cursor](https://forum.cursor.com/t/no-history-after-update-3-1-17/158566/7) | `.cursor/projects/*/agent-transcripts/*/*.jsonl` |
| [Gemini CLI](https://geminicli.com/docs/cli/session-management/) | `.gemini/tmp/*/chats/session-*.jsonl` or `.json` |

`XDG_DATA_HOME` replaces `.local/share` for OpenCode and Muse. A relative
`OPENCODE_DB` starts in the OpenCode data folder. Use `opencode debug paths db`
to confirm the active database, especially on a different release channel.
`CLAUDE_CONFIG_DIR` and `CODEX_HOME` replace `.claude` and `.codex` respectively.
[`GEMINI_CLI_HOME`](https://geminicli.com/docs/cli/enterprise/) sets the parent
of `.gemini` for Gemini CLI.

For a mounted backup, run `vefkit doctor --sessions --home "/path/to/saved home"`.
Point it at the saved user directory. This checks default paths there and ignores
the current machine's overrides. Linked directories in the backup are skipped.

**Keep agent profiles and live databases out of your archive.** They can contain
credentials and private context. This command only locates files. It leaves
`archive.sources` unchanged. Configure each session source separately as shown below.

### Archive Claude Code sessions as Markdown

Use a dedicated target for a folder of [Claude Code transcripts](https://code.claude.com/docs/en/claude-directory).
This example keeps past sessions in the index after the original files disappear.

```json
{
  "archive": {
    "sources": [
      {
        "from": "~/Documents/claude-exports",
        "to": "sessions",
        "sessions": "markdown",
        "toolResultLines": 20
      }
    ],
    "mirror": false
  }
}
```

Run `vefkit archive --dry-run --verbose` to review the plan. Each
`project/id.jsonl` becomes `sessions/project/id.session.md`. Files directly in
the source folder work too. Each folder gets an `INDEX.md` with the UTC start,
first prompt and size in bytes. Unchanged pages keep their modification times.

This mode reads JSONL without a `!*.jsonl` rule. Explicit exclusions still
apply. It writes only Markdown. It keeps conversation text, tool names and
result excerpts with an omission count. It skips setup messages, compaction
summaries, reasoning, tool inputs, images, subagents and workflow journals.

The secret scan checks the generated pages and indexes before any copy.
A finding blocks the run and points to the Markdown line. `allowSecrets`
does not apply to these outputs. Keep the archive private. Transcripts and
index titles can still contain sensitive information.

Inputs are read one line at a time, up to 1 GiB per file and 16 MiB per
record. `maxFileSize` limits each generated file. If a transcript is incomplete,
unreadable as JSONL or over a limit, vefkit reports the skip and keeps the
previous page and index entry, even in mirror mode. An oversized index stops
the run before any files are copied.

### Archive Antigravity, OpenCode and Muse Code sessions

Choose the sources you need and give each one a separate target. Keep JSON
exports in private folders outside Git. They can contain tool inputs, reasoning
and private context even after redaction. Always set `"sessions": "markdown"`
for these folders. Ordinary copy mode can commit the raw JSON.

```json
{
  "archive": {
    "mirror": false,
    "sources": [
      {
        "from": "~/.gemini/antigravity-cli/brain",
        "to": "agy",
        "sessions": "markdown",
        "sessionFormat": "antigravity"
      },
      {
        "from": "~/session-exports/opencode",
        "to": "opencode",
        "sessions": "markdown",
        "sessionFormat": "opencode"
      },
      {
        "from": "~/session-exports/muse",
        "to": "muse",
        "sessions": "markdown",
        "sessionFormat": "muse"
      }
    ]
  }
}
```

- **Antigravity** reads only `<id>/.system_generated/logs/transcript.jsonl`
  under the selected `brain` folder. For the app or IDE, use its own `brain`
  folder from [Find saved sessions](#find-saved-sessions). Each conversation
  becomes `<id>.session.md`. The Claude Code JSONL size limits also apply here.
- **[OpenCode 2.x](https://opencode.ai/docs/cli/commands/)** writes JSON to
  standard output with `opencode session export <id>`. Save that output as
  `<id>.json`. Exports with `[redacted:text:…]` placeholders from `--sanitize`
  are skipped because the conversation text is missing.
- **[Meta Muse Code CLI](https://dev.meta.ai/docs/cookbook/audit-agent-sessions)**
  supports `muse export --session <id> --redacted --out <file.json>`. Use a
  version 1 JSON export with one root session. This reader skips child sessions
  and does not read the Muse desktop app's data.

Save one JSON file per session directly in the export folder or one project
folder below it. Each `project/id.json` becomes `project/id.session.md`.
The input limit is 32 MiB per JSON export. vefkit never runs the agents or
opens their live databases.

Run `vefkit archive --dry-run --verbose` to review the plan and skipped files.
These three readers keep only user and assistant text. A page can contain just
the prompt if no supported reply was recorded. Missing prompts and invalid
exports leave the previous page and index entry intact. The secret scan and
`maxFileSize` apply to both pages and indexes. Keep the archive private.

### Check session coverage

Run `vefkit archive --dry-run` before updating your archive. Each Markdown
source gets a separate report, including sessions whose pages did not change.

```text
    Antigravity: 5 candidates, 2 with replies, 1 prompt only, 0 without a prompt, 2 skipped
    skipped sessions: 1 invalid or incomplete session JSONL, 1 no supported session content
    keeping 1 previous page for skipped inputs
! Earlier messages changed or disappeared in 1 Antigravity session. Check Git history for earlier committed versions.
    ! agy/example.session.md
```

Each selected input counts once. A page with replies has at least one user
message followed by assistant text. A prompt-only page has no such reply.
Claude Code can also produce pages without a prompt, such as a tool-only
session. Skipped inputs count even when an earlier page stays in the index.
Excluded files, indexes and pages kept after source removal are outside the
count. Use `--verbose` for individual skip reasons.

The warning means that previous user or assistant messages no longer appear
in the same order at the start of the new page. An edit or a compacted log
can cause this, even if the file grew. Dates and tool sections are ignored.
An ordinary archive run still replaces the page if the scan passes, even
with `"mirror": false`. Previous commits remain in Git history.

Both dry runs and ordinary runs report the plan before scanning. A count
cannot prove that the original log was complete or that a commit succeeded.

### What is never copied

Built in, no configuration needed:

- **Secrets and credentials:** `.env`, `.env.*` (except `.env.example`), `*.pem`,
  `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`
- **Dependencies and build output:** `.git/`, `node_modules/`, `dist/`, `build/`,
  `out/`, `.next/`, `.nuxt/`, `.astro/`, `.vercel/`, `.turbo/`, `.cache/`,
  `coverage/`, `__pycache__/`, `.venv/`, `venv/`
- **Video, audio and heavy binaries:** `*.mp4`, `*.mov`, `*.avi`, `*.mkv`, `*.webm`,
  `*.wav`, `*.mp3`, `*.m4a`, `*.aac`, `*.flac`, `*.ogg`, `*.aif(f)`, `*.aep`,
  `*.psd`, `*.zip`, `*.tar`, `*.tgz`, `*.bz2`, `*.xz`, `*.7z`, `*.rar`, `*.dmg`
- **Raw transcripts:** `*.jsonl`, `*.jsonl.gz`
- Anything larger than `maxFileSize`, `.DS_Store`
- **Symlinks:** never followed. On the source side a symlink is skipped and
  counted on the plan line next to excluded files (`--verbose` names each one).
  In the archive repo, vefkit refuses to write or delete through a symlink: if
  a target folder or any folder below it is a symlink, the run stops before
  copying or deleting anything, names the symlink and tells you to remove it.

Patterns in `exclude` use a small gitignore-like syntax: `*` within a path
segment, `**` across segments, a trailing `/` for folders only, a leading `/`
to anchor at the source root, and `!pattern` to re-include (the last match wins,
so `"!*.jsonl"` brings raw transcripts back). Run with `--verbose` to see every
skipped file and the pattern that skipped it.

### Protected files

Some names are **protected** and can never be archived, whatever `exclude`
says. They are applied after your patterns and cannot be negated — a `!` pattern
that tries to re-include one is a config error, e.g.
`archive.exclude: "!*.pem" cannot re-include a protected file (protected files can't be re-included; see README: protected files)`.
There is no switch to override this; open an issue if you have a real use case.
Protected files are listed as `protected` in the verbose output so you can tell
them apart from ordinary excludes.

These protections apply to `vefkit archive` only. `vefkit scan` reads these names
too, so a folder holding a `.env` or a private key cannot report clean. Its folder
walk skips only the noise group (dependencies, build output, media, archives).

The protected patterns are:

- any entry named `.git` — a folder *or* a worktree/submodule gitfile
- any entry named `.ssh` — a folder *or* a file
- `.env` and `.env.*`, except `.env.example`
- `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`
- `id_rsa*`, `id_ed25519*`
- `.npmrc`, `.netrc`

A source whose path contains a `.git` or `.ssh` folder **at any depth** is a
config error: `~/.ssh/keys` and `repo/.git/hooks` are refused as well as a root
named `.git` or `.ssh`. vefkit never walks git internals or SSH metadata as an
archive source, even though those folders are also excluded when they appear
*below* a root. On Windows, `.git.` and `.git ` (trailing dot or space) are
treated as `.git`, both for entries and for source paths.

Ordinary `exclude` patterns are matched literally, so on Linux `notes.` is not
the same name as `notes`; the trailing-dot/space handling applies only to
protected names.

### What gets copied

Copied files are written to the archive as `0644`, so executable bits from a
source script are never committed (`git ls-files --stage` shows `100644`). A
source file that is not readable by group or others is written as `0600`
instead. Directories created by vefkit keep your umask. On Windows, where file
mode bits do not apply, mode handling is skipped.

## The secret scan

Every new or changed file is scanned **before it is copied**. If anything is
found, nothing is copied, nothing is committed, and you get the file, the line
and the kind of secret, with the value redacted:

```text
✗ Secret scan blocked the commit: 1 finding in 1 file.
  /Users/you/Documents/notes/deploy.md
    line 14: GitHub token [github-token]  ghp_******** (40 chars)
    rotate GitHub token: https://github.com/settings/tokens

  Nothing was copied or committed. To fix it:
    - remove or rotate the secret in the source file, or
    - add the file to "archive.exclude" in your config, or
    - if it is a false positive, put "vefkit-allow" on that line or "vefkit-allow-next-line" on the line above.
```

Detected: private key blocks, AWS access keys, GitHub tokens, Anthropic and
OpenAI keys, Google API keys, Slack tokens and webhooks, Discord webhook URLs, Stripe live keys, npm
tokens, Twilio API key SIDs, Telegram bot tokens, JWTs, passwords inside
URLs, and hard-coded
`api_key = "…"` style assignments. Obvious placeholders (`your_api_key`,
`<token>`, `xxxx…`) are ignored.

When you cannot edit the file (generated exports, vendor docs full of example
tokens), list it in `archive.allowSecrets`, with the same pattern syntax as
`exclude`, relative to the source folder:

```json
{ "archive": { "allowSecrets": ["vendor-docs/**", "fixtures/fake-keys.md"] } }
```

Matching files are copied **without being scanned**, so keep the list narrow.
Every run prints which files skipped the scan.

Gzip files (`.gz`) are unpacked in memory and scanned like text. The unpacked
output is capped at `archive.maxFileSize` (10 MB by default), which is also the
limit against gzip bombs. Only one level is unpacked: a gzip inside a gzip is
treated as a binary file. A gzip file that is corrupt or larger than the cap,
and any binary file, is still archived, but the run lists it as archived without
a secret scan. Binary files are not searched for secrets; if one may contain
credentials, add it to `archive.exclude`.

This is a safety net, not a guarantee. It catches known token formats; it cannot
know that a random-looking string in prose is your password. For repos that
matter, also turn on your git host's push protection.

### Scan any folder

The same rules run on their own, with no config file and no git repo:

```bash
npx @vefkhq/vefkit scan .          # the current folder
vefkit scan notes/ deploy.md       # folders and single files
vefkit scan . --exclude "vendor/"  # can be repeated
vefkit scan . --gitignore          # also skip what .gitignore ignores
```

```text
✗ Secret scan: 1 finding in 1 file. 2 files scanned, 1 skipped.
  notes/deploy.md
    line 2: GitHub token [github-token]  ghp_******** (40 chars)
    excluded: 1 by .env
```

Nothing is written. Folders are walked with the noise excludes (`.git/`,
`node_modules/`, build output, media, archives), so `.env` files, key files and
raw `.jsonl` transcripts are scanned too. Add `--as-archive` to skip them the way
`archive` does, for a preview of what archive would block. The summary says how
many files were skipped and why. Symlinks are never followed. Binary files and files that
cannot be read are counted as skipped, not as scanned. Gzip files are unpacked
once and scanned like text; a gzip that is corrupt or over the size cap is not
checked, and `scan` lists it by name under "Not checked for secrets". A run
that did not check some file never prints "clean". The exit code is `1` when
something is found, so it works in scripts.

`--gitignore` is off by default: a file git would ignore can still hold a live
secret, so the default looks at it. With the flag, each scanned folder's root
`.gitignore` adds its patterns to that folder's excludes and those files are
counted as `ignored by .gitignore` in the skipped summary. Only the root file
is read (not nested or global ignore files), no git command runs and no git
repo is needed. A file passed directly as a path is always scanned even if a
pattern matches it, and an explicit `-e` still wins over a `.gitignore` line.
The patterns use the same matcher as `exclude`: `*`, `**`, `?`, a trailing `/`,
a leading `/` and a leading `!` with last match winning. Character classes and
backslash escapes are not supported: those lines are ignored and listed with
`--verbose`. Protected credential files (`.env`, keys, ...) are always scanned
with the flag too — whether a `.gitignore` line names them directly or ignores
the folder holding them — though git metadata (`.git/`) is never walked and an
explicit `-e` still wins. Only the first 1 MB of `.gitignore` is read; a larger
or unreadable one is not applied and is reported in the output.

To report a vulnerability in vefkit itself, see [SECURITY.md](SECURITY.md).

## Commands and options

```text
vefkit archive [options]
  -n, --dry-run          show what would change, write nothing
  -m, --message <text>   commit message (default: "<area>: sync N files (+a ~m -d)")
      --push             run "git push" after the commit
      --pull             run "git pull --rebase" before planning (dry run only says so)
  -c, --config <path>    config file (default: ./vefkit.config.json)
  -v, --verbose          list every file, including excluded ones

vefkit init [folder...]  create vefkit.config.json; each folder becomes a source
                         (archived into a folder named after it)

vefkit scan [path...] [options]
  -e, --exclude <pattern>  skip matching files or folders; can be repeated
      --gitignore          apply each folder's root .gitignore as excludes
      --as-archive         also skip secret files and transcripts, as archive does
  -v, --verbose            list every skipped file

vefkit doctor [options]  check Node, git, the config, the archive repo and
                         every source folder; changes nothing
  -c, --config <path>    config file (default: ./vefkit.config.json)
vefkit doctor --sessions [--home <folder>]
                         locate session files in the current or a saved home
```

`vefkit doctor` is the quickest way to find out why a first run fails:

```text
✓ Node 22.11.0
✓ git 2.47.1
✓ config /Users/you/my-archive/vefkit.config.json
✓ archive repo /Users/you/my-archive
! the archive repo has no remote
    "vefkit archive --push" needs one: git remote add origin <url>
✗ source /Users/you/Documents/notes does not exist
    create the folder, or fix "from" in the config

1 problem found.
```

It exits `1` when a check fails; a line that starts with `!` is advice only.

A mistyped command gets a hint: `vefkit archvie` prints `Did you mean "archive"?`
before the help.

Exit codes: `0` ok, `1` secret scan blocked the commit, `2` usage or config
error, `3` git or file system error. `--dry-run` also exits `1` on a secret, so
it works as a check in scripts.

Only the configured target folders are staged and committed. Other uncommitted
work in the archive repo is left alone.

## Two machines

An archive is often fed from more than one machine: a laptop and a desktop, or
a laptop and a server that runs agents. Add `--pull` so the second machine
catches up before vefkit plans anything:

```bash
vefkit archive --pull --push
```

`--pull` runs `git pull --rebase` in the archive repo **before** the plan, so
the plan and mirror mode see the files the first machine added. If the repo has
no upstream, vefkit says so and continues. `--dry-run --pull` only says that it
would pull. If the working tree has uncommitted changes in the folders vefkit
archives, or the rebase stops on a conflict, vefkit aborts the rebase, changes
nothing and exits `3` with a message naming the repo and what to do: commit or
stash those changes, or resolve the rebase by hand, then retry. Without the
flag nothing is pulled.

**Mirror mode caveat.** With the default `"mirror": true`, a file that exists
only on the other machine is in the archive after the pull but not in this
machine's source folders, so mirror mode plans to **delete** it. vefkit prints
a warning when `--pull` is combined with mirror mode. To keep both machines'
files, either set `"mirror": false` when they archive the same source folders,
or give each machine its own `"to"` folder (for example `notes/laptop` and
`notes/desktop`) so mirror mode only manages files that machine owns.

## Roadmap

`archive` is the first command of a growing toolkit: next is `vefkit lint` for
`CLAUDE.md`, skills and `.mcp.json`. See [ROADMAP.md](ROADMAP.md) and the
live [public roadmap board](https://github.com/orgs/VefkHQ/projects/2).

## Contributing

First-time contributors are welcome, and you will get help in the issue thread.

- Start with [#115](https://github.com/VefkHQ/vefkit/issues/115), pick a free
  [`good first issue`](https://github.com/VefkHQ/vefkit/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22+no%3Aassignee),
  or browse the [roadmap board](https://github.com/orgs/VefkHQ/projects/2).
- To claim an issue, comment on it and mention the maintainer; you get assigned.
- Setup, commit style and the PR flow are in [CONTRIBUTING.md](CONTRIBUTING.md);
  questions go to [Discussions](https://github.com/VefkHQ/vefkit/discussions).

```bash
npm install
npm test        # type-checks, then runs the node:test suite
npm run build   # emits dist/
```

## Contributors

Thank you to everyone who has built vefkit.

<a href="https://github.com/VefkHQ/vefkit/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=VefkHQ/vefkit" alt="Avatars of the people who have contributed to vefkit">
</a>

- [@OussamaBouali88](https://github.com/OussamaBouali88): hard excludes and protected files no config can override (#113, #147, #149), `scan --gitignore` (#155), command typo suggestions (#154), seeded property tests for the scanner (#156) and normalised file modes (#90)
- [@viftode4](https://github.com/viftode4): scanning the bytes that are actually committed (#162), scanning inside gzip files (#137), reading `.env`, key files and transcripts in `vefkit scan` (#161) and bounded scan rules (#135)
- [@okanerturan](https://github.com/okanerturan): Claude Code sessions as Markdown with a project index (#169) and the transcript retention guide (#168)
- [@AmmarJamil23](https://github.com/AmmarJamil23): rotation links for findings (#167), the Discord webhook rule (#157) and the PR template and README cleanup (#158, #159)
- [@mydd7](https://github.com/mydd7): UTF-16 and BOM decoding before the secret scan (#76), the skipped-files summary (#66) and unknown config key errors (#62)
- [@Moaz-Khur](https://github.com/Moaz-Khur): the First contribution (#93) and Contributors (#95) sections, the private reporting form and scope in SECURITY.md (#94), and GitHub Actions pinned to commit SHAs (#96)
- [@sapeya-dev](https://github.com/sapeya-dev): Telegram bot token (#75) and Twilio API key SID (#63) secret rules
- [@Divyanshgupta2580](https://github.com/Divyanshgupta2580): the `vefkit-allow-next-line` marker (#46)
- [@2k5shubham](https://github.com/2k5shubham): the public roadmap board link (#45)

If vefkit helped you, a star on GitHub helps other people find it.

## License

MIT © [VEFK HQ](https://github.com/VefkHQ)
