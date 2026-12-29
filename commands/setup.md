---
description: Set antibody up after installing the plugin. Creates the data folder, checks the install, and asks once whether the review may run by itself and whether you want a weekly ask to send a field report.
---

You are walking the person through antibody's first-time setup. Keep it short: run the steps, then give one summary.

`antibody` is on PATH in your shell tools (the plugin's `bin/` folder). If the shell says it isn't found, use `node "${CLAUDE_PLUGIN_ROOT}/bin/antibody.mjs"` instead for every step.

1. Run `antibody init` and keep its output. It is safe to run again: it never overwrites `config.json` or `learned.md`.
2. Run `antibody doctor`. If a line says FAIL, stop and report it.
3. Run `antibody review --question`. If it prints nothing, the person was asked before or already runs the review: say nothing about it. If it prints the question, give it to them word for word and wait for their answer. Yes: run `antibody review --auto on` (antibody asks them to approve it). No: run `antibody review --auto off`, and say in one line that `/antibody:review` runs it by hand. Never answer it for them; no answer counts as no.
4. One line: the data folder and the packs that are on.
5. If the `init` output has the `auto-update on` command, give it exactly as printed, for their own terminal, as the one thing you recommend, with this one sentence: new versions of antibody then arrive by themselves, and one can run before they have read what changed. If the output doesn't have it, auto-update is on already or they turned it off: say nothing about it. Never run it yourself, even if asked. Setup is finished without it.
6. One line, as optional: the `permissions --apply` command from the `init` output, exactly as printed, for their own terminal; it adds deny entries for their settings and antibody's files and lets every `antibody` command run unasked, and it includes step 5's command. antibody works without it. Never edit `settings.json` or `CLAUDE.md` yourself, and don't run `permissions --apply` yourself, even if asked.
7. Last, run `antibody share --question`. If it prints nothing, the person was asked before: say nothing about field reports. If it prints the question, give it to them word for word and wait for their answer. Yes: run `antibody share --on` (antibody asks them to approve it). No: run `antibody share --off`. Never answer it for them; no answer leaves it unanswered, and they won't be asked again.
