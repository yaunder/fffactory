# 0003 — The factory foreman

Status: adopted. Extends [0002](0002-fffactory-v2.md); does not supersede it.
The [foreman design](../designs/factory-foreman.md) describes the direction. The
[roadmap](../roadmap/factory-foreman/roadmap.md) sequences the work and records
the reasoning behind each choice.

## Decision

A factory that dispatches has exactly one **foreman**, the sole dispatch
authority. factory.json declares the host it runs on: the single worker, or
another node. There is one dispatch code path whatever the factory's size: a
one-worker factory pays for no extra machine, and adding a worker adds capacity
the foreman schedules into.

Workers become **dispatch targets**. They host runs and keep their checkouts;
they no longer select work. The per-worker dispatcher
(`fffactory host dispatch run`), its shipped dispatch skill and its Paseo
schedule trigger are removed.

The foreman's interface is an MCP server, read-only at launch: dispatch
status, runs across workers, and stuck agents with what they wait on. Acting
through it, such as answering a prompt or ticking now, comes later; stopping
dispatch stays with `fffactory`, and answering prompts stays in Paseo's
clients. The MCP gateway planned over Paseo
([research §The MCP gateway's two questions](../research/paseo-0.20.x.md#the-mcp-gateways-two-questions))
becomes this surface rather than a second central service.

In the first release the foreman's rules are today's dispatch policy,
unchanged: readiness, dependencies, duplicates, capacity and the
[pickup marker](../specs/dispatch.md#the-pickup-comment). They sit behind a
seam; what decides dispatch in the long term is open. With one dispatch owner,
today's dispatch lock and pickup marker are a sufficient claim, so there is no
claim store.

Each worker declares its lane slots, `epic` and `issue`, in place of today's
fixed one of each ([dispatch §Capacity](../specs/dispatch.md#capacity)).
Factory-wide caps are out of scope.

factory.json moves to schema version 2: a top-level `foreman`, holding its
placement host and the settings `hosts[].dispatch` held, replaces
`hosts[].dispatch`, and each host gains its lane slots. A change to what an
existing document means needs a new version
([instance configuration](../specs/instance-configuration.md#document-schema-version-1)).
`fffactory upgrade` gains the v1→v2 migration, delivering part of M3's schema
migration ([v2 design §Milestones](../designs/fffactory-v2.md#milestones)).

One release carries the whole change, and no factory keeps per-worker dispatch:
every factory that dispatches moves to the foreman at once.

## Rejected alternatives

- **An option flag, `local | coordinated`.** Two dispatch implementations
  forever, every feature built twice, and the cross-worker race kept in local
  mode.
- **A foreman always on a dedicated host.** A one-worker factory would pay for
  a second machine and a network hop.
- **Keeping the per-worker dispatcher as a transition mode.** A second path to
  maintain with no user: the only factory in use is the operator's own.
- **A claim store now.** Unnecessary with a single dispatch owner.
- **An agent deciding dispatch.** It loses the deterministic duplicate and
  capacity guarantees today's policy gives.
- **MCP tools that act, at launch.** More surface and authority before the
  read side is proven.
- **Keeping schema version 1 and reading `hosts[].dispatch.enabled` as
  foreman placement.** It changes an existing field's meaning without a new
  version, which the instance configuration spec forbids.
- **Editing factory.json by hand.** It operates behavior that has not shipped.
- **Releasing after the lanes phase.** It freezes schema version 2 before the
  multi-worker fields are known, forcing a version 3 and a second migration.

## Acceptance

Pending. The decision is accepted when the release that carries it is accepted
on the operator's factory, moved there with `fffactory upgrade` and `apply`.

## Migration

`fffactory upgrade`'s v1→v2 step moves one host's dispatch settings to
`foreman`, and refuses, naming why, when the foreman's placement is ambiguous. Its exact
rule is designed in the roadmap's
[phase 2](../roadmap/factory-foreman/phases/phase-2.md).
