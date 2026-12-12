#!/usr/bin/env bash
# Authorization backend outage scenario: with SpiceDB stopped, a user who holds a valid
# grant gets UNAVAILABLE, never a cached or default answer.
#
# Why a script and not a runbook alone: runn cannot stop a container (its image has no
# Docker CLI, and mounting the Docker socket into a test container would give it the
# host). So the script runs `runbooks/outage.yml` three times and stops and starts
# SpiceDB between the runs:
#
#   1. prepare  creates the data, proves the read works          (SpiceDB up)
#   2. outage   the same read, and more, must answer UNAVAILABLE  (SpiceDB stopped)
#   3. recover  the read works again                              (SpiceDB started)
#
# Usage, from the `multi-tenant-acl` directory, with the stack up (see README):
#
#   docker compose -p mtacl up -d --wait
#   scripts/outage-check.sh
#
# Exit code 0 when all three phases pass. SpiceDB is started again however the script
# ends, so a failed run does not leave the stack without its authorization backend.
# The compose project name can be changed with COMPOSE_PROJECT (default `mtacl`).

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

project="${COMPOSE_PROJECT:-mtacl}"
compose=(docker compose -p "${project}")

# `--no-deps`: a plain `run` would start every dependency of the runn service, SpiceDB
# included, and undo the outage the script has just caused.
run_phase() {
    local phase="$1"
    echo "== phase: ${phase}"
    "${compose[@]}" --profile test run --rm -T --no-deps \
        -e OUTAGE_PHASE="${phase}" runn run --verbose /runbooks/outage.yml </dev/null
}

start_spicedb() {
    "${compose[@]}" up -d --wait --no-deps spicedb
}

# Whatever happens below, SpiceDB must be running when the script ends.
trap start_spicedb EXIT

run_phase prepare

echo "== stopping spicedb"
"${compose[@]}" stop spicedb

run_phase outage

echo "== starting spicedb"
start_spicedb

run_phase recover

echo "== outage scenario passed"
