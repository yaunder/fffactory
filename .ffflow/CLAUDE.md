# .ffflow

FFFlow's project state for this repository.

- `config.yaml`: level, stack, capture backend and the `ffflow_version` stamp. Only
  `/fff:upgrade-ffflow` moves the stamp.
- `stack.yaml`: overrides of the typescript stack cartridge's tools (Bun and Biome).
- `bin/doc_staleness.py`: run by `just check-docs`. An exact copy of the FFFlow plugin's
  `skills/audit/scripts/doc_staleness.py`; never edit it here, re-vendor it on upgrade.
- `audit.yaml` (not yet created): written by `/fff:audit` auditors only, never by hand.
