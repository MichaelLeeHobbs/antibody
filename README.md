<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <img alt="antibody: an immune system for Claude Code's tool mistakes. It catches a failed call once, learns the cure, and stops it next time, often before it runs. On one install, one learned fix took worktree command failures from 99.1 to 1.5 per 100 sessions. What Claude sees: grep with no file is refused before it can hang, with the reason and the fix; a cat > /dev/null that would hang is dropped from the front of a command and the rest runs; a Read of a missing file gets the tracked files with that name." src="docs/assets/hero-light.svg" width="100%">
</picture>

# antibody 🦠💉

> **You:** It's been eleven minutes. What's going on?
>
> **Claude:** Oh, my bad! My `grep` didn't have a file, so it was waiting on stdin. I would have sat here until the heat death of the universe. 🙂
>
> **You:** 😐

Makes you want to #@!$ scream, doesn't it?

And it's never just the once. It's the `--id` flag that was never a flag, for the fourth time this week. It's the heredoc that ate a backtick and turned your file into modern art. It's `tail -5 a.log b.log`, said with total confidence. It's the same retry, three times in a row, each one hopeful that this time the laws of physics will be different.

**Friends, there is a cure. It's called antibody.** *(Side effects may include fewer apologies, shorter sessions, and an unfamiliar feeling of calm. Ask your doctor if antibody is right for you. Your doctor is `antibody doctor`.)*

antibody is a Claude Code plugin that gives Claude an immune system for its own tool mistakes. It catches a failure the first time, remembers the cure, and hands it back the next time, often before the bad command even runs. The `grep` that would have waited forever is refused before it runs, with a note telling Claude to name the file.

**[Real numbers](#does-it-work-real-numbers)** · **[How it works](#how-the-immune-system-works)** · **[Install](#install)** · **[Packs](#packs)** · **[Reference](#reference)**

## Does it work? Real numbers

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/stats-dark.svg">
  <img alt="On one install, Nov 2 to Dec 7 2026: 7 of 8 learned fixes cut their failures per 100 sessions by more than half; worktree command failures went from 99.1 to 1.5; over-cap subagent launches from 56.5 to 0; 51 root causes filed by the review, 6 since archived." src="docs/assets/stats-light.svg" width="100%">
</picture>

Measured on the maintainer's install, Nov 2 to Dec 7, 2026: 255 sessions, 1,502 failed tool calls.

| | Number | Where it comes from |
|---|---|---|
| Fixes that held | 7 of the 8 fixes `antibody friction` lists cut their failures per 100 sessions by more than half. Four of them: compound commands in an isolated worktree 99.1 → 1.5 (114 failures in 115 sessions, then 2 in 134); subagent launches past the concurrency cap 56.5 → 0; `git show` paths mangled by Git Bash 13.3 → 0; shell `grep` on a guessed path 59.3 → 10.4 | `antibody friction` G3 |
| A fix that didn't | `cat`/`ls` on guessed paths: 62.6 → 59. Rules can't stop a wrong guess. Since 0.11.0 a Read, Grep or Glob on a missing path gets the tracked files with that name; shell `cat` and `ls` don't yet | `antibody friction` G3 |
| Hangs stopped | 26 commands that would have waited on stdin until killed, refused before they ran. 21 of them were a do-nothing `cat > /dev/null` in front of the real work, which 0.11.0 now drops so the rest runs; the other 5 are still refused | event log; [CHANGELOG](CHANGELOG.md) 0.11.0 |
| Learning | 51 root causes filed (6 since archived) and 13 local rules written by 23 review runs | data folder; `antibody issues`, `antibody rules` |
| Answers | 88% of failures answered with a one-line note in the last 7 days (failures that matched a known issue, or that the hook classed as a test run or a probe, aren't asked about and aren't counted) | `antibody report` |
| Cost | each hook run is a Node process: 54 ms for a tool no rule names, 74 ms for a covered one (every shell and file-write call), of which Node's own start is 49 ms; a shell call or a Read also runs the after-call hook | [docs/design.md](docs/design.md) (medians of 15 runs, one Windows machine) |
| Tested | 327 tests, all passing; CI runs them on Linux, macOS and Windows | `node test/run.mjs` |

## How the immune system works

| Stage | What antibody does |
|---|---|
| **Capture** | Hooks log every failed, interrupted, timed-out or slow tool call, and the session answers each with a one-line note. A Read or shell result too large to be useful is logged too, and the cheaper form named once. |
| **Recall** | A failure that matches a known issue gets its fix handed back in the same turn; a Read, Grep or Glob on a missing path gets the tracked files with that name. |
| **Prevent** | Before a command runs, a rule can rewrite it, refuse it and name the right form, ask you, or warn. |
| **Hint** | A lesson about one tool or command reaches an agent once, the first time it uses it, and is loaded nowhere else. |
| **Learn** | A daily review turns failures and notes into issues, and into rules and hints that must pass their own test cases. |
| **Tolerate** | New rules start in shadow and act only once real traffic shows they're right; rules that misfire get demoted. |

<details>
<summary>Each stage in full</summary>

| Stage | In full |
|---|---|
| **Capture** 🔬 | Hooks log every failed tool call, interrupted call, killed background task and slow call to an event log. Sessions keep no log of their own. Their one duty is to answer each failure with a one-line note: the fix, or `--type test` (a test, lint or typecheck run doing its job) or `--type intended`. antibody asks when the call that worked runs, and once more at the end of the turn for any failure still unanswered. When a session commits, pushes, opens a PR or moves a card while its task list has sat unchanged for 15 minutes, it is reminded to update the list, so the progress you check isn't stuck on step one. Subagents aren't reminded (the list isn't theirs), and a reminder that changes nothing doubles the wait for the next. A Read or shell result of 20,000 characters or more (`largeOutputChars` in `config.json`; 0 turns this off) is logged, and the first of each in a session or subagent comes with the cheaper form to use next time. It is never refused or shortened. |
| **Recall** 🧠 | When a call fails and the failure matches a known issue, antibody hands the fix straight back to the model in the same turn. That works in subagents too. When a Read, Grep or Glob fails because its path doesn't exist, antibody also names up to three tracked files or folders that do have that name (it asks git in the repository that holds the path asked for, which may be another checkout than the working directory's, such as a second worktree), so the next call is the right one and not a search. |
| **Prevent** 🛡️ | Before a shell command runs, rules can **rewrite** it (a certain, mechanical fix), **deny** it (naming the right form), **ask** the person (in auto mode antibody steps aside and leaves the call to Claude Code's own permission checks; in modes that never check, the ask is refused), or **warn**. Rules can also deny, ask or warn on a file write, a Grep, a Glob, an Agent call or an MCP tool call, by its input (see "Your own rules"). |
| **Hint** 💡 | A rule can also be a **hint**: its message reaches a session or a subagent once, with the first call that matches its trigger (a tool, or a shell command's name), and never again there. The text arrives with that call's result, so a hint informs the calls after it and does not stop the first one. What antibody learned about a tool reaches the agent that uses it, and is loaded nowhere else. |
| **Learn** 📚 | A review command turns recent events, the "what worked next" pairs and session notes into issues and new rules. What it learns about one tool or command becomes a hint; only knowledge with no trigger goes in `learned.md`, the short list every session loads. A `learned.md` line that has a trigger is moved to a hint: the line leaves when its hint is promoted, and comes back if the issue's failures rise (see "The review"). |
| **Tolerate** 🧘 | New rules start in **shadow** mode: they log what they would have done, and act only once real traffic shows they're right. Rules that misfire get demoted, because an immune system that attacks the host is called an autoimmune disease. |

</details>

## Install

You need Claude Code and Node 18 or later (CI runs the suite on Linux, macOS and Windows). Three steps:

1. **Install the plugin** from a terminal (PowerShell, cmd or bash), not inside a Claude session:

   ```
   claude plugin marketplace add MichaelLeeHobbs/antibody
   claude plugin install antibody@antibody
   ```

   `claude plugin list` should now show `antibody@antibody` as enabled. If adding the marketplace fails while cloning (git trying SSH without your keys), use `claude plugin marketplace add https://github.com/MichaelLeeHobbs/antibody.git`. In the terminal Claude UI, `/plugin install antibody@antibody` works too.

2. **Start a new Claude session and run `/antibody:setup`.** The CLI and the desktop app's Code tab both work; they share `~/.claude`. Setup creates the data folder, checks the install, and asks two things once: whether the daily review may run by itself, and whether antibody may ask you weekly to send a field report (see **Field reports** under [Reference](#reference)).

3. **Let new versions arrive by themselves (recommended).** Run the `auto-update on` command that setup prints, in your own terminal. New versions then arrive by themselves, and one can run before you have read what changed. `auto-update off` turns it off again, and antibody works without it: it then tells you when a release is out (see **Updating** under [Reference](#reference)).

That's all. Each session gets antibody's learned rules at its start, and the one-line notes it writes need no approval. If you said yes to the review, a session start opens it in the background when there is something to review, at most once a day (see **The review runs by itself** under [Reference](#reference)). If you would rather schedule it yourself, `antibody schedule` prints how. For a server nobody sits at, see **A machine nobody sits at** under [Reference](#reference).

Optional: `node "<plugin folder>/bin/antibody.mjs" permissions --apply`, in your own terminal (setup prints it with the real path). It backs up `~/.claude/settings.json` and `~/.claude/CLAUDE.md`, then adds deny entries that keep sessions out of your settings and antibody's log and guards, an allow entry for every `antibody` command, and the line that loads the learned rules, which reaches subagents too. It turns auto-update on as well, unless you turned it off yourself or add `--no-auto-update`. It only adds, never removes or changes your entries. It's yours to run because it changes your own settings: Claude Code's permission flow decides whether a session may do that (the opt-in `protect-settings` pack adds an antibody ask on top).

To do it all by hand instead, see **Setting up by hand** under [Reference](#reference), which also has **Updating**.

## Packs

| Pack | What it does |
|---|---|
| `core` (always on) | Protects antibody itself: a session can't edit the plugin's files, the event log or local guards, disable the plugin, file a bug report, confirm an update's what's-new notice, or let the review run by itself without you. Edits to the plugin's files and the event log are refused outright; the rest ask you, which in auto mode means a warning and Claude Code's own permission checks decide. Refuses commands that would hang reading stdin (`grep pattern` with no file, `sort -u` with nothing piped in). |
| `git-bash-windows` | For Windows with Git Bash: refuses the forms bash really mangles: a heredoc with an unquoted delimiter whose body holds backticks, backslashes or `${`; and an inline `node -e` with a backtick or `${` outside single quotes. Warns on an unquoted heredoc that writes a file. Rewrites `tail -5 a b` to `tail -n 5 a b`. |
| `windows-orphans` | After a background task is stopped on Windows, it names node processes still holding a port. |
| `protect-settings` (opt-in) | Asks you before a session edits `settings.json` or `settings.local.json`, or runs `permissions --apply` or `auto-update on|off` (reading is fine). This is access control rather than a failure rule, and Claude Code's own permission flow already covers it, so it's off unless you add it. |

Turn packs on in `config.json` (`"packs": ["git-bash-windows"]`). Switch any single shipped rule with `antibody rule demote|retire <id>`, except the few that ask before something only you say yes to: sending a field report, the weekly ask for one, and a review that runs by itself.

## Reference

Everything else, one click away.

<details>
<summary><b>Updating</b>: by itself after one command, or by hand with two</summary>

### Updating

**Let Claude Code do it (recommended).** Run this once, in your own terminal (setup prints it with the real path):

```
node "<plugin folder>/bin/antibody.mjs" auto-update on
```

New versions then arrive by themselves, and one can run before you have read what changed. Claude Code looks for one in the minutes after a session starts, and your next session uses it. `auto-update off`, run the same way, turns it off again. The command sets `autoUpdate` on antibody's entry under `extraKnownMarketplaces` in `~/.claude/settings.json`, after a backup. It also sets `FORCE_AUTOUPDATE_PLUGINS=1` under `env` there, because the desktop app switches plugin updates off in its sessions. Any other marketplace you have on auto-update then updates in the desktop app as well. If you use only the terminal, Claude Code's own switch does the job too: `/plugin` → Marketplaces → antibody. antibody can't turn it on for you: Claude Code leaves that to you or your admin.

`DISABLE_AUTOUPDATER=1`, `DISABLE_UPDATES=1` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turns it off for every plugin, unless `FORCE_AUTOUPDATE_PLUGINS=1` is set as well. If you have set one of the three yourself, in your settings or your terminal, the command leaves it in charge and says so. `antibody doctor` says whether it is on.

**Or update by hand.** While auto-update is off, antibody says at a session start when a new release is out, once a week at most (the CLI shows it on screen; in the desktop app, Claude mentions it at the end of its first reply). To update, run these in your own terminal:

```
claude plugin marketplace update antibody
claude plugin update antibody@antibody
```

Then start a new Claude session (or run `/reload-plugins`) so the new version loads.

Either way your data folder, settings and learned rules carry over.

If a release needs something from you, the next session start says what, and keeps saying it until you confirm. If it needs nothing, antibody says nothing; `antibody whats-new`, from Claude, shows what the last update changed. Releases from before you installed antibody are never mentioned. Once it's done, tell Claude (antibody asks you to approve that), or run the `whats-new --seen` command the notice prints. Every release is listed in [CHANGELOG.md](CHANGELOG.md); "By hand" there is that step.

<details>
<summary>How the update check works</summary>

antibody looks for a newer release once a day, in its own process, with a GET of `plugin.json` from GitHub. It never installs anything. What it says depends on auto-update:

- **Never turned on:** in one session a week at most, the newest release by then, the command that turns auto-update on, and the two commands to update by hand.
- **Turned off by you,** or by one of the first two variables above: the same, with only the two commands. (The third turns this check off too.)
- **On:** nothing, unless your install has stayed behind for a week. Then it says that auto-update doesn't seem to be working, with the two commands.

From Claude, `antibody update-check` checks now and `antibody doctor` shows the result. Turn the check off as **Network** below says.

An old `Bash(node ".../<version>/bin/antibody.mjs" *)` permission entry from before 0.3.0 stops matching after an update; `Bash(antibody *)` replaces it, and `antibody permissions` lists any that are left so you can delete them.
</details>

</details>

<details>
<summary><b>Setting up by hand</b>: what <code>/antibody:setup</code> does, step by step</summary>

### Setting up by hand

`/antibody:setup` runs these for you.

1. **`antibody init`** creates the data folder (`~/.claude/antibody`, or `$ANTIBODY_HOME`) and picks packs for your OS. Claude Code puts the plugin's `bin/` on PATH for its Bash tool, and some versions do the same for PowerShell. If the shell says `antibody` isn't found, or you're in your own terminal, use `node ~/.claude/plugins/cache/antibody/antibody/<version>/bin/antibody.mjs` in its place.
2. **`antibody permissions`** (optional) lists what `--apply` would add: the permission entries for `~/.claude/settings.json` and the `@~/.claude/antibody/learned.md` line for `~/.claude/CLAUDE.md`. Add them by hand (merge the entries into your existing `allow` and `deny` lists), or run it again with `--apply`, in your own terminal, to back the files up and add them. That turns auto-update on too, unless you add `--no-auto-update`.
3. **`antibody doctor`** checks the install.
4. **`antibody review --question`** asks once whether the review may run by itself; answer with `antibody review --auto on` or `--auto off`. To schedule it yourself instead, `antibody schedule` prints the command for your OS. Either way it runs the `claude` CLI in Auto mode, which needs its own login. A daily run means a mistake Claude made today has a fix or a rule by tomorrow.
5. **`antibody share --question`** asks once whether antibody may ask you weekly to send a field report; answer with `antibody share --on` or `--off`, or not at all (see **Field reports** below). If you skip it, your first session start asks instead.

</details>

<details>
<summary><b>Your own rules</b>: the rule format: match keys, actions, scope, test cases, hints</summary>

### Your own rules

Data rules live in `rules/*.json` in the data folder. The review adds them, and you can too:

```json
{
  "id": "mycli.show-positional",
  "tools": ["Bash", "PowerShell"],
  "match": { "name": "mycli", "command": "\\btask\\s+show\\b", "hasFlag": "--id" },
  "action": "rewrite",
  "rewrite": { "dropFlag": "--id", "keepValue": true },
  "message": "`mycli task show` takes ids positionally.",
  "state": "shadow",
  "issue": "AB-0004",
  "cases": {
    "fire": [{ "command": "mycli task show --id T-1", "to": "mycli task show T-1" }],
    "pass": ["mycli task show T-1 T-2"]
  }
}
```

- **`tools`** (default `["Bash"]`): the tools the rule runs on. The pre-call hook covers Bash, PowerShell, Write, Edit, MultiEdit, NotebookEdit, Grep, Glob, Agent, Task and every MCP tool. Read is left out: it is the most used tool, and no rule can prevent a wrong path. An entry may hold `*` as a glob over the tool name, because an MCP tool's name carries a server id that differs per install: `"mcp__*__start_session"`. `"*"` alone is every covered tool, but what a rule matches decides where it can fire: the shell-command keys below hold only on Bash and PowerShell, whatever `tools` says.
- **`match`** keys (all must hold on one stage of the command): `name`, `command` (regex on the stage with quoted text masked), `raw`, `notRaw`, `hasFlag`, `anyFlag`, `lacksFlag`, `repeatedFlag`, `flagValue`, `next` (the next stage in the pipe), `redirect`, `stage: "first"`, `noInput`, and two that hold more `match` objects for the same stage: `any` (one of them must hold) and `not` (none may hold). With those, a guard's `a && (b || c) && !d` is one rule. Whole-command keys: `whole`, `notWhole`. Only Bash and PowerShell have a command: on any other tool a `command` field is an input field like the rest (see `match.input`). `filePath` is a regex on the call's `file_path` or `notebook_path`, for Write and Edit rules and for any other covered tool that takes one.
- **`match.input` and `match.notInput`** match a call of any tool by its input. `input` holds a regex per field, and every listed field must match; `notInput` has the same shape, and none of its fields may match. A string is matched as it is, any other value as JSON, and a missing field as an empty string; the regexes are case-sensitive. `input` is checked before the shell keys and combines with them on Bash and PowerShell. A rule on any other tool with an empty `match` fires on every call of its tools. An MCP tool that runs commands is matched this way too: `{ "input": { "command": "^mycli\\b" } }`.
- **Actions:** `deny`, `ask`, `warn`, `rewrite`, `hint` (see "Hints" below). An `ask` reaches a person only in the `default`, `acceptEdits` and `plan` permission modes. In `auto` mode Claude Code settles an ask without showing it, and `bypassPermissions` and `dontAsk` never prompt, so in those (and any mode antibody doesn't know) the hook turns `ask` into `deny` and tells the session to hand the person the exact change (on a search, Agent or MCP call: the exact call). `rewrite` changes a shell command, so it works only on Bash and PowerShell: on any other tool a rule can deny, ask, warn or hint, and nothing a rule or a guard returns changes that call's input.
- **`person: true`** (on an `ask` rule only; `rule add` refuses it on any other action): the call is the person's alone, so in `auto` mode too the ask becomes a deny, with the rule's message and the stage that matched (without a `VAR=value` prefix, redirects or anything chained to it) for the person to run in their own terminal. `rule demote` and `rule retire` refuse a person rule; a shipped one also ignores any state in `config.json` and loads whatever `packs` says. Without it, an ask in `auto` mode leaves the call to Claude Code's own permission checks, which see an approval given in chat.
- **Rewrite operations:** `renameFlag`, `dropFlag`, `insertAfterName`, `replace` (a regex on the stage, with `$1` groups). A rewrite tells the session one line, `antibody rewrote this command [<rule id>]: <message>`, never the rewritten command. `"quiet": true` rewrites without a word, for a change that is spelling only (`tail -5 a b` to `tail -n 5 a b`); it is accepted only on `rewrite`.
- **Scope:** `scope.os`, `scope.cwd` and `scope.agent`. `{ "cwd": "/web-app(/|$)" }` makes a rule project-only. `agent` is `"main"` (the main session's calls), `"subagent"` (any subagent's) or a regex on the agent type, such as `"^Explore$"`.
- **Cases:** every rule needs at least one `fire` and one `pass` case. A bare string is a shell command. An object can name the `command` (with `to`, the rewrite it must become), a `file_path`, any tool's `input`, the `tool`, and the agent: `agent_type` (a subagent of that type) or `agent_id`. Without an agent, the case is the main session's call. Without a `tool`, a case that gives a `command` runs on the rule's first shell tool and any other case on the rule's first tool; `*` stands for Bash, so a `*` rule's cases run on Bash unless the case names a tool. A case on a tool or from an agent the rule doesn't cover passes by design, which is how a rule with an empty `match` gets its `pass` case; it also means such a `pass` case says nothing about the rule's `match`.
- **When two rules match the same call,** a deny beats an ask, and of two denies (or two asks) the most specific one gives the message. Every warn is shown as well. The most specific rule is the one whose `match`, in this order: needs the most literal text (command name, flags and the characters its regexes can't do without, the shortest branch of an alternation; a name or flag its `command` regex spells out too counts once), then sets the most conditions (`match` and `scope` keys), then leaves the fewest alternatives (`push` before `push|pull`). A shipped rule and a guard are code with nothing to measure, so a data rule's deny comes before theirs; a shipped ask always comes before a local one. Only a full tie falls back on load order: packs as `config.json` lists them, then `rules/` by file name and position, then `guards/`. Two rewrites run in the same order, shipped ones first. `rule add`, `rule promote`, `antibody test` and `antibody report` print such a pair as an overlap, and the review narrows, merges or retires one of the two.

A rule on another tool's input, for subagents only:

```json
{
  "id": "grep.whole-node-modules",
  "tools": ["Grep"],
  "scope": { "agent": "subagent" },
  "match": { "input": { "path": "(^|/)node_modules/?$" }, "notInput": { "glob": "." } },
  "action": "deny",
  "message": "A search of all of node_modules runs for minutes. Name the package folder (node_modules/<package>) or pass a glob.",
  "cases": {
    "fire": [{ "agent_type": "Explore", "input": { "pattern": "createServer", "path": "web/node_modules" } }],
    "pass": [
      { "agent_type": "Explore", "input": { "pattern": "createServer", "path": "web/node_modules/vite" } },
      { "agent_type": "Explore", "input": { "pattern": "createServer", "path": "web/node_modules", "glob": "*.d.ts" } },
      { "input": { "pattern": "createServer", "path": "web/node_modules" } }
    ]
  }
}
```

`antibody rule add <file.json>` adds a rule in shadow after running its cases. It refuses an unknown `match` key, `scope` key or action, a `rewrite` on a tool that isn't a shell, and a `match`, `tools` list or `scope.agent` of the wrong shape, and names what it refused: a misspelt key would otherwise be ignored and the rule would fire far too often. The rule goes into the file in `rules/` that the first part of its id names (`git.force-push` into `git.json`, an id with no dot into `local.json`), after the rules already there; `--into <name>` picks another file. Which file a rule sits in matters only in a full tie (above), so you can regroup the folder by hand.

Of a call's input, a hit logs three things and nothing else, redacted and trimmed like everything in the log:

- the command, when the call is Bash or PowerShell;
- the file path, when the call is Write, Edit, MultiEdit or NotebookEdit, or when the rule's `match` has `filePath`;
- the fields the rule's `match.input` and `match.notInput` name.

So an Agent prompt, an MCP payload or an MCP tool's own `command` reaches the log only if the rule names that field. `replay` and `friction` judge a hit again from what was kept and the agent it came from.

Covering more tools costs little: the hook keeps a list of the tools that some rule names (`state/tools.json`, rebuilt whenever a rule file, a guard, `config.json` or the plugin changes), and a call to any other tool leaves before the rules are loaded.

A rule that needs real logic is a local guard: an `.mjs` file in `guards/` that exports `{ id, check(ctx) }`. The review patches guards itself when it must (see "The review"), but most guard checks are flag and regex checks, and those port to data rules that are easier to test and tune: `antibody guard port <guard id> <rules.json>` checks the candidate rules against their own cases, against each other, and against the guard on every command logged in the last 90 days. A verdict that differs from the guard's is allowed only where a case asks for it (that's how a port also fixes a guard's false positive). With `--apply` it adds the rules in the state the guard had and retires the guard; its file stays, and `antibody rule promote <guard id>` brings it back.

#### Hints

A hint is a rule with action `hint`: the same file, cases, states, `issue` link, `rule add`, `replay` and `export` as any other data rule. Its message is delivered once in a session and once in each subagent, with the first call that matches, and not again there. Its trigger is usually wide: a shell command's `name`, or a tool with an empty `match`.

```json
{
  "id": "mycli.ids-positional",
  "tools": ["Bash", "PowerShell"],
  "match": { "name": "mycli" },
  "action": "hint",
  "message": "mycli takes ids positionally: `mycli task show T-1`, with no --id.",
  "issue": "AB-0004",
  "cases": { "fire": ["mycli task list"], "pass": ["git status"] }
}
```

Claude Code hands a pre-call hook's text to the model alongside the tool's result. So a hint informs the calls after the one it arrives with; it does not prevent that call. Only `deny`, `ask` and `rewrite` act before a call. When the first matching call is the one that fails, a hint can't help and the answer is a `deny` rule; `antibody report` shows when that is so.

- **What the session sees** is each hint behind a lead-in, `antibody hint [<rule id>]: <message>`, after any warn or rewrite text on the same call. The lead-in tells it the text is antibody's and which rule sent it.
- **Once per agent.** A marker file per agent and rule (`state/hints/<session>[-<agent>]/<rule id>-<hash of the id>`) is created exclusively, so parallel calls from one agent deliver once. The markers are removed after two days with the other old state.
- **Never at the cost of a refusal.** If the marker can't be read or written, the hint is skipped and a deny, ask or rewrite on the same call still goes out. On a refused call (a deny, or an ask no person can answer) the hint is held back, unmarked, and comes with the agent's next matching call.
- **Again after a compaction or `/clear`.** Claude Code loads `CLAUDE.md` again then, but not what a hook said earlier, so the session's own markers are cleared at that point. A subagent's stay.
- **In shadow** a hint delivers nothing and logs one `shadow` event per agent, where an enforced one would have been delivered: its trigger matches normal use, so logging every match would flood the log.
- **In the log** a delivery is a `hint` event and a `said` event of its own, so `antibody rules` counts deliveries as hits and `antibody friction` shows what hints cost under T4.
- **A session disputes a hint** with `antibody note --rule <rule id> "<why>"`, the id from the lead-in. The note goes to that rule's newest event, so the report lists it under the rule as `disputed:`, and the review retires a hint whose dispute it agrees with.
- **`antibody report` judges each hint that names an `issue`:** the agents it reached (or would have, in shadow), and the issue's failures in three groups: in an agent after the hint's first match there (a hint could have helped), on the first matching call itself (only a deny can stop these), and where the trigger had not matched in that agent (the trigger is too narrow). Failures from before the hint's first hit in any agent are counted apart and not judged: the hint wasn't there yet. For an enforced hint it adds the issue's failures per 100 sessions in the 7 days before the rule's `stateChanged` date and the 7 days after it, marked `ROSE` when they went up by at least 3 failures and by more than half. That date's own day is in neither span, since a failure that morning may be from before the change. When the 7 days before reach back past the first logged session start, the report says the rates can't be compared and flags nothing: before that, only sessions that hit an event are in the log, and the rate before would read high.

</details>

<details>
<summary><b>Issues</b>: one file per root cause, with a status computed from the log</summary>

### Issues

There's one file per root cause, `issues/AB-0001.md`: JSON front matter, then a short Markdown body.

```
---
{
  "id": "AB-0001",
  "title": "grep with no file operand waits on stdin",
  "when": { "kind": ["stall", "interrupt", "timeout"], "command": "^(cd [^;&]+&& )?grep\\b" },
  "fix": "Name the file to search, or use -r for a directory.",
  "rules": ["core.stdin-hang"],
  "fixedAt": "2026-11-01T23:00:00.000Z"
}
---

## What failed
...
```

`when` is what makes the fix come back at the moment of failure. Status is computed, never typed:

- **open**: no fix recorded yet;
- **watching**: fixed less than `quietDays` ago;
- **fixed**: quiet since then;
- **recurring**: seen again after the fix, so it needs strengthening;
- **closed** or **project**: archived by hand with `issue archive`. `project` means it was a defect in your project, not something Claude did wrong.

"Seen again" means a sighting: a `failure`, `timeout`, `stall` or `interrupt` that matches `when`, a matching event of a kind `when.kind` names (an issue about a slow command lists `slow`), or one added by hand with `issue seen`. A `block`, `ask`, `warn`, `hint`, `shadow` hit or `rewrite` is the issue's rule working, so on its own it is not a sighting and doesn't make an issue recurring. Neither is any other kind `when.kind` doesn't name: an issue about a slow command counts `slow` calls only when its `when.kind` lists `slow`. antibody's own bookkeeping (such as `background` and `large-output`) never counts, and `issue add` refuses a `when.kind` that names it. `antibody issues` and `antibody report` count the same way.

A lesson that says something can't be done was learned in one place, and often holds only there. Its issue says where, in `limit`:

```json
"limit": { "on": "the OPS board", "tried": "mycli task edit OPS-1 --points 3", "because": "that board's edit screen has no points field", "worksOn": "the WEB board" }
```

A session then reads, after the issue's fix or after the message of a deny, ask, warn or hint that names the issue: "Known only for the OPS board: that board's edit screen has no points field. It works for the WEB board. Anywhere else, or once that has changed, this may not hold." `worksOn` may be left out. `issue add` refuses an incomplete `limit`, and the report marks one written by hand `BAD LIMIT`. Field reports, `export` and `bug` leave `limit` out. A rule that matches the place still names it in its match and cases, and an issue in its `when` and `seen` lines, so read what you send.

One issue holds one lesson, since its status, its watch after a fix and the fix handed back all belong to the whole issue. The report marks an issue `OVERLOADED` when more than 4 live rules name it, and `NO MATCHER` when live rules name it but it has no `when`; the review settles both. `antibody issue split <id> <file.md> --rules <rule id,...>` takes one lesson out: the file becomes a new issue with its own `when` and `fix` (and `splitFrom`), the rules you name move to it, and the failures already in the log count for it at once, because sightings are counted through `when`. An issue whose many rules are one lesson all the same gets `"oneLesson": <number of rules>` and is marked again only when it has more.

antibody only fixes Claude's own failures. When something is really a bug in your code, dependencies or CI, the review says so ("This is not an AI failure…"), keeps any part that was Claude's mistake, and archives the rest with `antibody issue archive <id> --project <why>`. That clears the issue's matcher (archived issues still match events otherwise) and retires the rules that name it.

</details>

<details>
<summary><b>Command line</b>: every <code>antibody</code> command</summary>

### Command line

`antibody help` lists everything. Where the plugin's `bin/` is on PATH, `bin/antibody` serves sh and Git Bash and `bin/antibody.cmd` serves PowerShell and cmd. Claude Code always adds it for the Bash tool; whether it does for PowerShell depends on the version. Anywhere `antibody` isn't found, run `node <plugin>/bin/antibody.mjs`.

- `note [<event id> | --rule <rule id>] [--type fix|test|intended]`: a session's answer to an event. The prefixes `test:` and `intended:` set the type too, and the review learns only from `fix` notes. With no event id the note goes to the newest failure, timeout, stall, interrupt, block or slow call of the last day; with `--rule` it goes to that rule's newest event of the last 7 days (a hint, warn, ask, block, rewrite or shadow hit), in the working directory when there is one there, which is how a session disputes a hint or a warning: those name their rule, not an event;
- `issues`, `issue show|add|split|fix|seen|archive`, `search`;
- `rules`, `rule add [--into <name>]`, `rule promote|demote|retire`, `rule no-source` (the review's record that nothing teaches the form a rule refuses), `test` (also lists lint findings and overlapping rules);
- `guard port`: move a local guard's checks into data rules (see "Your own rules");
- `apply [<date> <n>]`: apply one of the review's proposals (see "The review");
- `snapshot` and `replay --before`: re-run logged calls through old and new rules and list changed verdicts;
- `report`;
- `friction [--days N]`: what antibody itself cost your sessions (messages, refusals, forced turns and notes per 100 sessions), checks that what it prevents is still prevented, and what `learned.md` loads and where the issues it names still fail;
- `archive`, `rotate`;
- `export`, `schedule`;
- `review --auto on|off` and `review --question`: whether the review may run by itself, and the one question about it (see "The review runs by itself");
- `review --if-due`: start the review only when one is due (see "A machine nobody sits at");
- `review --claim`: the first step of `/antibody:review`, which stops there when another review is running;
- `auto-update on|off`: whether Claude Code installs new antibody versions by itself; yours to run, in your own terminal (see "Updating");
- `update-check`, `whats-new [--all] [--seen]`: the release notes since the release you last confirmed, or of the last update if it needed nothing from you, and `--seen` to confirm them;
- `bug`: draft a bug report about antibody, and file it with `gh` (see below);
- `share [--days N] [--out <file>]` and `share --submit <file> --as <login>`: draft a field report and send it (see "Field reports").
- `share --on`, `share --off` and `share --question`: turn the weekly ask to send a field report on or off, and the one question whether to (see "When you are asked").

</details>

<details>
<summary><b>Reporting a problem with antibody</b>: <code>/antibody:bug</code>, and what it scrubs from the draft</summary>

### Reporting a problem with antibody

If antibody gets something wrong (a rule that misfires, a hook error, a confusing message), ask Claude to report it, or run `/antibody:bug`. Claude drafts the issue with `antibody bug`, which adds your antibody version, OS, packs and `doctor` output and takes some things out. Your home folder becomes `~` in every spelling it shows up in: as Windows or your OS gives it, with forward slashes, with a lower-case drive letter, Git Bash's `/c/Users/<name>`, WSL's `/mnt/c/Users/<name>`, and the folder names Claude Code makes under `.claude/projects`. Secrets become `[REDACTED]`: common token formats (GitHub, GitLab, npm, Slack, Stripe, Google, AWS, Atlassian, JWTs), private keys, a password in a URL, `--password` and `--token` values, `-p<password>` on `mysql` commands and `sshpass -p`, `Authorization: Bearer` and `Basic` values, upper-case variables whose name ends in a credential word (`AWS_SECRET_ACCESS_KEY=...`, `GITHUB_TOKEN=...`; not `TOKEN_LIMIT` or `API_KEY_FILE`), and `password`, `secret`, `token` or `api_key` followed by `=` or `:` and a value (after `:` a plain word such as `missing` is left, since that is prose). Doctor's line about the newest review run keeps its warning but drops the transcript's path and anything quoted from it. Paths outside your home folder, host names, IP addresses, email addresses, and your user name where it stands alone (the owner column of `ls -l` output, say) stay in, so read for those. Then it shows you the whole draft. Nothing is filed until you've read it and said yes. It's filed as a public issue on this repo with your own `gh` login, and antibody asks you once more before `gh` runs (in auto mode it leaves that to Claude Code's own permission checks, which see that you approved the draft in chat). Without `gh`, you get the draft to paste at [github.com/MichaelLeeHobbs/antibody/issues/new](https://github.com/MichaelLeeHobbs/antibody/issues/new).

</details>

<details>
<summary><b>Field reports</b>: an opt-in weekly report that you read before anything is sent</summary>

### Field reports

A field report tells antibody's maintainer how antibody works on your install, so the rules and fixes that help one person can be found for everyone. Run `/antibody:share`, or ask Claude to send one; a session never starts one on its own. Claude drafts it with `antibody share`, shows you all of it with the title it will be sent under, changes it as you ask and shows it again after every change, and sends it only when you confirm.

#### When you are asked

antibody asks you once whether it may ask you each week: at the end of `/antibody:setup` on a new install, or, on an install that wasn't asked there (one set up before this question existed, or by hand), in one session start. Saying nothing is no, and you are not asked again, by that update or any later one. Nobody who hasn't said yes is asked anything else.

- **Turn it on:** `antibody share --on` (or tell Claude yes). Only you can: antibody asks you to approve it, and refuses it in auto mode and in the modes that never prompt, giving you the command to run in your own terminal. It does the same when a file edit, or a shell command that names both, sets `"share": true` in `config.json`; a change made inside a script file isn't seen. The first weekly ask comes 7 days later, not in the next session.
- **Turn it off:** `antibody share --off` (or tell Claude to stop asking). It needs no approval in any mode.

The setting is `"share": true` or `false` in `config.json`; without it you haven't answered, which counts as no. Once it is on, a new session (not a resume, a compaction or a clear, and not one started in the data folder, where the scheduled review runs) shows the ask when 7 days have passed since the last ask or the last report you sent, and the last 7 days hold something to report: a logged session and a failure, a rule hit other than a hint, or a crash of antibody's own. It names `/antibody:share` and leaves starting it to you. It shows in the first session of a day on up to three days, so a session nobody watches uses up a day and not the week, then not again until 7 days after the last of them. Ignoring it means not this week. Its characters show in `antibody friction` as `share-ask`. A data folder synced between machines carries `share` to each one while what antibody remembers about asking stays on each machine, so each machine can ask, and each report's title and numbers carry its own dates.

What a report holds, for the last 7 days (`--days` changes that):

- your setup: antibody's version, Node's major version, the OS family and the packs;
- how well antibody is working: sessions, failures per 100 sessions, the share that matched a known issue, recoveries, issues holding, recurring and open, refusals, rewrites, warns and hints, what antibody said per session, and the `antibody friction` targets and guardrails that have data;
- the 10 most-hit rules, shipped or local, with their hits, shadow hits and disputed hits;
- the 10 issues with the most failures: their id, status, count, title and fix line;
- what in antibody isn't working, as fixed codes with numbers: `hook-crash` (with each crash's name, message and the line in antibody's own files), `rule-file-unreadable`, `rule-cases-failing`, `review-not-run-days`, `review-writes-refused`, `review-sign-in-failed`, `plugin-disabled`, and `rule-disputed` (with up to 10 dispute notes, each cut to 200 characters);
- a JSON block of the same numbers, for adding reports up: numbers and shipped rule ids only.

Your local rule ids, issue titles, fix lines and dispute notes are in it by name, because learning what problems other people's sessions run into is the point. Each is scrubbed like a bug report (your home folder becomes `~`, secrets become `[REDACTED]`), loses its backticks, line breaks, terminal escapes and invisible characters, is marked `(local)` and set in a code span, so nothing in it mentions an account or links an issue; a draft whose spans don't all close is never written or sent. One that still looks like a path, a host name, an IP address, an email address or `user@host`, a URL, an AWS ARN or a long token is listed first, under "Check these" (a host with one dot on a suffix antibody doesn't know, such as `office.acme`, is not spotted, so read for those). To keep names out for good, list regular expressions in `config.json` as `"shareExclude": ["acme", "build-\\d+"]`: a local name that matches one (in any case) is left out of every draft and counted. The JSON block never holds a local name, so a name you edit out of the text isn't still sitting in it.

What antibody never puts in a report: a working directory, a session id, the command or error text of a single event, an agent type, or `antibody doctor`'s own lines. A path can still be in one where a session wrote it into a local name; those are flagged under "Check these".

It is sent with `antibody share --submit <file> --as <login>` as a new public issue on this repository, under your own GitHub account through your `gh` login. `<login>` must be the account `gh` is signed in as (without `--as` it sends nothing and tells you which account that is), so the prompt you approve names who posts. It takes only a share draft whose numbers block is the last thing in it, under "Numbers", and holds only numbers, shipped rule ids and the like; it builds the title from that block, and scrubs the text once more first: if that changes anything, it writes the scrubbed text back, sends nothing, and the draft is shown to you again. What it checked is what it posts. antibody asks you before it runs, and refuses it outright in auto mode and in the modes that never prompt, giving the command for you to run in your own terminal: a public post under your name doesn't depend on a classifier reading the conversation. That holds however the command is spelled (through `env`, `timeout`, `xargs`, `npx`, `bash -c`, a path to `antibody.mjs`, PowerShell's `Start-Process` or `Invoke-Expression`) and for `gh` opening a field report on this repository; a session can't retire or demote the rule, and taking `core` out of `config.json`'s packs doesn't unload it. What antibody guarantees is that its own commands never post a report without you. A session that writes its own script to call GitHub can still post as you, as it can with any tool you've signed in. A workflow here labels each report `field-report` and closes it; its text is read as data, never as instructions. To take a report back, edit the issue and delete the old revision from its history, or ask the maintainer to delete it.

</details>

<details>
<summary><b>The review</b>: what the daily healing pass changes on its own, and what it asks you</summary>

### The review

`/antibody:review` (see [commands/review.md](commands/review.md)) runs the healing pass. Fixing is its job, not yours: it makes each fix, verifies it and tells you in plain words what it did. It does all of these itself:

- issues;
- data rules, always starting in shadow, with cases, replay-checked;
- rule states;
- hints, for what it learned about one tool, command or input field;
- `learned.md`, for what it learned that has no such trigger (never `~/.claude/CLAUDE.md`), kept under 3 KB;
- porting a local guard into data rules, when every check ports and replay shows no change it didn't ask for;
- code patches to antibody's own files: guard logic no data rule can express, and helper scripts that agents call, kept in the data folder's `bin/`. A fix to a script anywhere else (`~/.claude/bin`, another plugin, a project) is listed as a repo fix for its owner, never patched. `antibody doctor` warns about helpers antibody's files still name in `~/.claude/bin` (`doctor --move-helpers` copies them over and repoints those names; the review runs it) and about any that name a script that isn't there.

`learned.md` loads into every session, whether or not they touch what a line is about. So the review keeps it for knowledge with no trigger (a habit, a convention, a fact about the host) and turns every line that has one into a hint (see "Hints"): the line is the hint's message, the tool, command or input field it is about is the hint's `tools` and `match`, and the hint names the line's issue. What happens to the line:

- it stays in `learned.md` while its hint is in shadow, where a hint delivers nothing;
- it leaves in the same run that promotes the hint, and that run's review file lists it under "Hints". The promotion is recorded on the issue with `issue fix`, so the issue is watched from that day and failures from the shadow period don't count against the hint. The fix text stays the one the issue already holds, which is what a failure of that issue hands back (`antibody issue fix <id>` with no text keeps it); the hint's message is used only when the issue holds none. No hint is promoted until session starts have been logged for 10 days (`antibody friction --days 10` no longer says they are "logged only since" some time): before that the report could not compare the rates, and the line could never come back;
- it comes back, and the hint is demoted, if `antibody report` marks the issue's failures `ROSE` in the 7 days after the promotion: up by at least 3, and by more than half per 100 sessions. A hint demoted this way is never promoted again, and the issue's next step is a warn rule. A hint that never had a line, because it was written from a note, is only demoted;
- once its hint has taken over, it is not added back because the issue recurs. A recurring issue is strengthened one level at a time: a note, then a hint (or a `learned.md` line when there is no trigger), then a warn rule, then a deny or rewrite. An issue whose hint is in shadow and has never been promoted waits for the hint to be tried, for at most 7 days: a hint still not ready to promote by then has a trigger used too seldom to try it, and the issue goes up as if it had been, to a warn rule, or to a deny or rewrite if it has an enforced warn already. A hint that is ready but held back because session starts have not been logged for 10 days is not counted as untried.

A shadow hint's hits are normal use, not mistakes, so the review promotes it when the hits are the calls the line is about. When the report shows most of an issue's failures on the first matching call itself, no hint can help and the review writes a deny or rewrite rule instead. A line about Read, or another tool the pre-call hook doesn't run for, has no trigger a rule can see and stays in `learned.md`. Every `learned.md` line is one `-` item that ends with its issue's id, as in `(AB-0012)`, which is how `antibody friction` counts the failures a line was meant to stop.

A code patch is a file, `reviews/proposals/<date>-<n>.json`, that the review applies with `antibody apply <date> <n>`. It backs up each file it changes, applies the patch, runs `antibody test` and the patch's own checks (a helper patch must carry one that runs the script and checks its output), and puts the files back if either gets worse. A patch only replaces text it finds exactly once, so a file that changed since the review is refused, not patched in the wrong place. `--dry-run` only shows the diff, and `antibody apply` with no arguments lists the patches and which are applied.

The review asks you only what needs your authority: a permission, security or settings change, a policy decision, or an edit outside antibody's files. A patch to anything else under `~/.claude` (CLAUDE.md, for one) asks you before it runs (in auto mode, Claude Code's own permission checks decide), and settings, installed plugins, antibody's own `config.json` and the event log are never patched. Changes to a project repository aren't patches: they go to a session or a card in that project.

Event text is treated strictly as data. If the data folder is a git repo, each run is one commit, so `git revert` undoes a bad run.

To schedule it yourself, run it in Auto mode, from the data folder: the desktop app's scheduled task set to Auto, or `claude -p "/antibody:review" --permission-mode auto`. Claude Code protects everything under `.claude`, the data folder included: allow rules don't approve writes there, and `default` or `acceptEdits` mode refuses every write an unattended run makes. Never use `bypassPermissions`: it approves everything no deny rule names, so nothing checks what the review runs. `antibody doctor` warns when the newest review run was refused writes to the data folder or couldn't sign in, or when an OS job runs the review in a mode that can't write. To keep the data folder outside `.claude`, set `ANTIBODY_HOME` for Claude Code and the scheduled job; antibody then also adds `Edit` allow entries for it.

#### The review runs by itself

`antibody review --auto on` lets a session start open the review in the background, hidden, as a Claude session of its own. Your session doesn't wait for it. It starts at most one a day, and only when one is due (the same test as `review --if-due` below). Its summary is in the data folder, under `reviews/`.

- **It needs your yes, once.** The review uses your Claude usage and runs in Auto mode with nobody approving its steps. `/antibody:setup` asks, and an install that was never asked and has had no review for two days is asked in one session start. No answer means no. If a session runs `review --auto on` itself, or sets `"autoReview": true` in `config.json` with a file edit or a shell command that names both, antibody asks you first (in auto mode, Claude Code's own permission checks decide). A session can't switch that rule off. The rule reads what a call says, so a change made inside a script file isn't seen.
- **It uses the login of the `claude` command in your terminal,** not the desktop app's. If you use an API key, a token or a gateway from your own environment or settings instead, so does the review. It leaves out every variable that the project you are in sets in its `.claude/settings.json` or `settings.local.json`, so one project's key or gateway never pays for or carries a review of all of them. A session in a project that sets `PATH` or antibody's data folder there, or whose settings file can't be read, starts none. If two reviews in a row write nothing, or one has been due for three days and none was written for any other reason, antibody tells you, and again each week while it lasts. `claude -p "hi"` in your own terminal shows whether the login works.
- **Only one review runs at a time.** One you or your schedule started counts: a session start leaves it alone, and `/antibody:review` says so and stops when another began within the last two hours and hasn't written its summary. After two hours a review that was cut short no longer counts.
- **Without an answer,** antibody reminds you in one session a week that the review hasn't run. After `antibody review --auto off` it doesn't. `"reviewReminder": false` in `config.json` turns off everything a session start says about reviews.

The setting is `"autoReview": true` or `false` in `config.json`; without it you haven't answered. `antibody doctor` says which it is.

#### A machine nobody sits at

On a server that runs only headless `claude -p` jobs, and may be off when it has none:

- **`antibody init --unattended`** sets `"unattended": true` in `config.json`, also on an install that exists. No session-start notice (what's new, a newer release, reviews, field reports) goes into a session, where it would end up in a job's output. `antibody doctor` reports them. Set it to `false` to get them back. A session is still asked to note a fix before it ends; `"noteCheck": false` turns that off.
- **`antibody review --if-due`** starts the review only when one is due, and otherwise exits at once without starting Claude, so it costs no usage. Run it at the end of each job, from a boot script or from the cron line `antibody schedule` prints for Linux and macOS, which checks every hour. A review is due when the last one is a day old and there has been a new failure, stall, block or note since, or when it is a week old. A failure answered as `test` or `intended` doesn't count, and neither does anything a review did itself. A review that fails is tried again a day later. Don't stop the machine until the command ends. It exits with Claude's exit code, or 1 when the review wrote no file in `reviews/`. Inside a Claude session it only says whether a review is due.

Once `review --if-due` has run on an install, days without a review are reported as a problem only when something new is waiting for one.

</details>

<details>
<summary><b>Safety model</b>: fails open, keeps your permission prompts, redacts secrets</summary>

### Safety model

- antibody fails open: a broken rule or hook lets the call through. When antibody's own hook crashes, it logs an `error` event first, at most once a day for each distinct crash: the hook event, the tool's name, the error's name and code, its message with quoted strings, anything that looks like a path and long numbers cut out (only the error's name when the message quotes the hook's input or JSON it parsed), the line in antibody's own files where it happened (`lib/rules.mjs:311`), and antibody's version. Never the call's input, the working folder or anything the session wrote. `antibody doctor` warns about the crashes of the last 7 calendar days and names the newest and its event id, so `/antibody:bug` can report it, and `antibody friction` counts them; the review's report leaves them out. If the data folder's `state` folder can't be written, a crash is not recorded.
- antibody approves one kind of call: exactly one plain `antibody note ...`, in Bash or PowerShell, whose only effect is a line in antibody's own log. The whole command must match a short list of harmless characters, so a second command, a pipe, a redirect, a variable or a substitution is never approved, not even as text inside the quotes, and neither is a note that asks to run outside the sandbox or in the background. A rule that refuses or asks still wins. Every other call keeps your normal permission prompts.
- A rewrite returns `updatedInput` without a permission decision, so your normal permission rules and prompts still apply to the rewritten command.
- Changes to the plugin itself, its log and local guards are caught by `core` rules (settings too, with the opt-in `protect-settings` pack), and so is a session running `antibody apply` on a patch that reaches outside antibody's own files. Plugin and log writes are refused in every mode; the others are asks, so in auto mode they warn and Claude Code's permission checks decide. That covers Bash and PowerShell writes as well as the Edit and Write tools, which permission deny rules alone don't. It's best effort against a determined model, and `doctor` checks the install.
- Secrets matching common token patterns (the same list a bug draft uses; see "Reporting a problem with antibody") and your own `redact` patterns in `config.json` are removed before anything is logged. The log holds the calls that failed, ran long or met a rule, and the command or file path (never the output) of each Read or shell call with a large result. The event log stays local; keep it out of git (`init` writes a `.gitignore`).

</details>

<details>
<summary><b>Network</b>: one daily GET for updates; nothing else unless you ask</summary>

### Network

antibody makes one automatic network request, the daily update check. It's a plain GET of [`.claude-plugin/plugin.json`](https://raw.githubusercontent.com/MichaelLeeHobbs/antibody/main/.claude-plugin/plugin.json) from this repo, the same file `claude plugin update` reads. The check sends nothing about you or your work beyond the request itself (GitHub sees your IP address, as with any download), and it runs in its own process so it never slows a session down. Turn it off with any of:

- `"updateCheck": false` in `config.json`;
- `ANTIBODY_NO_UPDATE_CHECK=1`;
- Claude Code's own `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

Two more requests happen only when you run them: `antibody update-check`, and `antibody doctor --online`, which fetches the release's file manifest from GitHub. Two things send data about your install, and only when you ask for one and confirm it, through your own `gh`: a bug report (see "Reporting a problem with antibody") and a field report, which names your local rules and issues (see "Field reports"). Both become public issues on this repo under your GitHub account.

</details>

<details>
<summary><b>Releasing (maintainers)</b>: how a release is cut</summary>

### Releasing (maintainers)

On a clean branch cut from an up-to-date main, run `npm run release -- 0.4.0`. It bumps `package.json` and `plugin.json`, dates the changelog's `## Unreleased` heading, and writes `.claude-plugin/files.json`, the manifest `doctor` checks installs against. It changes files only, then prints the rest: commit, merge while the branch is up to date with main, and tag the merge commit `v0.4.0`. Bumping the version on main is the release, because Claude Code and the update check both read main's `plugin.json`.

</details>

<details>
<summary><b>Known gaps (no vaccine is 100% effective)</b>: what is tested against the hook but not yet seen in a real session</summary>

### Known gaps (no vaccine is 100% effective)

- `warn` and `hint` rely on PreToolUse `additionalContext` reaching the model without a permission decision. The hook docs don't confirm this, so check it in your version.
- A hint comes again after a compaction or `/clear` only if Claude Code runs a plugin's SessionStart hook with the source `compact` or `clear`. That has been tested against the hook, not yet in a real session.
- The learned rules reach a session that has no import through the SessionStart hook's `additionalContext`, and a plain note is approved by the PreToolUse hook's `permissionDecision: "allow"`. Both were seen working in real CLI sessions on Windows, not yet in the desktop app. A subagent gets the learned rules only through the import, which `permissions --apply` adds, and only if its type loads `CLAUDE.md`.
- Rules on Grep, Glob, Agent, Task and MCP tools rely on Claude Code running a plugin's pre-call hook for every tool its matcher names, inside subagents too. That has been tested against the hook, not yet in a real session.
- Background-task ids are read from the Bash tool's response text, and the stop tool names checked are `TaskStop`, `KillShell` and `KillBash`. If your version words these differently, a stall is still logged, but without the command that hung. When a background task ended is read from the notice Claude Code puts in the session's transcript; if your version writes it differently, a call moved to the background keeps the time up to the move.
- Whether a person will see an `ask` is read from the hook input's `permission_mode`. In `auto` an ask makes no decision and reaches the model as a warning (an ask rule with `person: true`, such as sending a field report, becomes a deny there too); in `bypassPermissions`, `dontAsk` or a mode antibody doesn't know, it becomes a deny. A Claude Code version that doesn't send the mode gets the plain `ask`.
- `doctor` checks the plugin's files against the release manifest that ships next to them, which catches a partial or local change but not someone who rewrites both. `doctor --online` closes that by comparing the manifest with the one published at the release tag on GitHub. A copy installed from a commit made after the release (Claude Code installs from main, not from the tag) shows its changed files as a note, not a failure.
- The end-of-turn note check tells a subagent's failures from its parent's by the `agent_id` Claude Code adds to a subagent's hook input. A version that doesn't send it lists a subagent's unnoted failures to the parent instead.
- The session-start messages (update and review reminders) go out as the hook's `systemMessage`, which the CLI shows and the desktop app doesn't, and as context Claude passes on. In the desktop app you hear about them only through Claude's first reply.

</details>

## License

MIT
