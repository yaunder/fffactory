# 0005 — The foreman's roles

Status: adopted. Refines [0003](0003-factory-foreman.md)'s foreman and
[0004](0004-public-foreman.md)'s public listener; supersedes neither. The
[plan](../roadmap/foreman-public-hardening/plan.md) sequences the work and its
[decisions](../roadmap/foreman-public-hardening/decisions.md) record the
reasoning behind each choice.

## Decision

The foreman serves each caller by **role**, and acting needs a role that
grants it. Before this decision every caller a listener admitted could call
every tool, the acting ones included, and the action log recorded that after
the fact. Acting
runs commands on a worker with its credentials, and the reads return text
people outside the team influence (pull request titles, permission requests,
agent titles) into the same session, so who may act is limited to people the
factory's operator names on purpose.

There are **two roles**:

- **reader**: the four reads, `runs_across_workers`, `stuck_agents`,
  `dispatch_status` and `blocked_work`.
- **operator**: those, and the three tools that act, `send_prompt`,
  `stop_agent` and `answer_permission`.

Every admitted caller is a **reader by default**. Whoever the tailnet admits
to the foreman's port reads it: the tailnet policy is the reader gate.

**Operators are named in factory.json**, an optional `foreman.operators` list
of tailnet logins. Making an operator is tied to the factory's own authority:
only whoever can plan and apply against the factory's account adds one, in a
plan they approve, under the factory lock. Demoting an operator who stays a
reader needs an apply; removing them from the tailnet cuts them off at once.
Once a release serving by role is applied, nobody acts until operators are
named, and `fffactory status` says so.

**Operators act over the tailnet only.** A caller is an operator only when its
identity's kind is `tailnet` and its login is among the operators, compared
without case. Every caller on the public listener, a `google_workspace`
identity, is a reader whatever its email: every way to act stays behind
WireGuard and an enrolled device, and a stolen Google session only reads.

**Tools a caller's role does not allow are hidden**, not listed and refused:
a reader's MCP client never sees an acting tool, so injected text has nothing
to call. Each acting call also re-checks the caller's role before acting, and
a refused call still writes its log line.

External users without a VPN reach the foreman over the tailnet, invited with
Tailscale's external-user invite, as readers. The public listener stays
available, off until a factory declares `foreman.public`, and serves reads
alone.

The rule is `roleOf` and each role's tools `ROLE_TOOLS`, in
`src/domain/foreman-role.ts`. Two choices are deferred at it:
`TODO(re-evaluate when a role should nudge but not approve): split allow out
of operator`, and `TODO(re-evaluate when an operator must act without the
tailnet): let a public caller be an operator`.

## Rejected alternatives

- **Acting tools off the public listener only.** Every tailnet user could
  still act once external users join the tailnet.
- **No acting tools.** Drops the foreman's acting tools' purpose: someone must
  be able to nudge stuck agents.
- **No role refused, every reader named.** Safer against a loose tailnet
  grant, but every reader would need naming.
- **An approver role for `answer_permission` allow.** Not needed yet.
- **Operators granted by a Tailscale grant's app capability.** Any tailnet
  admin could make an operator outside anything fffactory plans or shows.
- **Both factory.json and a Tailscale capability, factory.json overriding.**
  Two sources of truth.
- **Matching a Google email against `foreman.operators`.** A phished
  operator's Google session could run commands on workers from the internet.
- **Acting tools listed to readers and refused.** A reader's model sees tools
  it cannot use and may keep reaching for them.
- **The public listener for external users now.** Internet exposure and an
  unauthenticated OAuth surface to defend before first use.

## Acceptance

Pending. The decision is accepted when a release carrying it serves a live
factory's foreman by role: a tailnet caller named in `foreman.operators` lists
and calls the acting tools, an unnamed one lists the reads alone, and
`fffactory status` names the operators, or says none is named.

## Migration

None in factory.json: `foreman.operators` is optional under schema version 2,
and a factory without it means what it did. What changes is behavior: after
the upgrade nobody acts until the operator names operators, then runs
`fffactory plan` and `apply`.
