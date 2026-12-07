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
- **Status is computed** from recurrence after the fix. Recurrence is a `failure`, `timeout`, `stall` or `interrupt` that matches the issue, or a matching event of a kind its `when.kind` names. A rule acting on the call (a block, ask, warn, shadow hit or rewrite) is the fix working, and otherwise every issue with a rule would read as recurring.
- **"What worked next" is data.** After a failure, the next similar successful call in the session is logged as a recovery: the fix, written by the model that hit the problem.

## Stalls

A hang isn't a failure: the call never errors. Either the person presses stop or the session kills its own background task, and the kill succeeds. antibody covers this in three ways:

- interrupts (`is_interrupt` on PostToolUseFailure) and TaskStop/KillShell are logged as `interrupt` and `stall` events, with the command and how long it ran;
- every shell call is timed (PreToolUse writes a marker, PostToolUse reads it), so slow calls show up even when they finish;
- `core.stdin-hang` refuses the most common cause before it runs: a stdin reader (`grep`, `sort`, `jq`, `tr`, ...) with no file operand and nothing piped in.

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
