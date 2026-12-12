---
name: dispatch
description: >-
  Pull ready FFFlow epics and standalone issues of a factory's repositories
  into top-level agents on its workers, each in a fresh worktree of the chosen
  worker's execution backend.
  Use only from the declared dispatch directory on a scheduled host; never
  deploy infrastructure or converge hosts.
---

# Dispatch ready epics and issues

Run `/opt/fffactory/current/bin/fffactory host dispatch run` from the host's
declared dispatch directory, as this `factory` account. `fffactory apply` installs
this skill from the active release after the readiness gates pass, and the command
is that release's own dispatcher. The command refuses root and a different working
directory. Never run it from a worktree the execution backend created, an
unmerged branch, or a laptop checkout when operating a host.
Print its JSON summary to the timeline, including considered epics and issues
(entries carry `epic: N` or `issue: N`), skip reasons, agents started (with any
`pickup comment failed` warning) and the worker each started on, each worker's
dispatch lanes' cap and running agents before and after, and any worker it
could not read, with why.
When it exits non-zero, print its one-line error instead. Do not manually start
agents to work around a skip or a failed run.

The command uses the foreman's configuration on this host (every repository a
worker places, and every worker with its lanes), its dispatch projection, the
active release's FFFlow adoption program, and GitHub issue state; it reaches
every worker, this host included, through that worker's execution backend,
which prepares the checkout there. A repository that fails adoption is not
eligible, and a worker that cannot be read offers no slot: the work of the
repositories it places waits for a later run.

The executor provider, model and permission mode come from the host's reviewed
`factory.json` dispatch declaration. FFFlow's implement and review subagents
inherit that mode.

Each worker has two dispatch lanes, `epic` and `issue`, so neither kind of work
waits on the other. Each lane holds as many agents as that worker's `lanes` in
`factory.json` give it; a lane with none keeps the worker off that kind of
work. A full lane skips only its own kind: an epic with `host cap
reached`, an issue with `issue lane full`.

An epic (`ready`, `ffflow-epic`) is launched as `/fff:work-epic <id>`. The
pinned FFFlow (0.5.0) resolves tasks by the capture cartridge's `ffflow-task`
and `epic-<id>` labels itself. The prompt also tells the agent to create the
`epic/<id>` branch inside its new worktree, starting from the repository's
declared remote branch.

A standalone issue (`ready`, `ffflow-task`, no `epic-<id>` label, not an epic)
is launched as `/fff:work-issue <n>` in the issue lane. The prompt tells the
agent to create the issue's work branch, named by its `Branch:` line or
`issue/<n>` without one, inside its new worktree from the repository's declared
remote branch. An epic's task is never launched on its own. FFFlow 0.5.0 does
not yet promise `work-issue` for unattended use; treat its stops as you would
`work-epic`'s.

Unexpected stops remain visible in the agent timeline and any question or
permission queue the execution backend keeps: `work-epic`'s on an existing
branch, missing acceptance criteria or its review cap reached, and
`work-issue`'s on a missing spec back-link, an open dependency, new questions
after reading the spec or no `origin/<trunk>` (it resumes on an existing
branch). An enrolled client can answer there. Do not silently retry or discard
that worktree.

Right after it starts an agent, the dispatcher comments on the epic's or
issue's GitHub issue, naming the factory, the worker it started on, the agent
and the UTC launch time,
with a hidden `<!-- fffactory:dispatched … -->` marker. Work carrying that
marker in a comment by dispatch's own GitHub login is skipped `picked up by
dispatch`. Re-dispatching such work is a human act: a person deletes the marker
comment. Never delete, edit or post one yourself.

The pickup comment is the dispatcher's only GitHub write. The dispatcher
never merges, force-pushes, deletes branches or worktrees, closes, labels or
edits issues, deploys infrastructure, or runs host convergence.
