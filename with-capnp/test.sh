#!/usr/bin/env bash
# Run after docker compose up --wait.
set -euo pipefail
cd "$(dirname "$0")"
base="http://127.0.0.1:${PORT:-8080}"
method=/greeter.v1.GreeterService/SayHello
for version in --http1.1 --http2-prior-knowledge; do
    curl -fsS --max-time 10 "$version" -H 'Content-Type: application/json' \
        -d '{"name":"Ada"}' "$base$method" | jq -se '. == [{"message":"Hello, Ada!"}]'
    reply=$(curl -sS --max-time 10 "$version" -H 'Content-Type: application/json' \
        -d '{}' -w '\n%{http_code}' "$base$method")
    [[ ${reply##*$'\n'} == 400 ]]
    jq -se '. == [{"code":"invalid_argument","message":"name: must be at least 1 characters [string.min_len]"}]' \
        <<< "${reply%$'\n'*}"
done

service=(docker compose exec -T server)
for protocol in grpc grpcweb; do
    "${service[@]}" node_modules/.bin/buf curl --protocol "$protocol" --http2-prior-knowledge \
        --schema proto -d '{"name":"Ada"}' "http://127.0.0.1:8080$method" |
        jq -se '. == [{"message":"Hello, Ada!"}]'
done
result=$("${service[@]}" timeout 10 ./gen/client 127.0.0.1:8080)
printf '%s\n' "$result"
[[ $(grep -c 'PASS$' <<< "$result") == 5 ]]
