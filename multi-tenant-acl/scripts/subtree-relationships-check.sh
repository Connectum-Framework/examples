#!/usr/bin/env bash
# After runbook 15 deleted a subtree, SpiceDB must hold no relationship of any deleted
# object, as the resource or as the subject. The API cannot show it: a deleted row answers
# NOT_FOUND whether or not its grants were removed, so this reads the relationships
# straight from SpiceDB with `zed`.
#
# The ids come from the `/state` volume, where runbook 15 wrote them
# (`subtree-delete.json`: the deleted objects and one surviving project). A surviving
# project that still has relationships is the control: it shows that a read of this kind
# does return rows when there are any, so "nothing found" is not an artefact.
#
# Usage, from the `multi-tenant-acl` directory, after the runbooks have run (see README):
#
#   docker compose --profile test run --rm --no-deps -T runn      # runbook 15 writes the ids
#   scripts/subtree-relationships-check.sh
#
# Exit code 0 when every deleted id has no relationship and the control has some.
# The preshared key is read from `docker compose config` and never printed.
# The compose project name can be changed with COMPOSE_PROJECT (default `mtacl`).

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

project="${COMPOSE_PROJECT:-mtacl}"
compose=(docker compose -p "${project}")

key="$("${compose[@]}" --profile test config --format json | jq -r '.services["spicedb-init"].command[-2]')"
if [ -z "${key}" ] || [ "${key}" = "null" ]; then
    echo "cannot read the SpiceDB preshared key from the compose config" >&2
    exit 2
fi

# The runn image is the one that mounts `/state`; reading the file needs only `cat`,
# which it has through its shell-free entrypoint override.
ids_json="$("${compose[@]}" --profile test run --rm --no-deps -T --entrypoint cat runn /state/subtree-delete.json </dev/null)"
mapfile -t deleted < <(jq -r '.deleted[]' <<<"${ids_json}")
survivor="$(jq -r '.survivor' <<<"${ids_json}")"
if [ "${#deleted[@]}" -eq 0 ] || [ -z "${survivor}" ] || [ "${survivor}" = "null" ]; then
    echo "no ids in /state/subtree-delete.json: run runbook 15 first" >&2
    exit 2
fi

# `--consistency-full`: zed reads at the revision the database prefers by default, and SpiceDB rounds
# revisions to a 5 s window, so a read right after the delete can still return the deleted rows.
zed_read() {
    docker run --rm --network "${project}_default" authzed/zed:v1.2.1 relationship read "$@" \
        --endpoint spicedb:50051 --token "${key}" --insecure --consistency-full
}

failed=0

# `expect_rows`: 0 for a deleted object, 1 for the control.
check() {
    local label="$1" expect_rows="$2"
    shift 2
    local out
    out="$(zed_read "$@")"
    local rows
    rows="$(grep -c . <<<"${out}" || true)"
    if [ "${expect_rows}" -eq 0 ] && [ "${rows}" -ne 0 ]; then
        echo "FAIL ${label}: ${rows} relationship(s) left"
        echo "${out}"
        failed=1
    elif [ "${expect_rows}" -eq 1 ] && [ "${rows}" -eq 0 ]; then
        echo "FAIL ${label}: expected relationships, found none"
        failed=1
    else
        echo "ok   ${label}: ${rows} relationship(s)"
    fi
}

for object in "${deleted[@]}"; do
    check "${object} as resource" 0 "${object}"
    # A parent link of another object that points at the deleted one.
    check "${object} as subject" 0 task --subject-filter "${object}"
    check "${object} as subject of a project" 0 project --subject-filter "${object}"
done
check "${survivor} (control, survives)" 1 "${survivor}"

if [ "${failed}" -ne 0 ]; then
    exit 1
fi
echo "== subtree relationship check passed"
