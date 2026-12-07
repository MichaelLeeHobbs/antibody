# Changelog

Claude Code notices an update only when the version changes, so every release bumps `version` in both `package.json` and `.claude-plugin/plugin.json` (`npm run release -- <x.y.z>` does it). "By hand" lists anything you need to do after updating; when it is empty, update and restart Claude Code.

## Unreleased

- **antibody measures what it costs you** ([#30](https://github.com/MichaelLeeHobbs/antibody/issues/30)). A review of 40 days of use found that the friction left comes from antibody asking too much, and most of it could only be counted by reading session transcripts. Now:
  - **`antibody friction [--days N]` prints the cost and the checks.** Per 100 sessions: task-list reminders sent to subagents, `test` and `intended` notes, refusals that today's rules would pass or that a note disputed, characters said to the model, forced extra turns (refusals, Stop blocks, notes) and rewrite messages. Then what must not get worse: logged stdin-hang refusals still refused, known fixes still handed back, failures per 100 sessions before and after each fix, notes on recovered failures, and reminders followed by a list update. It reads the event log and changes nothing.
  - **The log records what antibody says.** Each message to the model is a `said` event (which message, how many characters, to which agent), each session start is a `session` event, and rule hits, slow calls, recoveries and stalls now carry the subagent's id as failures already did. The review's report leaves these bookkeeping events out, so its numbers compare with earlier reviews. Numbers that need them start from this release; `friction` says which those are.
- **Task-list reminders go only to the session that owns the list** ([#30](https://github.com/MichaelLeeHobbs/antibody/issues/30)). A subagent shares its parent's session id, so its commits were judged against the parent's list: 43% of reminders went to subagents, which can't update that list, and none led to an update. Now:
  - **A subagent is never reminded,** and its own task list no longer resets the session's clock.
  - **Each reminder the list doesn't answer doubles the wait for the next** (15, 30, 60 minutes and so on). One long session had been reminded 48 times. Updating the list starts over.
- **An issue's own rule no longer makes it recurring** ([#35](https://github.com/MichaelLeeHobbs/antibody/issues/35)). Status counted every event that matched an issue's `when`, so with a command matcher that names no kind, the blocks, warns, shadow hits and rewrites of the rule that fixed the issue read as the issue coming back, and the review was told to strengthen a fix that was holding. One issue fixed by a deny rule showed 72 sightings after its fix; 66 were that rule acting. Now a sighting is a `failure`, `timeout`, `stall` or `interrupt` that matches, or a matching event of a kind the issue's own `when.kind` names (an issue about a slow command lists `slow` and keeps counting it). Every other kind stops counting for a matcher that names none: an ask, a slow call, an expected non-zero exit, a task-list reminder. So an issue about a slow command whose `when` has no `kind` no longer counts slow calls until `"kind": "slow"` is added to it. `antibody issues` and `antibody report` both count this way (`antibody friction` already left rule hits out, and its numbers don't change), so an issue that read `recurring` only because its rule kept firing now reads `watching` or `fixed`, and its counts drop.
- **The log says where each event came from, and `friction` shows what `learned.md` costs** ([#36](https://github.com/MichaelLeeHobbs/antibody/issues/36)). In 3.7 days of one install's log, 77% of failures happened in subagents, and of the failures matching an issue that `learned.md` names, 83% were the first of their kind in their session or subagent. Those numbers came from a one-off script. Nothing a session sees changes. Now:
  - **Every event a hook logs carries `agent_type`** (when Claude Code gives one) **and `call`,** the call's `tool_use_id`, so a rule hit, the failure of the same call and what antibody said about it can be joined.
  - **The `session` event carries `learned`,** the size of `learned.md` in characters at that start, and a new `SubagentStart` hook logs an `agent` event (session, subagent id, type) and says nothing. `agent` is bookkeeping, so `antibody report` reads the same as before.
  - **`antibody friction` has a `learned.md` section.** What it loads: characters per session start, and subagent starts by agent type. It doesn't work out a total, because which agent types load `learned.md` is Claude Code's choice and isn't in the log. Then, for each issue id a line names (`AB-0000` in a list item): its failures in the window, by main session or subagent, and by first of that issue in its session or subagent or repeat. Lines that name no issue are counted as "no issue named". On a log from before this release it says what it can't measure.
- **A rule can match any tool's input, and the pre-call hook covers Grep, Glob, Agent, Task and MCP tools** ([#37](https://github.com/MichaelLeeHobbs/antibody/issues/37)). Rules could see only shell commands and file paths, and 61% of the failures matching an issue that `learned.md` names were on other tools. No shipped rule names the new tools or uses the new keys, so shipped rules act as before. A rule or guard of your own with `tools: ["*"]` now also runs on the newly covered tools: its shell-command checks still see only Bash and PowerShell (on any other tool a `command` field is an input field, and nothing is ever rewritten), but a `filePath` rule now also sees a covered tool's `file_path`, a guard's code now also runs on those calls, and a data rule with an empty `match` now fires on every call that isn't a shell command. Read stays uncovered: it is the most used tool, and no rule can prevent a wrong path. Now:
  - **`match.input` and `match.notInput`** hold a regex per field of the call's input: every `input` field must match and no `notInput` field may (a string as it is, any other value as JSON, a missing field as an empty string). On a tool that isn't a shell, a rule with an empty `match` fires on every call of its tools.
  - **A `tools` entry may hold `*`** as a glob over the tool name (`mcp__*__start_session`), because an MCP tool's name carries a server id that differs per install.
  - **`scope.agent`** limits a rule to the main session (`"main"`), to subagents (`"subagent"`) or to agent types matching a regex.
  - **Cases can name a tool, an input and an agent:** `{ "tool": "Grep", "input": { "path": "web/node_modules" }, "agent_type": "Explore" }`. A case on a tool or from an agent the rule doesn't cover now passes, so a case that names a tool outside its rule's `tools` no longer fires. A case that gives a `command` runs on the rule's first shell tool, wherever that sits in `tools`.
  - **On these tools a rule can deny, ask or warn.** `rule add` refuses a `rewrite` on a tool that isn't a shell, and it now refuses an unknown `match` key, `scope` key or action, and a `match`, `tools` list or `scope.agent` of the wrong shape, naming it. An unknown match key used to be ignored, which left the rule matching every stage of every command. `guard port` checks its rules the same way.
  - **A hit logs only what its rule names of another tool's input:** the fields in the rule's `match.input` and `match.notInput`, and the file path when the rule has `filePath`, redacted and trimmed, with the agent's id and type. An Agent prompt, an MCP payload or an MCP tool's own `command` never reaches the log unless the rule names that field. Bash and PowerShell hits still log the command, and Write, Edit, MultiEdit and NotebookEdit hits the file path.
  - **`replay` and `friction` judge these rules too.** They rebuild a logged call from its command, file, logged input fields and agent, so `replay` covers calls to every tool (its summary says "calls" where it said "commands", and the same call from the main session and from a subagent counts twice), and `friction`'s T3 no longer counts a refusal by an agent-scoped rule as one today's rules would pass.
  - **A call to a tool no rule names costs little more than Node starting.** The hook keeps the tools that rules name in `state/tools.json`, rebuilt when a rule file, a guard, `config.json` or the plugin changes, and leaves before loading the rules when the tool isn't there. Shell and file-write calls always load them.
  - Not yet seen in a real session: that Claude Code runs a plugin's pre-call hook for every tool the new matcher names, inside subagents too.

By hand: nothing.

## 0.10.0 (2026-12-03)

- **The scheduled review can write its own files** ([#25](https://github.com/MichaelLeeHobbs/antibody/issues/25)). `antibody schedule` told you to run `claude -p "/antibody:review" --permission-mode acceptEdits`. Claude Code protects everything under `.claude`, and in `acceptEdits` mode an unattended run has every write there refused; allow rules can't approve them. Now:
  - **`antibody schedule` recommends Auto mode on every OS.** First choice is the desktop app's scheduled task with the data folder as its folder and permission mode Auto. Without the app, the Task Scheduler, cron and launchd commands run `--permission-mode auto`. The Windows command uses `-Force`, so it replaces the old `antibody-review` task.
  - **`antibody doctor` checks the review actually worked.** It reads the newest review runs' transcripts and warns when the newest one was refused writes to the data folder or couldn't sign in, with the fix for the cause: an invalid `ANTHROPIC_API_KEY` set for the job, or an expired `claude` CLI login. It also warns when a Task Scheduler task, cron line or launchd agent runs the review in a mode that can't write (taking `permissions.defaultMode` into account when the job names no mode), and notes a disabled one you can remove. These are `WARN` lines, not failures, so a review run by hand still goes ahead; the review puts them first in its summary.
  - **`antibody permissions` no longer adds `Edit` allow entries for a data folder under `.claude`,** since they can't take effect. It says so and lists any it added before, which you can remove. A data folder elsewhere (`ANTIBODY_HOME`) still gets them.
- **Sessions answer every failure, and are asked when they can** ([#27](https://github.com/MichaelLeeHobbs/antibody/issues/27)). From Nov 25 to Dec 2, only 29% of failures got a note (31% even when antibody had logged the call that fixed it), against 97% for stalls, which ask for an answer on the spot. About half the prompts were for the person's own test and lint runs, which agents had been told not to report. Now:
  - **Notes have a type.** `antibody note <id> --type fix|test|intended "<text>"`, `fix` by default; the text prefixes `test:` and `intended:` set it too. The review learns only from `fix` notes, and leaves events answered as `test` or `intended` out of its input. Older notes that start with those prefixes, or are just "intended", count the same way.
  - **The recovery asks for the note.** When the call that worked runs, antibody says so and gives the note command for the failed event. It stays quiet when the failure matched a known issue or already has a note.
  - **A Stop check catches what's left.** At the end of a turn, failures and timeouts in this session with no note (directly, or on their recovery) are listed once, each with its note command, and the turn continues so they can be answered. The same events never block twice, and a known issue's failure is skipped. A subagent is asked about its own failures when it finishes (`SubagentStop`), not its parent. `"noteCheck": false` in `config.json` turns it off.
  - **The failure and stall prompts offer `--type test` and `--type intended`.**
  - **The report shows the note rate** by category (failures, failures with a recovery, stalls; known-issue failures aren't counted) and lists failures that recovered with no note, with the call that worked next as the likely fix.

By hand: if a Task Scheduler task, cron line or launchd agent runs the review with `--permission-mode acceptEdits`, move it to Auto mode. The simplest is the desktop app's scheduled task (prompt `/antibody:review`, the data folder as its folder, permission mode Auto); then remove the OS job. `antibody schedule` prints both, and `antibody doctor` names any job still in the old mode.

## 0.9.0 (2026-11-23)

- **Rules block only what really fails** ([#22](https://github.com/MichaelLeeHobbs/antibody/issues/22)). In the week to 2026-11-23, 296 of 359 blocks came from four `git-bash-windows` rules that matched characters without looking at shell quoting. Almost all of those commands would have worked. Now:
  - **`gbw.heredoc-risky-body` fires only when the delimiter is unquoted.** A quoted delimiter (`<<'EOF'`, `<<"EOF"`, `<<\EOF`, `<<E'OF'`) keeps the body literal, and a backslash counts only where bash changes it (before `$`, a backtick, `\` or a newline).
  - **`gbw.heredoc-writes-file` allows a quoted-delimiter heredoc and only warns on an unquoted one.** It no longer denies.
  - **`gbw.sed-in-place` fires only when a pattern uses a `$` anchor or works across lines** (`N`, `\n` in a regex). `sed -i 's/foo/bar/g' f` passes. A `\n` in the replacement, the `$` last-line address and `s/\r$//` (which strips CRs, and works) don't count.
  - **`gbw.node-eval-risky` fires only on a backtick or `${` outside single quotes** in the `-e`/`-p` script. Single-quoted scripts, and `\n` inside double quotes, pass.
  - Replayed over that week's log, 70 of the 359 blocks would still fire. They are hangs, unbounded loops, `$`-anchored `sed -i` edits on CRLF files and known tool misuse.
- **In auto mode an ask steps aside instead of denying.** Auto mode is Claude Code's default now. antibody turned every ask into a deny there, so an ask rule never let anything through, even after you approved the action in chat. Now an ask in auto mode makes no decision: its message reaches Claude as a warning, and Claude Code's own permission checks decide. It is logged as `warn`. In `bypassPermissions`, `dontAsk` and modes antibody doesn't know, an ask is still refused.
- **Settings protection is an opt-in pack.** `core.protect-settings` came from no recorded failure, and Claude Code's permission flow already covers settings edits. It is now `protect-settings.write` in the new `protect-settings` pack, off by default. `"protect": { "settings": ... }` in `config.json` still picks ask or deny when the pack is on. A `ruleState` entry for `core.protect-settings` no longer matches anything; rename it to `protect-settings.write`.

By hand: only if you want antibody to keep guarding settings edits: add `"protect-settings"` to `packs` in `config.json`.

## 0.8.0 (2026-11-10)

- **The review fixes things itself and no longer hands you commands.** Its proposals asked you to decide on fixes for tools you may never use ("make twg-json print query results in one shape"). Now:
  - **It applies code patches to antibody's own files:** local guards and the agent helper scripts in `~/.claude/bin`. `antibody apply` backs the files up, runs `antibody test` and the patch's own checks, and puts everything back if either gets worse. A patch to a helper script must carry a check that runs it and matches its output (`"checks": [{ "run": [...], "expect": "regex" }]`), or `apply` refuses it.
  - **`core.confirm-apply` asks only for patches that reach outside antibody's files,** such as `~/.claude/CLAUDE.md`, and names those files. Patches to the data folder and `~/.claude/bin` run unattended.
  - **Learned rules go in `learned.md`, never CLAUDE.md.** When a CLAUDE.md line is wrong, the review writes the corrected rule in `learned.md` and lists the stale line in its review file.
  - **The summary says what it fixed in plain words.** It asks only what needs your authority (permissions, security, settings, policy, or an edit outside antibody's files), and applies open patches from earlier runs.
- **Examples are generic.** The README's sample rule and code comments no longer use one person's tools.
- **Installing takes three steps and one command of yours.** Setup used to show a JSON block, a read-only permissions listing, the whole `antibody schedule` text and a paragraph on updates, then ask whether to edit CLAUDE.md. Now:
  - **`permissions --apply` also adds the `@~/.claude/antibody/learned.md` line to `~/.claude/CLAUDE.md`** when no line imports antibody's `learned.md` (a full-path import counts). It backs CLAUDE.md up first, as it does settings.json. `antibody permissions` lists the missing line with the missing entries.
  - **`/antibody:setup` asks nothing.** It runs `init` and `doctor`, gives you the `permissions --apply` command with one sentence on why it's yours, and mentions the daily review in one line. It no longer runs `antibody schedule` or explains updates unless you ask.
  - **`antibody init` prints 8 lines, not 29:** the data folder and packs, then the `permissions --apply` command on its own line and what it changes. The JSON block is gone (`antibody permissions` lists the entries), and so is the optional `cd "<folder>" && git init` line, which is a syntax error in Windows PowerShell 5.1.
  - **The README's Install section is the three steps** (install, `/antibody:setup`, the one command). The by-hand steps moved to "Setting up by hand".
- **Every update command antibody prints works where it tells you to run it.** The update notice strung both commands into one sentence ("run in a terminal: A, then B"), and the By-hand notice, `doctor` and `whats-new` told you to run `antibody whats-new --seen` in a terminal, where the bare `antibody` isn't on PATH. Now:
  - **The update notice, `update-check` and `doctor` print the two `claude plugin` commands one per line,** each pasteable as-is into PowerShell 5.1, cmd or bash, and say to start a new Claude session afterwards so the new version loads.
  - **The By-hand notice leads with the step** ("antibody is now 0.7.0 and has a step for you: ...") and then says how to confirm it: tell Claude, or run the printed `node "<plugin folder>/bin/antibody.mjs" whats-new --seen`. An `antibody <command>` inside a changelog's By-hand line is printed in that full form too. `whats-new` and `doctor` give the same full-path commands.
  - **Claude's instruction under the notice is one line.**
  - **The README's Updating section is the two commands and the restart,** then one paragraph on By-hand steps. How the check works is in a collapsed block, and auto-update is its own optional section with a recommendation to leave it off.

By hand: nothing. If you already added the learned.md line yourself, `permissions --apply` leaves CLAUDE.md alone.

## 0.7.0 (2026-11-05)

- **An approved fix to a local guard no longer needs a hand edit.** Guards are code, so the review can't change them, and on 2026-11-05 an approved one-line fix came back as a diff to type in. Now:
  - **The review ports guards into data rules,** which it can fix itself. `antibody guard port <guard id> <rules.json>` checks candidate rules against their own cases, against each other, and against the guard on every command logged in the last 90 days; a verdict that differs from the guard's must be asked for by a case. `--apply` adds the rules in the guard's state (enforced checks stay enforced) and retires the guard. The review tries a port before proposing a guard edit.
  - **Data rules can say "or" and "not".** New `match` keys `any` and `not` hold sub-matches on the same stage, so a guard check like `a && (b || c) && !d` is one rule.
  - **What stays tier 2 is a ready patch.** The review writes each proposal (guard logic that needs code, helper scripts, `~/.claude/CLAUDE.md`) to `reviews/proposals/<date>-<n>.json`, and its summary gives one command per proposal: `antibody apply <date> <n>`. It shows the diff, backs the files up, applies the patch and runs `antibody test`, putting the files back if more rules fail. A new core rule, `core.confirm-apply`, asks you before a Claude session can run it and refuses in auto mode.
- **`replay --before` uses the snapshot's own rule states.** It used to apply today's `config.json` states to the snapshot's rules as well, so after a guard or shipped rule was retired, the replay listed changes that weren't real.

By hand: nothing.

## 0.6.0 (2026-11-05)

- **What's new stays on screen until you say you've read it.** After an update, a release with a "By hand" step shows that step at every session start until you run `antibody whats-new --seen` (or tell Claude you've read it; antibody asks you before Claude can confirm, and refuses in auto mode). A notice shown a few times a day could be used up by sessions nobody watched, so a step you had to take could go unseen. A release with nothing to do by hand shows once. `antibody whats-new` prints the notes since the release you last confirmed (`--all` for every release), and `doctor` notes a step you haven't confirmed.
- **`antibody schedule` recommends the desktop app's scheduled task first,** which runs under the app's login. A task the OS starts runs the `claude` CLI, whose own login can expire and fail the run with "OAuth session expired"; `schedule` now says so and how to get a lasting token.
- **The Windows schedule command works in PowerShell.** The old `schtasks` line escaped quotes the cmd.exe way, which PowerShell doesn't understand. It's now a `Register-ScheduledTask` command that sets the working folder, runs on battery and catches up a missed run.

By hand: if your review still runs weekly (a desktop-app scheduled task, cron or Task Scheduler entry from before 0.4.0), make it daily; `antibody schedule` shows how.

## 0.5.0 (2026-11-03)

- **The update notice and review reminder now show in the desktop app.** The desktop app doesn't display a hook's `systemMessage`, so in 0.4.0 they reached only the CLI. The text now also goes to Claude, which mentions it in one line at the end of its first reply. Claude still doesn't run the update or the review unless you ask.
- **Each notice shows in up to 3 new sessions a day instead of 1.** A session started by another session or a script could use up the single daily showing where nobody saw it. A new release starts the count again.
- **A stale task list gets a reminder.** A long run could finish three PRs while its task list still showed step one, so the person checking in saw no progress. antibody now notes when a session last updated its list (TodoWrite, the Task tools, or the desktop app's `update_plan`). A commit, push, PR create/merge or Jira transition that lands after 15 minutes without an update reminds the model to update it, once per 15 minutes, and logs a `stale-plan` event. Sessions with no list hear nothing. `"stalePlanMs"` in `config.json` sets the window; 0 turns it off.

By hand: nothing.

## 0.4.0 (2026-11-03)

- **antibody tells you when a new release is out.** Claude Code doesn't update plugins from marketplaces outside Anthropic's own, or even light up the Update button for them. So once a day a new `SessionStart` hook looks up the latest version on GitHub (one GET of `plugin.json`, in its own process), and the next session start names the new version and the two commands to run. It never installs anything. `antibody update-check` checks right away and `doctor` shows the result. Off with `"updateCheck": false` in `config.json`, `ANTIBODY_NO_UPDATE_CHECK=1` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. The README has a new Network section.
- **`antibody bug` and `/antibody:bug` report a problem with antibody itself.** Only when you ask: Claude drafts the issue with your version, OS, packs and `doctor` output, with your home folder and secrets taken out, and shows you all of it. `antibody bug --submit <file> --title <t>` files it on GitHub with your `gh` login. A new core rule, `core.confirm-bug-report`, asks you before that runs (and before any `gh issue create` aimed at this repo), and refuses in auto mode.
- **The review runs daily.** `/antibody:review` is written for a daily run: it still reads a rolling week (so shadow rules can collect hits for promotion), stops after one line when nothing new happened, compares with the previous review, and gives an unanswered question 3 days before applying its default. Setup shows the `antibody schedule` command. When the review hasn't run for two days, session start reminds you (once a day; `"reviewReminder": false` turns it off), and `doctor` shows when it last ran.
- **`doctor` checks the plugin's files.** Releases ship `.claude-plugin/files.json`, a SHA-256 for every file (line endings folded, so Windows checkouts match). `doctor` notes any file that differs or is missing, and `doctor --online` also checks the manifest against the copy published at the release tag. `doctor` now shows the version, the last update check and the last review too.
- **`npm run release -- <x.y.z>`** prepares a release: bumps both version files, dates the changelog and writes the manifest. Committing, merging and tagging stay manual.
- **Auto-update is now an informed choice, not a setup step.** The README explains how to turn it on and what it means (new code that runs on every tool call, installed without review). `/antibody:setup` no longer pushes it.

By hand: nothing. To get updates without asking, see "Want updates without asking?" in the README.

## 0.3.0 (2026-11-02)

- **`antibody permissions [--apply]`** merges antibody's permission entries into `~/.claude/settings.json` for you. Without `--apply` it lists what's missing; with it, it backs the file up and adds only the missing entries. Run it in your own terminal: from a Claude session it asks you first, and in auto mode it is refused. `--file <path>` picks another settings file.
- **`init` no longer prints the version-pinned `Bash(node ".../<version>/bin/antibody.mjs" *)` entry.** It stopped matching on every update; `Bash(antibody *)` covers it. `permissions` lists any old ones it finds.
- **Reading `settings.json` from an inline script is no longer blocked.** `node -e` or `python -c` that only reads the file passes; one that writes still asks.
- README: install from a terminal with `claude plugin ...`; the `/plugin` slash commands may not install anything in the Desktop app.

By hand: optional. If your `settings.json` has a `Bash(node ".../antibody.mjs" *)` entry from an older `init`, you can delete it.

## 0.2.0 (2026-11-02)

- **The review only fixes Claude's own failures.** A defect in your project (code, dependencies, CI, infrastructure) is reported once as "This is not an AI failure. It is a <project> issue…" under a new "Not Claude's" section, and archived. The review no longer investigates root causes, writes repo-fix briefs or files cards for it. Issues that hold both get split: Claude's part stays. Steps 4, 8, 10 and 11 apply the test, and "Repo fixes" is now only for Claude failures whose fix lives in a repo.
- **`antibody issue archive <id> [--project] <why>`** closes an issue by hand. It clears the issue's matcher, because archived issues still match events and would keep handing back their fix. `--project` marks it `"cause": "project"` and retires the local rules that name it. `issues --all` shows these as `closed` or `project`.
- **An `ask` is refused where no person would see it** (auto mode, `bypassPermissions`, `dontAsk`), so core's settings and guard protections can't be settled silently.
- **Removed `migrate`.** The failure-ledger setup it imported had no other users.

By hand: nothing. The next review checks imported issues once and archives any that were project defects.

## 0.1.1

- `antibody` command on PATH (`bin/antibody`, `bin/antibody.cmd`), `/antibody:setup`, and a `Bash(antibody *)` permission that survives updates.

## 0.1.0

- First release: capture, recall, rules with shadow mode, and the review.
