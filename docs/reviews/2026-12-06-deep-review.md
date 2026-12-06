# antibody deep review, 2026-12-06

One maintainer's real use, measured from antibody's event log and Claude Code session transcripts. Examples are generalized: work commands, paths and tool names are replaced with neutral stand-ins.

## Bottom line

antibody works. Its prevention wins are real and measurable: the stdin-hang rule caught 76 commands that would have hung, and the worst repeat failure (a harness refusal in worktree-isolated subagents) fell from about 23 a day to 2 once recall and a learned rule covered it. The refusals that hurt most in its first month are mostly gone: from November 2 to 23, 77% of refusals blocked commands that today's rules allow; since November 24 that share is about 9%.

The friction that's left comes from asking too much rather than blocking too much:

1. **The note duty fires for outcomes that aren't failures.** 54% of last week's notes were `test` or `intended` answers: lint and test runs doing their job, probes of paths that don't exist yet, a task stopped on purpose. Each is a tool call the agent makes only to tell antibody that nothing went wrong.
2. **The stale task-list nudge reaches subagents.** 43% of all nudges (487 of 1,137) landed in subagent transcripts. None was followed by a list update, and 454 of them went to subagents that never kept a list.
3. **Speculative rewrites and long messages add noise for little gain.** The empty-variable stdin rewrite fired 439 times. In 40 days the log holds one hang of that shape.

Token cost is modest: about 530 tokens of hook text per main session, counting its subagents. The real cost is extra turns (notes, refusals, Stop blocks) and attention. The single biggest token item isn't a hook message at all. It's `learned.md`, about 750 tokens loaded into every main session, and several of its lines haven't moved the failures they target.

**What to do:** keep prevention as it is. Cut asking: classify expected non-zero exits automatically, never nudge a subagent about a list it doesn't own, make speculative rewrites silent or drop them, and gate every new or changed rule, shipped packs included, on a replay against the logged corpus before it can refuse anything.

## Data and method

| Source | Size |
|---|---|
| Event log, 2026-10-28 to 2026-12-06 (40 days) | 15,553 events, 1,056 sessions |
| Session transcripts in the same window | 1,666 main sessions, 3,335 subagent transcripts, 407,928 tool calls |
| Hook messages the model saw (deduplicated per transcript) | 8,180 messages, 3.26 M characters (about 0.8 M tokens) |
| Last 7 days (baseline window) | 593 main sessions, 845 subagent transcripts, 99,084 tool calls |

- Hook messages were counted from `hook_additional_context` attachments, PreToolUse denials in tool results, and Stop-hook feedback, deduplicated per transcript and classified by their wording.
- Every logged refusal was replayed against today's rules (v0.10.0 packs plus the local data rules) to see which ones the current rules would still refuse.
- Issue recurrence is matched failures per day before and after each issue's `fixedAt`, using antibody's own matchers.
- Hook latency was timed by running the PreToolUse hook against a scratch copy of the data folder.
- Nothing in the data folder was changed.

## Friction, ranked by cost

Cost here means extra turns times frequency, weighted up when the command was correct.

### 1. Refusals shipped too broad (mostly fixed; the process gap remains)

- **Count:** 883 of 1,362 logged refusals (65%) blocked commands that today's rules allow. From November 2 to 23 the share was 77% (881 of 1,139). Since November 24 it is about 9% (21 of 223).
- **By rule (refused, then now allowed):**

  | Rule | Refused, now allowed |
  |---|---|
  | `gbw.node-eval-risky` | 341 of 366 |
  | `gbw.heredoc-writes-file` | 228 of 229 (now a warning) |
  | `gbw.sed-in-place` | 123 of 190 |
  | `gbw.heredoc-risky-body` | 94 of 97 |
  | Two legacy guards | 83 of 106 |

  Typical cases: a quoted-delimiter heredoc (`cat > x.mjs <<'EOF'`), which bash passes byte for byte, and `node -e "...split('\n')..."`, where bash leaves the backslash alone inside double quotes.
- **Cost:** agents complied. After a `node -e` refusal, the next call was a Write (a script file) 54% of the time, so each refusal cost 1 or 2 extra calls: roughly 1,500 to 1,800 wasted calls.
- **Root cause:** shadow mode applies only to new data rules. Pack rules ship enforced, and nothing replays a changed rule against the corpus that is already logged. The quote-aware rewrite fixed the rules but not that gap. The next broad rule will ship the same way.

### 2. Note duty for expected outcomes

- **Count:** since November 30, Bash failures got 407 `fix` notes and 554 `test` or `intended` notes, so 58% of answered failures weren't failures. Last 7 days: 674 of 1,252 notes (54%), or 114 per 100 main sessions.
- **What they were:**
  - `test` (268): lint 106, tests 86, typecheck 38.
  - `intended` (405): absent-path probes about 89, expected-to-fail checks about 84, tasks stopped on purpose about 67, plus `grep -c` printing 0, `[ … ]` as the last command of a chain, `git merge-base --is-ancestor`, and `diff`.
  - The stall prompt fires on every TaskStop. Since November 30 its answers were 59 `intended` against 13 `fix`.
- **Cost:** 2,214 note calls in the transcripts, about 2 per main session last week, plus up to three asks per failure (at the failure, at the recovery, at Stop).
- **Knock-on:** the review files these outcomes as issues. The open issue with the most events (218) is "probe of an absent path exits non-zero". That is a normal outcome, now feeding the healing loop as noise.

### 3. Stale task-list nudge in subagents

- **Count:** 1,137 nudges in 652 transcripts. 487 (43%) landed in subagent transcripts, and none was followed by a list update within 3 calls. 454 went to subagents that never touched a list.
- **Cause:** `stalePlan()` keys the plan timestamp on `session_id`, which subagents share with their parent, and ignores `agent_id`. A subagent's commit sees the parent's stale list and gets the nudge, but it can't update that list.
- **Payoff where it applies:** in main sessions, 425 of 650 nudges (65%) were followed by a list update within 3 calls, so the nudge works for its intended audience.
- **Heavy tail:** one long session got 48 nudges. The once-per-15-minutes cap does nothing in a 12-hour session.

### 4. A failure prompt on every failure

- **Count:** 3,611 failure prompts plus 860 known-issue recalls, about 250 characters each.
- **Cost:** each prompt carries the full absolute path to the CLI (about 90 characters, `node "…/plugins/cache/antibody/antibody/<version>/bin/antibody.mjs" note …`), even though `antibody` is on PATH in the Bash tool. It fires for expected exits too (see item 2).

### 5. Speculative rewrites that echo the whole command

- **Count:** 672 rewrite messages, averaging 530 characters, because the message repeats the full rewritten command.
- **`core.stdin-hang-empty-var`:** 439 rewrites (promoted from shadow by local config), against one logged hang of that shape in 40 days. The variable is almost always assigned earlier in the same command (`F=…; grep x $F`).
- **A local long-paths rewrite:** 206 rewrites against 4 "Filename too long" failures ever. The rewrite is harmless; the message is the cost.

### 6. Stop-hook block

- **Count:** 56 forced continuations since it shipped in 0.10.0, about 11 a day.
- **Payoff, approximate:** in 19 of the 35 that parsed cleanly, no note followed in the next 12 calls. The extra turn bought nothing there. This comes from a scan heuristic, so treat it as approximate.

### 7. Local rules with regex false positives

- **A local "write output hidden" rule for an in-house CLI:** 13 of its 21 refusals were read-only commands. Help text piped to `head` matched because the help names a write subcommand, and an `update-metadata` subcommand matched `update\b`.
- **The unbounded-`until` deny:** 41 of its 69 refusals were waits on a scratch file, not on background-task output, and a `learned.md` line explicitly allows exact-path file waits. The rule and the learned line contradict each other.

### 8. Refusing a harmless ritual instead of fixing it

- **The habit:** agents prepend a dummy heredoc (`cat > /dev/null <<'X'` then `X`, or a bare `cat > /dev/null;`) to commands. It predates antibody: first seen October 29, before the current packs existed.
- **Count:** 153 refusals over the period, 13 so far in December.
- **What it costs:** the heredoc form is harmless, so refusing it costs a turn for nothing. The bare form really hangs. Both could be rewrites that strip the prefix, with no refusal.

### 9. Hook latency

About 110 ms per PreToolUse on Bash, PowerShell, Write and Edit, and the PostToolUse hook runs again for shell calls: about 0.2 s per shell call. Reading the 17.6 MB event log costs about 40 ms, so log size isn't a problem yet.

### Checked and not a problem

- **Session-start notices:** 26 in 40 days.
- **Ask step-aside in auto mode:** 8.
- **Unattended ask-to-deny:** 10.
- **Agents reshaping commands to get past a check:** after a refusal, agents mostly took the named alternative (a Write, or the corrected flag). The dummy-heredoc ritual is the one evasive-looking habit, and it predates antibody.

## What it got right

| Win | Evidence |
|---|---|
| `core.stdin-hang` | 76 refusals; today's rule still refuses all 76, and each would have hung until the tool timed out or a person noticed (2 to 10 minutes). |
| Recall and a learned rule for the worktree-isolation harness refusal | 351 matched failures in 15 days (22.8 a day), then 42 in 19 days (2.2 a day): down 90%. |
| Subagent concurrency cap | 49 failures in 7 days, then none in 17 days. |
| Unbounded wait loops | 2.84 a day, then 0.58 a day after the rule: down 80%. |
| A deprecated linter formatter flag | failures fell from 2.4 a day to 0.04 a day (but see Misses: the refusals continue). |
| A slow log-query shape, a REPL hang from an empty heredoc, guessed output shapes | each at zero since its fix (some fixes are only days old). |
| The quote-aware parser and the narrowed rules | refusals that block allowed commands fell from 77% to about 9%. |
| Recovery logging | 2,214 "what worked next" pairs: good raw material for the review. |
| Stale-plan nudge in main sessions | 65% followed by a list update. |
| Note rate | 78% of failures answered (the review's own figure for the last week), up from 29% before the prompts moved to the recovery and Stop. |

## What it got wrong

1. **No replay gate for shipped or changed rules.** See friction item 1. The corpus to check against already exists (`replay`, `guard port` do it for local guards); packs skip it.
2. **`learned.md` lines that didn't move their failure.**
   - Guessed-path Read/Grep failures rose from 4.8 to 9.6 a day after their line landed.
   - Repo-root Grep timeouts went from 0.83 to 1.17 a day.
   - Grep look-around failures continue at 0.6 a day.
   - The file sits at 2,988 of its 3,000-byte cap and costs every main session about 750 tokens, which is more than all hook messages combined.
   - The daily review lists the same "recurring, no change, same reasons" issues run after run without retiring their lines.
3. **A deny message went stale.** A local rule's message told agents to use a CLI subcommand that a vendor upgrade had removed. Nothing checks that a rule's named alternative still works.
4. **Expected outcomes become issues.** See friction item 2. The biggest open issue by volume is a normal outcome.
5. **Refusals that don't teach.** The deprecated-formatter rule kept refusing the flag about 1.6 times a day for 24 days. It turned failures into refusals at the same rate, and the instruction that keeps producing the flag was never traced. Prevention without fixing the source is a permanent toll.
6. **Shadow rules that never decide, and rule sprawl.** Two shadow rules logged 660 hits between them and stayed in shadow. Local rules are spread over 25 files with dated names (80 rules).

## Cost

| Item | Size |
|---|---|
| Hook text in model context | 3.26 M characters over 5,001 transcripts, about 0.8 M tokens. Last 7 days: about 2,100 characters (530 tokens) per main session including its subagents. Per transcript with any message: median about 240 tokens, p90 about 720, max about 10,000. |
| Note calls | 2,214 calls, about 330 characters of command and 100 of output each (about 0.2 M tokens), and each standalone note call is an extra model turn. |
| `learned.md` | about 750 tokens in every main session: about 1.25 M tokens over the period, the largest single token cost. |
| Refusals | 1,087 in the transcripts (862 sessions): each is at least one extra turn, usually two (deny, then Write, then run). |
| Latency | about 0.2 s per shell call. |

## Recommendations (the hill-climb checklist)

The ranked checklist with targets and measurements is in the companion GitHub issue. In short:

1. Skip the stale-plan nudge when `agent_id` is set.
2. Classify expected non-zero exits without asking: test, lint and typecheck runners; `grep`, `test`, `[`, `diff` or `merge-base --is-ancestor` as the last stage with no error text; a TaskStop shortly after its own launch.
3. Make rewrites silent, or one short line without the command echo, and drop `core.stdin-hang-empty-var` unless the variable is unassigned in the command.
4. Rewrite the dummy-heredoc prefix away instead of refusing it.
5. Gate pack and data rule changes on a corpus replay: a rule that would refuse more than N% of its historical matches that recovered without a fix starts in shadow.
6. Retire or rewrite a `learned.md` line whose issue rate hasn't fallen within 7 days.
7. Use `antibody note` instead of the absolute path in every prompt.
8. Ship a `friction` report so the targets can be measured on every run.
