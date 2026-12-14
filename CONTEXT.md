# Factory language

The factory connects prepared workers, captured work, and supervised execution.
These terms distinguish the work to be done from the attempts to execute it.

## Layers

The factory uses the four layers Dex Horthy and Vaibhav Gupta defined on AI
That Works, as the software factory overview does. fffactory declares all four
from factory.json and a pinned release.

| Layer | What it is | In the factory |
| --- | --- | --- |
| Orchestration | Whatever assigns work to agents, tracks how it is going, and decides what happens next | Three peer parts: [dispatch](#dispatch) policy and the [trigger](#trigger) on the [foreman](#foreman)'s host, and the [execution backend](#execution-backend) on each worker. The trigger is the foreman's systemd timer; Paseo is the execution backend today, and its apps on phone and laptop the supervision path. |
| Harness | The coding agent itself | Claude Code and Codex at pinned versions, with the FFFlow plugin |
| Dev environment | What the agent needs to build and test | Packages, user accounts, and the repositories placed on the worker |
| Compute | Where the agent runs | EC2 instances defined in Terraform, reached over Tailscale |

Keeping each layer's software installed and healthy, Paseo's included, is not
a layer: it is what fffactory does to every layer, as it pins the harness.

## Term index

- [Worker](#worker)
- [Work item](#work-item)
- [Run](#run)
- [Session](#session)
- [Dispatch](#dispatch)
- [Trigger](#trigger)
- [Supervision](#supervision)
- [Execution backend](#execution-backend)
- [Foreman](#foreman)
- [Dispatch target](#dispatch-target)

## Definitions

### Worker

A machine prepared to execute work for a factory.

**Avoid:** Builder when describing the machine's role.

### Work item

A captured request for development work produced by
[FFFlow's planning and capture workflow](https://github.com/zerotechdebt/ffflow/blob/main/plugin/skills/plan-capture/SKILL.md),
with a durable identity and completion criteria. An epic and an individual task
are different granularities of work item.

### Run

One attempt to execute a work item using a particular workflow and coding agent
in an isolated workspace. It identifies the attempt and its outcome independently
of the interactive session's availability; a deliberate retry is a new run of
the same work item.

**Avoid:** Task or session when referring to an execution attempt.

### Session

The interactive execution context through which an agent works and a human can
observe or intervene. Its lifetime is separate from the work attempt: a session
may remain available after a run ends, and losing a session does not erase the
run or establish that its work succeeded.

For example, disconnecting a laptop and reconnecting to ongoing work continues
the same session and run. If execution fails and the work is deliberately
retried, that is a new run, even if the existing session is reused.

### Dispatch

The selection and launch of eligible work within the factory's execution capacity.

**Avoid:** Scheduling when the intended meaning includes deciding what may run.

### Trigger

What starts dispatch on a worker, and when: a schedule or an explicit
invocation. It decides nothing about what may run; that is dispatch's. The
foreman's tick timer, a systemd timer on the foreman's host running `fffactory
host foreman tick`, is the trigger
([dispatch trigger](docs/specs/dispatch-trigger.md)).

**Avoid:** Dispatch when the intended meaning is only when it runs.

### Supervision

Human observation and intervention in a run, including reconnecting to work that
started unattended.

### Execution backend

The selected mechanism for hosting and supervising runs on a worker: it starts
and inspects runs in isolated workspaces it owns, and is how a human connects
to them ([execution backend](docs/specs/execution-backend.md)). Paseo is the
first.

It also owns repository registration: making each repository placed on the
worker available for supervision in its own terms, such as a Paseo project
([dispatch §Repository registration](docs/specs/dispatch.md#repository-registration)).

**Avoid:** Control plane when referring specifically to execution hosting.

### Foreman

The factory's one dispatch authority, placed on a host factory.json declares:
the single worker or another node. It chooses what runs, and on which
[dispatch target](#dispatch-target); its interface is MCP. This is the
direction [decision 0003](docs/decisions/0003-factory-foreman.md) adopted
([factory foreman](docs/designs/factory-foreman.md)). Shipped so far
([foreman](docs/specs/foreman.md)): factory.json's `foreman` places it on one
host, which may place no repositories
([instance configuration §A host that runs only the foreman](docs/specs/instance-configuration.md#a-host-that-runs-only-the-foreman)),
and whose dispatcher's tick chooses work across every
[dispatch target](#dispatch-target), its own host included, and launches on
them ([foreman §Dispatching across targets](docs/specs/foreman.md#dispatching-across-targets)).
Moving the tick into the foreman's service is phase 6's.

**Avoid:** Dispatcher or MCP gateway when referring to the factory-wide
dispatch authority.

### Dispatch target

A [worker](#worker) that hosts dispatched runs and keeps its checkouts but
selects no work: the [foreman](#foreman) chooses what runs on it. The
foreman's host, when it is a worker, is also a dispatch target. This is the
direction [decision 0003](docs/decisions/0003-factory-foreman.md) adopted,
and it has shipped: the foreman's host's tick chooses the work and its target
and launches there
([foreman §Dispatching across targets](docs/specs/foreman.md#dispatching-across-targets)).

**Avoid:** Executor or runner when referring to the worker a run is launched on.
