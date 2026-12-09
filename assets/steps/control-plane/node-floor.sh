#!/usr/bin/env bash
# Refuse a Node.js older than FLOOR (versions.env's PASEO_NODE_MIN): the node on PATH, which
# paseo's `/usr/bin/env` shebang runs under, not the /usr/bin/npm-22 setup installs with.
# setup-host.sh runs it as factory on factory's PATH before it downloads anything. npm only warns
# about engines.node, and the daemon would then fail on the worker. It needs no root and no
# worker, so tests/test_node_floor.py runs it with stand-in node versions.
set -Eeuo pipefail

fail() { printf 'fffactory Paseo setup: %s\n' "$*" >&2; exit 1; }

readonly version_pattern='^v?([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})$'
readonly floor=${1:-}

[[ ${floor} =~ ${version_pattern} ]] ||
  fail "the Node.js floor '${floor}' is not a version MAJOR.MINOR.PATCH"
floor_parts=("${BASH_REMATCH[@]:1}")

found="$(node --version 2>/dev/null)" || found=''
[[ ${found} =~ ${version_pattern} ]] ||
  fail "cannot read the version of the Node.js on PATH (node --version); Paseo needs ${floor} or later"
found_parts=("${BASH_REMATCH[@]:1}")

# Numerically, major then minor then patch: 22.100.0 is newer than 22.16.0.
for part in 0 1 2; do
  ((10#${found_parts[part]} == 10#${floor_parts[part]})) && continue
  ((10#${found_parts[part]} > 10#${floor_parts[part]})) && exit 0
  fail "Node.js ${found} is older than ${floor}, the oldest the pinned Paseo supports"
done
