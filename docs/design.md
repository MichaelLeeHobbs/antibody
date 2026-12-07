# Design notes

## Why the loop looks like this

antibody grew out of a hand-built "failure ledger": every session searched and appended to a Markdown ledger, PreToolUse guards refused known-bad command shapes, and a weekly unattended review tidied the ledger and wrote new guards. It worked. Guards in particular reached subagents and already-running sessions in a way written instructions never did. Three costs pushed the redesign:

1. **Sessions did bookkeeping.** Stopping mid-task to search and write the ledger cost attention and tokens. Writing entries through the shell was itself a common failure.
2. **Healing meant writing code unattended.** The review edited guard code and helper scripts. That is the riskiest thing an unattended agent can do, and the event text it learns from (error output, command text) is untrusted.
3. **Learning was slow and judged by opinion.** Fixes landed weekly, and whether a fix held was a hand-set status.

So:

- **Capture is automatic.** A session's one duty is to answer each event with a one-line `note` (see "Notes").
- **Recall at the moment of failure.** The failure hook matches the event against issue matchers and returns the fix as context.
- **Rules are data where they can be.** The healer adds and tunes JSON rules, and ports a guard's checks into data rules when they fit (`guard port`, checked against the guard on every logged command).
- **Healing needs no person.** The person often doesn't use the tools Claude fails with, so a fix waiting on their approval is a fix that never lands. When a fix needs code in antibody's own files (a local guard, an agent helper in `~/.claude/bin`), the healer writes a patch and applies it itself with `apply`, which backs the files up, runs `antibody test` and the patch's own checks, and puts everything back if they get worse. That keeps the risk of unattended code (it learns from untrusted event text) bounded by evidence instead of by a person who lacks context. Changes outside antibody's files (`~/.claude/CLAUDE.md`, settings, permissions) still go to a person.
- **Local knowledge stays local.** Tool traps for one person's tools and hosts live in their data folder (`learned.md`, local rules, guards). The plugin ships only generic rules.
- **Evidence gates every rule.** New rules start in shadow. Promotion needs hits across sessions with none disputed, every case passing, and a clean replay against logged traffic.
- **Status is computed** from recurrence after the fix. Recurrence is a `failure`, `timeout`, `stall` or `interrupt` that matches the issue, or a matching event of a kind its `when.kind` names. A rule acting on the call (a block, ask, warn, hint, shadow hit or rewrite) is the fix working, and otherwise every issue with a rule would read as recurring.
- **"What worked next" is data.** After a failure, the next similar successful call in the session is logged as a recovery: the fix, written by the model that hit the problem.

## Stalls

A hang isn't a failure: the call never errors. Either the person presses stop or the session kills its own background task, and the kill succeeds. antibody covers this in three ways:

- interrupts (`is_interrupt` on PostToolUseFailure) and TaskStop/KillShell are logged as `interrupt` and `stall` events, with the command and how long it ran;
- every shell call is timed (PreToolUse writes a marker, PostToolUse reads it), so slow calls show up even when they finish;
- `core.stdin-hang` refuses the most common cause before it runs: a stdin reader (`grep`, `sort`, `jq`, `tr`, ...) with no file operand and nothing piped in.

## Rules on any tool

Rules began as checks on shell commands and file writes, and the pre-call hook ran only for those tools. In one install's log, 61% of the failures that matched an issue named in `learned.md` were on tools rules couldn't see, and 77% of all failures happened in subagents. So the hook also runs for Grep, Glob, Agent, Task and MCP tools, and a data rule can match any tool's input and say whose calls it is for:

- **`match.input` and `match.notInput`** hold a regex per field of the call's input (a string as it is, any other value as JSON, a missing field as an empty string). They are checked before the shell keys. On a tool that isn't a shell, a rule with an empty `match` fires on every call of its tools.
- **Only a shell tool has a command.** `makeContext()` reads `command` (and parses stages) for Bash and PowerShell alone. An MCP tool may take a `command` of its own, and the hook now runs for it; that field is an input field like the rest, matched with `match.input.command`. So every rule written for shell commands, one with `tools: ["*"]` included, still fires only on Bash and PowerShell.
- **A `tools` entry may be a glob,** because an MCP tool's name carries a server id that differs per install (`mcp__*__start_session`).
- **`scope.agent`** is `"main"`, `"subagent"` or a regex on the agent type, read from the hook input's `agent_id` and `agent_type`.
- **Deny, ask, warn and hint only.** No recorded failure needs another tool's input rewritten, so `rewrite` stays a shell action, and that holds at run time, not only in `rule add`: `evaluate()` applies rewrites to a shell call alone and drops a result that asks for one on any other tool (from a data rule or from a guard's code, enforced or in shadow), and the hook sets `updatedInput` for a shell call alone.
- **Read stays out.** It is the most used tool, and no rule can prevent a wrong path.
- **`rule add` refuses what it doesn't know:** a `match` key, a `scope` key or an action outside the lists in `lib/rules.mjs`, and a `rewrite` on a tool that isn't a shell. `compile()` ignores an unknown key, so a misspelt one left a rule matching every stage of every command.
- **Cases cover the new ground.** A case can name a tool, an input and an agent, and a case on a tool or from an agent the rule doesn't cover passes. A rule with an empty `match` has no other way to a `pass` case. A case that gives a `command` runs on the rule's first shell tool, since no other tool has one; any other case runs on the rule's first tool.

**Only the input fields a rule names are logged.** An Agent prompt or an MCP payload can hold anything, so of a call's input a hit logs exactly this, redacted and trimmed: the command of a Bash or PowerShell call; the file path of a Write, Edit, MultiEdit or NotebookEdit call, or of any call when the rule's `match` has `filePath`; and the fields the rule's `input` and `notInput` name (a rule with an empty `match`, and a guard, name none). Another tool's `command` or `file_path` is kept only when the rule names it. `replay` and `friction` judge a logged call again from what the log kept: the command, the file, those fields, and the agent's id and type. A rule that reads a field the hit didn't log sees it as missing.

**A call to a tool no rule names leaves before the rules load.** The hook keeps `state/tools.json`: a pattern for every tool that a rule in effect names (a shadow rule runs, so its tools count; a retired rule's don't), stamped with the name, size and time of the files the rules are read from: the plugin's `plugin.json` and each pack's `rules.mjs`, `config.json`, and each `.json` file in `rules/` and `.mjs` file in `guards/`. A folder's own time doesn't change when a file in it is edited in place, so the files themselves are listed. What those files import is not in the stamp: a guard that takes its `tools` from a helper module keeps the old index after the helper changes, until the guard file, another rule file or `config.json` changes. The index is believed only when its stamp matches and the rules behind it were read at least two seconds after the newest change in the data folder (on a file system with a coarse clock, two quick edits can leave a file's size and time as they were). Anything else, such as no index, one that can't be read, or one whose patterns don't compile, falls through to loading the rules, which writes it again. Shell and file-write calls never take the early exit: `core`'s rules that guard antibody's own files run on them, and nothing written into the state folder may switch those off. Measured on one Windows machine on 2026-12-06, medians of 15 runs: Node alone starts in 49 ms, the hook takes 54 ms for a tool no rule names and 74 ms for a covered one.

Not verified: that Claude Code runs a plugin's pre-call hook for every tool the anchored matcher names, inside subagents too. That shows only in a real session.

## Hints

In the same log, 83% of the failures that matched an issue named in `learned.md` were the first of their kind in their session or subagent, and many of those agents had `learned.md` loaded. An always-loaded list did not stop the first mistake, and every session pays for it whether it uses the tool or not. What was missing is the telling at the moment of use. A hint is that: a rule with action `hint`, whose message is delivered once in a session and once in each subagent, with the first call that matches its trigger.

**A hint is a rule, not a new kind of file.** Cases, shadow, promotion, `replay`, `export` and the review's tooling already exist for rules. `evaluate()` reports a matching hint as a hit and nothing more: no decision, no note, and `replay` reads it as an allowed call. Its trigger is whatever a rule can match, in practice a shell command's name or a tool with an empty `match`.

**It informs the calls after the one it arrives with.** Claude Code delivers a pre-call hook's text alongside the tool result, so a hint cannot change the call it rides on. Only deny, ask and rewrite act before a call. A failure that is the first matching call itself is one no hint can stop, and the report counts those apart, because the answer there is a deny rule. Nothing is said at subagent spawn either: text there would be another always-loaded list.

**Once per agent, under parallel calls too.** Parallel tool calls from one agent start parallel hook processes, so "have I said this" can't be a read followed by a write. The marker is one file per agent and rule, `state/hints/<session>[-<agent>]/<rule id>-<hash>`, created with exclusive create as a new issue's file is, and only the process whose create succeeds delivers. The name is the rule id made safe for a file name, then the first 8 hex characters of a sha1 of the id as written: without the hash, two ids that differ only by case (on a file system that ignores it) or only past the 80th character would share one marker, and one of the two hints would never be delivered. `rule add` refuses a hint with no `message`, which would spend its marker and say nothing.

**A hint never costs a refusal, and a refusal never costs a hint.** The hook settles the decision, the rewrite and the warn text first, and only then tries the markers, inside their own error handling: a marker that can't be created skips its hint and nothing else. When the call is refused (a deny, or an ask that became one because no person can answer) no hint is delivered or marked, since its text may not be shown with a refusal and would be spent; it comes with the agent's next matching call. An ask that stays an ask carries the hint.

**What the session sees is the rule's message by itself,** after any warn or rewrite text on the same call. It is logged apart from them: a `hint` event (the rule, the agent, the call id) and a `said` event with `what: "hint"`, so `friction`'s T4 shows what hints cost next to everything else antibody says, and `rules` and the report's rule list count deliveries as hits.

**A shadow hint logs once per agent.** Its trigger matches normal use, so a `shadow` event for every match would flood the log. It keeps its own marker (the same name with `~shadow` at the end), so a hint promoted mid-session is still delivered, and it is logged only where an enforced hint would have been delivered: not on a refused call.

**After a compaction or a clear the hint comes again.** Claude Code loads `CLAUDE.md` again at that point, but not what a hook said earlier. The SessionStart matcher covers `compact` and `clear`, and on those sources the hook removes the session's own marker folder and does nothing else: no notices, no update check, no `session` event. A subagent's folder stays, since its context is not the one that changed. Marker folders older than two days go with the old call markers, in the same sweep.

**The report says whether a hint is the right tool.** For each hint that names an issue, `antibody report` prints the agents it reached (in shadow: would have reached) and sorts the issue's failures in the window into three groups: in an agent after the hint's first match there (a hint could have helped), on the first matching call itself, by call id (only a deny can stop these), and where the trigger had not matched in that agent (the trigger is too narrow). Only failures at or after the hint's first hit in any agent (a delivery or a shadow match) go into those groups. Earlier ones are counted as "before the hint's first hit (not judged)": the day after the review adds a hint, nearly every failure in a 7-day report is from before it existed, and none of them says anything about its trigger. The groups and that count add up to the issue's failures in the window.

For an enforced hint the report adds the failures per 100 sessions in the 7 days before the rule's `stateChanged` and the 7 days after it, with the counts, marked `ROSE` when they went up by at least 3 failures and by more than half: most of these issues see under 10 failures a week, and a smaller threshold is noise. Three things keep that flag honest, because the review acts on it:

- **The day of the change is in neither span.** `stateChanged` is a date. Failures on the morning of a promotion happened before it, and counted as "after" they would flag the hint for what it had not yet been told to prevent. Before is the 7 days that end when that day starts; after is the 7 days that begin when it ends.
- **No comparison across the start of session logging.** Sessions are every session in the log, started or not, but session starts are logged only from the release that added them. Before the first one, only sessions that hit an event are in the log, so a rate per 100 sessions reads high. When the 7 days before begin earlier than the first logged session start, the report prints the two failure counts, says the rates can't be compared and why, and flags nothing.
- **Whole-number comparison.** "More than half again" is tested by cross-multiplying counts and sessions: as two floating-point rates, exactly half again (1 in 9 against 4 in 24) comes out a hair over.

`antibody friction`'s G3, the rate before and after each fix, counts the sessions that hit an event. A hint's trigger matches normal use, so its `hint` and `shadow` events land in nearly every session; G3 leaves events with action `hint` out of that count, or every fix would read better once a hint exists. The judgement is `judge()` in `lib/hints.mjs`, a function of the events, the rules and the issues.

Not verified: that hook text arrives when the hook makes no permission decision (warns and rewrites already rely on it), and that Claude Code runs a plugin's SessionStart hook on a compaction or a clear. If a real session shows a hint not arriving, that is a finding to report, not to work around.

## From `learned.md` to hints

`learned.md` loads into every session, and into each subagent whose type loads `CLAUDE.md`, whether or not they touch what a line is about. On one install it stood at 2,988 of its 3,000 bytes, and several lines had not moved the failures they target: most of those failures were an agent's first attempt, with the line already in context. So the review keeps `learned.md` for knowledge with no trigger (a habit, a convention, a fact about the host) and moves every line that has one (a tool, a command or an input field it is about) to a hint. This is the review's prompt (`commands/review.md`), not code: the report gives it the numbers, and it moves a line on them.

- **A line with a trigger gets a hint:** the line as the message, the trigger as `tools` and `match`, the line's issue, and at least one `fire` and one `pass` case from the log. `rule add` starts it in shadow.
- **The line stays while the hint is in shadow.** A shadow hint delivers nothing, so a line removed then would leave every agent with neither.
- **The line leaves in the run that promotes the hint, not after a trial alongside it.** With both present the hint alone is never tested: a failure rate measured while the line is still loaded can't show what the hint does by itself, and the line's cost is still being paid. Leaving at promotion makes the 7 days after it the test, with the 7 days before it, line loaded, to compare with.
- **The promotion is recorded as the issue's fix** (`issue fix`, which sets `fixedAt` again). An issue is recurring on any failure after its `fixedAt`, and that date was set when the hint was added in shadow, where it said nothing. Without a new date the failures of the shadow period would send an issue up the ladder in the run that promotes its hint, before the hint had been tried. For the same reason the ladder leaves alone an issue whose hint was promoted in the same run: the report it reads was printed before the promotion.
- **The line comes back, and the hint is demoted, when the failures rise.** That is the report's `ROSE` mark on an enforced hint: the issue's failures up by at least 3, and by more than half per 100 sessions, in the 7 days after the promotion. The hint's message is the line, so nothing is lost on the way back. A hint demoted this way has had its trial and is never promoted again: `rule add` writes no `stateChanged` date and a promotion or a demotion does, so a shadow hint whose rule file carries one is such a hint, though the report still marks it ready to promote. The issue goes up the ladder from there: the line that was put back becomes a warn rule.
- **A shadow hint's hits are normal use.** A rule's shadow hits are read as mistakes it would have caught; a hint's trigger matches the first use of a tool in every agent. So a hint is promoted when its hits are the calls the line is about, with the usual hit and session counts.
- **Where no hint can help, the review goes up the ladder.** When the report puts most of an issue's failures on the first matching call itself, the telling comes too late, and a warn's text arrives with the result as a hint's does. The answer is a rule that acts before the call: a deny or rewrite. Once that rule is enforced, the hint that was never promoted is retired.
- **A trigger is on a tool the pre-call hook runs for.** `rule add` takes any tool name, and a hint on Read or another tool the hook doesn't run for would be added and never fire, with its line waiting on it for good. A line about such a tool counts as having no trigger and stays in `learned.md`.
- **The ladder for a recurring issue has the hint at the line's level:** a note; then a hint when the fix has a trigger, or a `learned.md` line when it has none; then a warn rule; then a deny or rewrite. An issue whose hint is in shadow and has never been promoted waits, because that level has not been tried yet. Nothing bounds that wait for a hint whose trigger is used too seldom to reach the promotion counts within the report's week: no number has been decided for it, and the line is still loaded meanwhile. A line removed because its hint took over is not added back by the ladder: that would undo the move with no evidence that the line did better, and only the rise after a promotion is such evidence.
- **Every line ends with its issue's id,** as one `-` item ending `(AB-0000)`. That is the form `friction` reads to count an issue's failures against its line, and it is how a line and its hint are known to be about the same issue.

Not verified: how the review behaves on a real data folder. A prompt can only be judged by running it, so the first converted line is checked by hand after a release.

## A stale task list

A long run can do the work and still look stuck: the person checks the task list (TodoWrite, the Task tools, or the desktop app's `update_plan`), and the list can sit on step one for hours while commits and PRs land. antibody records when a session last touched its list. When a commit, push, PR create/merge or Jira transition lands and the list is older than `stalePlanMs` (15 minutes), the model is reminded to update it, and a `stale-plan` event is logged. A session that never keeps a list hears nothing. How long a turn runs is not checked: a long turn is often what the person asked for.

Two limits keep the reminder to where it works. A subagent shares its parent's session id but can't update the list the person watches, so it is never reminded and its own list never resets the session's clock (up to 2026-12-06, 43% of reminders went to subagents and none led to an update). And each reminder the list doesn't answer doubles the wait for the next: 15 minutes, then 30, then 60. A session whose list is still right is told so a few times, not 48. When the list changes after a reminder, a `plan-update` event records how soon.

## Measuring antibody itself

Everything antibody does to a session costs it something: a message is tokens, and a refusal, a Stop block or a note sent on its own is a turn. `antibody friction` adds that up per 100 sessions, next to the checks that what antibody prevents is still prevented, so a change that makes it quieter can be told from one that makes it worse.

The numbers come from the event log, not from transcripts, whose wording changes whenever a message does. So the hooks log their own side: a `session` event at each session start (the count of sessions, including the ones where nothing went wrong), and a `said` event for each message to the model, with which message it was, its length and the agent it went to. These, with `plan-update` and `agent`, are bookkeeping: `report` leaves them out. In an issue's rate before and after its fix, only failures, timeouts, stalls and interrupts count: a block or a warn is the rule working.

`learned.md` has a cost too, and a line in it is worth that cost only where it stops a failure, so the log carries what is needed to measure both before a line is moved out of it:

- **Where an event came from.** Every event a hook logs carries the `agent_type` when the hook input has one, and `call`, the hook's `tool_use_id`, so a rule hit, the failure of the same call and what antibody said about it can be joined. A field the input lacks is left out.
- **What `learned.md` loads.** The `session` event carries `learned`, the file's size in characters at that start (0 with no file). A `SubagentStart` hook logs an `agent` event with the session, the subagent's id and its type, and says nothing: text at spawn would be one more always-loaded list, which is what didn't stop the first mistake. `friction` prints the characters per session start and the subagent starts by type, and does not multiply them: which agent types load `learned.md` is Claude Code's choice (on one machine a general-purpose subagent had it and an Explore subagent did not), and the log can't see it. A session whose only event in the window is a subagent start counts as a session in `friction`'s rates, as one whose only event is a `said` already did: it was at work, and its start may be older than the window or not logged at all (a resumed session logs none).
- **Where its issues fail.** For each issue id a line of `learned.md` names (an `AB-0000` id in a list item), `friction` counts the issue's failures, timeouts, stalls and interrupts in the window, split by main session and subagent, and by whether it was the first of that issue in its session or subagent or a repeat (a failure is a first or a repeat by the whole log, not only the window). Lines that name no issue are counted as "no issue named". As with `said`, `friction` says what an older log can't tell it: the size and the subagent starts are logged only from the release that added them, and the split is counted from the first logged session start.

## Notes

A note is the session's answer to an event, and it has a type: `fix` (what worked, the default), `test` (the person's test, lint or typecheck run failed because it found something, which is its job) or `intended` (the failure was expected). Only `fix` notes are evidence: the review leaves an event answered as `test` or `intended` out of everything it learns from. The agent knows which kind a failure was, so no pattern has to guess which failures are test runs.

Asking only at the failure, before the fix is known, got a note on 29% of failures (Nov 25 to Dec 2, 2026), against 97% for stalls, which ask for an answer on the spot. So antibody asks at the two moments an answer is in hand:

- **At the recovery.** When the call that worked runs, the hook says so and gives the note command for the failed event.
- **At the end of the turn.** The Stop hook lists the session's failures and timeouts since its last check that have no note (directly, or on their recovery), and blocks once. It records what it showed and the time of the check, so the same events never block twice, and it never blocks the continuation a Stop hook forced (`stop_hook_active`). A failure that matched a known issue is skipped: its prompt asked for a note only if the known fix didn't work. A subagent's calls carry its `agent_id`, and `SubagentStop` asks the subagent about them, so the parent's Stop is never asked about calls it didn't make. `"noteCheck": false` turns the check off.

The report shows the note rate by category (failures, failures with a recovery, stalls; failures that matched a known issue aren't counted) and lists failures that recovered with no note, with the call that worked next as the likely fix.

## Parsing shell without a shell

`lib/shell.mjs` masks everything that isn't structure (quoted text, escapes, `$(...)`, backticks, comments, heredoc bodies) into same-length text, then splits on separators and pipes. Rules match structure on the masked text and read values back from the original at the same offsets. Bash and PowerShell quoting are modelled separately.

## Boundaries

| Who | Can change |
|---|---|
| Any session | nothing in antibody's state except `note` (and issue files) |
| The review (unattended) | issues, data rules and their states, `learned.md`, its review file, and through `apply` (tested, rolled back on failure) local guards and helpers in `~/.claude/bin` |
| A person | packs (by release), settings, permissions, `~/.claude/CLAUDE.md` |

`core` rules enforce the bottom row for `CLAUDE.md` patches against shell writes too, since permission deny rules cover only the file tools. Settings and permissions are Claude Code's to guard; the opt-in `protect-settings` pack adds an ask for anyone who wants antibody in front of them as well. In auto mode an ask steps aside for Claude Code's own permission checks.
