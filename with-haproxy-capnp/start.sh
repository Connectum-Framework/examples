#!/bin/sh
set -eu
umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost \
    -keyout key.pem -out cert.pem
cat cert.pem key.pem >local.pem
exec haproxy -db -f /etc/haproxy/haproxy.cfg
