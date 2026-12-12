FROM debian:13-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl g++ capnproto libcapnp-dev
WORKDIR /src
COPY checksums.txt .
RUN curl -fsSLO 'https://raw.githubusercontent.com/capnproto/capnproto/v1.1.0/c++/samples/calculator{.capnp,-client.c++,-server.c++}' \
    && sha256sum -c checksums.txt \
    && capnp compile -oc++ calculator.capnp \
    && g++ -std=c++17 calculator-client.c++ calculator.capnp.c++ -lcapnp-rpc -lcapnp -lkj-async -lkj -o client \
    && g++ -std=c++17 calculator-server.c++ calculator.capnp.c++ -lcapnp-rpc -lcapnp -lkj-async -lkj -o server

FROM debian:13-slim AS calculator
RUN apt-get update && apt-get install -y --no-install-recommends libcapnp-1.1.0 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/client /src/server /usr/local/bin/
USER nobody
CMD ["server", "0.0.0.0:7000"]

FROM debian:13-slim AS gateway
RUN apt-get update && apt-get install -y --no-install-recommends haproxy openssl curl libcapnp-1.1.0 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/client /usr/local/bin/
COPY haproxy.cfg /etc/haproxy/haproxy.cfg
COPY start.sh /usr/local/bin/
USER haproxy
WORKDIR /tmp
CMD ["sh", "/usr/local/bin/start.sh"]
