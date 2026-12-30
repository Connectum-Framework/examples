#!/usr/bin/env bash
# Only the rotation instance is disposable. The demo database and server stay up.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
compose=(docker compose --profile test)
# Compose assigns each run its own container and DNS name. Register cleanup
# only after creation succeeds, and never stop another invocation's service.
id="$("${compose[@]}" run --rm --no-deps -d spicedb-rotation)"
cleanup() {
    docker stop "$id" >/dev/null
}
trap cleanup EXIT

name="$(docker inspect --format '{{.Name}}' "$id")"
export SPICEDB_ROTATION_HOST="${name#/}"
until [[ "$(docker inspect --format '{{.State.Health.Status}}' "$id")" == healthy ]]; do
    if (( SECONDS >= 60 )); then
        echo "Rotation instance did not become healthy" >&2
        exit 1
    fi
    sleep 1
done
"${compose[@]}" run --rm --no-deps -T spicedb-rotation-init </dev/null
"${compose[@]}" run --rm --no-deps -T -v "$PWD/tests:/app/tests:ro" \
    -e "SPICEDB_ENDPOINT=http://${SPICEDB_ROTATION_HOST}:50051" app \
    node --test --test-reporter=spec tests/rotation/spicedb.test.ts </dev/null
