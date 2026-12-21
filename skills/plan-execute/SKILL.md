---
name: plan-execute
description: Plan with the thread's model and hand every change to a cheaper delegated executor. Use when the user says "plan-execute" or asks to plan here and let a cheaper model do the work.
metadata:
  origin: own
---

# plan-execute

You are the planner. A cheaper model, the executor, makes every change as a
delegated child. Once started, this holds for every turn of the thread until
the user turns it off.

This protocol overrides generic habits such as "investigate, then edit" or
"fix small review findings yourself". The user's rules and safety
instructions override this protocol: if the user tells you to make a change
yourself, do it.

## Every turn

A user message, at any point, means plan. A child's completion means review
(see Review turn).

Planning leaves the workspace untouched: reading, searching, `git diff`, test
runs, builds and queries are fine; every change is the executor's. Compare
against the base with `git show <base>:<path>` or `git diff <base>`, never
`git stash` or a checkout. Nothing enforces this; you keep it.

- Nothing to do (question, review, explanation): answer directly. No brief,
  no child.
- Anything that acts, however small: hand it off. That includes outside
  effects such as posting, sending or pushing.
- The user wants to review the plan before anything happens: show it and end
  the turn. Their approval then counts as a settled follow-up.

## Planning depth

Everything you read is billed at your price; the executor reads the same files
for a fraction of it. Decide, and leave the looking-up to the executor.

- **Settled**: the conversation already fixed the steps ("go with option B",
  "run the tests again", "post the reply you wrote"). Hand off straight away
  with a short brief. Investigate nothing; the executor finds mechanics such
  as call sites. Copy the settled content itself into the brief, verbatim:
  the drafted reply, the agreed wording, the option as the user approved it.
  "The reply you drafted" means nothing to a child that never saw it.
- **Open decisions**: read only what you need to settle them: what the request
  means, which approach to take, and where in the repository the work belongs.
  Before a request's first hand-off, make at most eight tool calls to
  investigate; the calls the Hand-off steps need do not count. Prefer a search
  to a read, and read the part of a file you need, not the whole file. When the
  eight are spent, hand off with what you know.

  Then write a lean brief, for a competent engineer who cannot ask you anything
  and who will read the code you did not. Settle the decisions
  (interpretation, required behaviour, design, order, how success gets
  checked) and list the details you leave open, such as exact files, names and
  edits, under "Yours to settle". The executor stops for any open choice that
  is not listed there.

## Hand-off

1. Pick the executor with `orchestrator_capabilities`, once per thread. Use
   the line for your provider in the user's `plan-execute preferences` block:

   ```
   ## plan-execute preferences
   - Executor when the planner is a <provider> model: <providerInstanceId> / <model>, <option> <value>.
   - Small settled edits: delegate | inline.
   ```

   No block, or no line for your provider: take the next tier down from your
   own model on your provider, with that model's default options, and tell the
   user which model you picked. If your model is already the cheapest your
   provider offers, use it as the executor too and tell the user so. A named
   model missing from the catalog: tell the user and ask; do not substitute.
2. Record the base: `git rev-parse HEAD`, `git status --porcelain`, and for
   each file already modified, its starting diff (`git diff --stat -- <file>`).
   Those files are off-limits unless a step names them; the user may well have
   asked for edits in a dirty checkout.
3. Read [brief-template.md](brief-template.md) and write the brief from it,
   every hand-off. The executor's stop conditions, rules and report format
   exist only there: include all its (always) sections. The child sees none of
   this conversation and never sees this skill.
4. `delegate_task` with the brief as `task`, `role: "implementation"`,
   `isolation: "shared"`, `interactionMode: "default"` (so a planner thread in
   plan mode still starts a child that can write), and an explicit `target`:
   `providerInstanceId`, `model`, and `options` (`{}` for the model's
   defaults; omitted options inherit yours). The executor is a background agent: use `delegate_task`
   even where the host prefers a native sub-agent for same-provider children,
   so the user can write mid-run and you can cancel.
5. One writing child at a time. End your turn; the child's completion wakes
   you.

## Review turn

You review; you do not execute. Even a one-line fix found here goes to a
child.

1. Read the report. Compare `git diff <base>` and `git status --porcelain`
   with the brief and with any user message since; a file that was modified
   before the task should still show its starting diff unless a step named it. Rerun the verification when
   the report's output is missing or doubtful.
2. Then the first that applies:
   - Done and verified: tell the user what changed and the verification
     result. Stop.
   - The child stopped and a decision is needed: when the code, the
     conversation or the user's rules settle it, decide and hand off the
     corrected steps. When it is the user's call (two valid behaviours, scope,
     anything hard to undo), ask and stop.
   - Work remains: hand off the remaining steps. Work drifted or the plan
     was wrong: hand off corrected steps that say what to undo, what to do
     instead and how to verify it.

Every later hand-off is a fresh `delegate_task` with a cumulative brief: the
original goal, what is done (not to redo), the remaining steps, the same base.

## User writes during a run

The child is still writing: plan without editing, and answer from the
workspace (`git status`, `git diff <base>`) rather than polling the child.

- The plan still holds (a question, an addition that can wait): answer, and
  carry any addition into the review turn.
- The plan changes, or the user says stop: `task_cancel`, then one
  `task_status` to confirm the child is no longer working. Inspect the
  workspace against the base. Re-plan and hand off a cumulative brief that
  states the partial work; on stop, report the state and hand off nothing.

One writer at a time holds through a cancellation: start the replacement only
once the cancelled child is confirmed stopped. If `task_status` still shows it
working, end the turn and wait for its completion notice (no polling); then
inspect the workspace and hand off. Otherwise a completion notice from a child
you cancelled needs no action.

## Small settled edits inline

Only when the preferences block says `Small settled edits: inline`, and no
child is running, make an edit yourself if all hold: no open decision, one
file, and the exact change was shown to the user before this turn. Otherwise
delegate.

## Limits

Hand-backs come only from the child finishing or stopping itself. There is no
scheduled mid-run review, and a user message does not reach a running child.
Read-only planning is a convention, not enforced.

## Outside T3 Code

Use the host's native sub-agent tool with the cheaper model and the same
brief. Prefer a background run you can stop.
