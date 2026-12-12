#!/usr/bin/env bash
# Run after docker compose up --wait.
set -euo pipefail
cd "$(dirname "$0")"
base="http://127.0.0.1:${PORT:-8080}"
method=/greeter.v1.GreeterService/SayHello
gateway=(docker compose exec -T gateway)
"${gateway[@]}" haproxy -c -V -f /etc/haproxy/haproxy.cfg
for version in --http1.1 --http2-prior-knowledge; do
    curl -fsS --max-time 10 "$version" -H 'Content-Type: application/json' \
        -d '{"name":"Ada"}' "$base$method" | jq -se '. == [{"message":"Hello, Ada!"}]'
    reply=$(curl -sS --max-time 10 "$version" -H 'Content-Type: application/json' \
        -d '{}' -w '\n%{http_code}' "$base$method")
    [[ ${reply##*$'\n'} == 400 ]]
    jq -se '. == [{"code":"invalid_argument","message":"name: must be at least 1 characters [string.min_len]"}]' \
        <<< "${reply%$'\n'*}"
done

buf curl --protocol grpc --http2-prior-knowledge -d '{"name":"Ada"}' "$base$method" |
    jq -se '. == [{"message":"Hello, Ada!"}]'

for version in 1.1 2; do
    reply=$("${gateway[@]}" curl -4fsS --max-time 10 "--http$version" --cacert cert.pem \
        -H 'Content-Type: application/json' -d '{"name":"Ada"}' \
        -w '\n%{http_version}' "https://localhost:8080$method")
    [[ ${reply##*$'\n'} == "$version" ]]
    jq -se '. == [{"message":"Hello, Ada!"}]' <<< "${reply%$'\n'*}"
done

for endpoint in calculator:7000 127.0.0.1:8080 127.0.0.1:8083; do
    result=$("${gateway[@]}" timeout 10 client "$endpoint")
    printf '%s\n' "$result"
    [[ $(grep -c 'PASS$' <<< "$result") == 5 ]]
done
