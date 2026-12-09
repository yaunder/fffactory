# docs

Prose about fffactory, one directory per kind. [AGENTS.md](../AGENTS.md)
governs where any of it conflicts.

- `decisions/`: one numbered record per choice, with a status line: `adopted`,
  or `superseded by NNNN`, after which only the status line changes. The
  [index](decisions/README.md) lists each with its status.
- `designs/`: direction and scope, with a status line. A design authorizes no
  operation and is never the contract for a shipped command; its spec is.
- `specs/`: shipped behavior only, naming the tests that hold it. A
  capability's spec is born with its first behavior, never as a skeleton.
- `research/`: dated, point-in-time findings with their evidence. A later
  direction adds a pointer; it never rewrites the findings.
- `roadmap/`: roadmap and plan rationale committed by `/fff:plan-capture`, one
  directory each; history once its work ships.
