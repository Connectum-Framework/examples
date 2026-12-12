# EventBus + Apache Kafka: 2 Microservices with Saga Pattern

A bidirectional event-driven communication example between microservices using Apache Kafka (KRaft mode, no ZooKeeper) with a clean saga pattern for distributed order processing.

## Architecture

```mermaid
graph TB
    subgraph Kafka["Apache Kafka (KRaft mode) :9092"]
        T1["orders.v1.OrderCreated"]
        T2["orders.cancelled"]
        T3["inventory.reserved"]
    end

    subgraph OS["Order Service :5001"]
        OS_RPC["RPCs: CreateOrder, CancelOrder, GetOrders"]
        OS_EVT["Event: OnInventoryReserved"]
    end

    subgraph IS["Inventory Service :5002"]
        IS_RPC["RPC: GetInventory"]
        IS_EVT["Events: OnOrderCreated, OnOrderCancelled"]
    end

    User -->|CreateOrder / CancelOrder| OS_RPC
    User -->|GetInventory| IS_RPC

    OS_RPC -->|publish| T1
    OS_RPC -->|publish| T2
    T1 -->|subscribe: inventory-service group| IS_EVT
    T2 -->|subscribe: inventory-service group| IS_EVT
    IS_EVT -->|publish| T3
    T3 -->|subscribe: order-service group| OS_EVT
```

### Saga Flow

```mermaid
sequenceDiagram
    actor User
    participant OS as Order Service
    participant K as Kafka
    participant IS as Inventory Service

    User->>OS: CreateOrder RPC
    OS->>K: publish OrderCreated
    OS-->>User: {status: "pending"}
    K->>IS: deliver OrderCreated
    IS->>IS: reserve stock
    IS->>K: publish InventoryReserved (topic: inventory.reserved)
    K->>OS: deliver InventoryReserved
    OS->>OS: order status → "confirmed"

    User->>OS: CancelOrder RPC
    OS->>K: publish OrderCancelled (topic: orders.cancelled)
    OS-->>User: {status: "cancelled"}
    K->>IS: deliver OrderCancelled
    IS->>IS: release stock → "released"
```

## Quick Start

### Prerequisites

- Node.js >= 25.2.0
- Docker + Docker Compose
- pnpm >= 10

### Running

```bash
# 1. Install dependencies
pnpm install

# 2. Generate protobuf code
pnpm run build:proto

# 3. Start Kafka (KRaft mode) and create the example's topics
docker compose up -d kafka kafka-init

# 4. Start microservices (in separate terminals)
KAFKA_BROKERS=localhost:9092 pnpm run start:order      # port 5001
KAFKA_BROKERS=localhost:9092 pnpm run start:inventory   # port 5002
```

The `kafka-init` service creates the topics before anything subscribes to them, the way a production cluster has its topics provisioned up front. `@connectum/events-kafka` does not create topics by default (`consumerOptions.allowAutoTopicCreation` is `false`), and Kafka 4 answers the first subscribe to a missing topic with `UNKNOWN_TOPIC_OR_PARTITION`, which the kafkajs consumer does not retry. When you add an event with a new topic, add it to the list in `docker-compose.yml` too.

### Testing

```bash
# Create an order
curl -X POST http://localhost:5001/orders.v1.OrderService/CreateOrder \
  -H "Content-Type: application/json" \
  -d '{"product":"Widget","quantity":5,"customer":"Alice"}'

# Check status (after 2-3 seconds — "confirmed")
curl -X POST http://localhost:5001/orders.v1.OrderService/GetOrders \
  -H "Content-Type: application/json" -d '{}'

# Check reservations
curl -X POST http://localhost:5002/orders.v1.InventoryService/GetInventory \
  -H "Content-Type: application/json" -d '{}'

# Cancel an order
curl -X POST http://localhost:5001/orders.v1.OrderService/CancelOrder \
  -H "Content-Type: application/json" \
  -d '{"orderId":"<ORDER_ID>","reason":"Changed my mind"}'
```

### Check event topics

After generating the protobuf code, run `pnpm test:topology` without Kafka.
The test calls the order RPCs in process and traces the actual handlers through
two event buses sharing a `MemoryAdapter`. It records the message type, the topic
sent to the adapter and any explicit `publish` override.

With the Compose stack running, `pnpm test` also compares that local trace
with Kafka's topic list. The checker only reads the inventory. It ignores
unrelated topics and reports missing inventory or unobserved publications
as unchecked. Either an unchecked result or a mismatch fails the check.

`tests/topology.ts` resolves selected handler routes and publish-only
`publishes` declarations with the framework's topic resolver. A test descriptor
shows how moving `OrderCreated` into `orders.v2` requires the new topic
`orders.v2.OrderCreated`, while the explicit `orders.cancelled` name stays
the same. A stable topic name says nothing about payload compatibility.

### Failure and restart

The e2e suite (`pnpm test`, with the stack running) also checks what the example does when things go wrong:

- an order for the product `FLAKY` makes the inventory handler fail on every run of its first delivery. The retry middleware runs it `maxRetries` more times, the failure reaches the adapter, and the message is delivered again. The order must still be confirmed and handled once after the redelivery, and its neighbours in the topic must be neither lost nor repeated;
- the failure is reported in the inventory service log as `handler error for <topic>[<partition>]@<offset>`;
- the inventory service is stopped, two orders are placed while it is down, and it is started again. Both orders must be confirmed, once each, and the order acknowledged before the stop must not be delivered again;
- an order for `FLAKY` is published while the inventory service is stopped together with an order before it and two after it, so they arrive in one fetched batch: all must be confirmed, the failing order's handler runs several times and succeeds once after the redelivery, every other order is handled once, and neither order behind the failure may be dropped with the rest of the batch.

The suite calls `docker compose` in the example directory: it stops `inventory-service`, brings it back with `docker compose up --no-deps` and reads its log. The redelivery check waits up to 90 seconds for the retry backoff, the adapter's redelivery delay and the consumer's fetch cycle. The restart check waits up to 120 seconds as headroom: in the runs the stopped consumer left its group cleanly and rejoined in about 3 seconds, so the deadline covers that rejoin plus delivery of the messages published while it was down, not an observed wait. The first three checks pass on `@connectum/events-kafka` 1.3.0, the version the lockfile installs, and fail on 1.0.0; 1.1.x and 1.2.x were not run against them. The batch check passes on 1.3.0 and was shown to fail on an adapter modified to drop the rest of a batch, not on a published version.

### Stopping

```bash
docker compose down
```

---

## Project Structure

```
with-events-kafka/
├── proto/
│   ├── connectum/events/v1/options.proto   # Custom topic option
│   └── orders/v1/orders.proto              # Shared proto definition
├── src/
│   ├── order-service.ts                    # Entrypoint: Order Service (:5001)
│   ├── inventory-service.ts                # Entrypoint: Inventory Service (:5002)
│   ├── orderEventBus.ts                    # EventBus config for Order Service
│   ├── inventoryEventBus.ts                # EventBus config for Inventory Service
│   ├── retryPolicy.ts                      # Retry count shared by the bus and the failure test
│   └── services/
│       ├── orderService.ts                 # CreateOrder, CancelOrder, GetOrders RPCs
│       ├── orderEvents.ts                  # OnInventoryReserved handler
│       ├── inventoryService.ts             # GetInventory RPC
│       └── inventoryEvents.ts              # OnOrderCreated, OnOrderCancelled handlers
├── tests/e2e/                              # E2E: saga, failure and restart
├── docker-compose.yml                      # Kafka (KRaft) + 2 services
├── Dockerfile                              # Multi-stage build
└── package.json
```

## Custom Topics (Proto Options)

Connectum EventBus allows defining custom topic names via the proto option `(connectum.events.v1.event).topic`:

```protobuf
import "connectum/events/v1/options.proto";

service InventoryEventHandlers {
  // Default topic: orders.v1.OrderCreated (from message typeName)
  rpc OnOrderCreated(OrderCreated) returns (google.protobuf.Empty);

  // Custom topic: orders.cancelled
  rpc OnOrderCancelled(OrderCancelled) returns (google.protobuf.Empty) {
    option (connectum.events.v1.event).topic = "orders.cancelled";
  }
}
```

When publishing to a custom topic, specify `topic` in the options:

```typescript
await eventBus.publish(OrderCancelledSchema, data, { topic: "orders.cancelled" });
```

## EventBus Configuration

Each microservice creates its own EventBus instance with a separate consumer group:

```typescript
// orderEventBus.ts
const KAFKA_BROKERS = (process.env.KAFKA_BROKERS ?? "localhost:9092").split(",");

export const orderEventBus = createEventBus({
    adapter: KafkaAdapter({ brokers: KAFKA_BROKERS, clientId: "order-service" }),
    routes: [orderEventRoutes],
    group: "order-service",
    middleware: { retry: { maxRetries: 3, backoff: "exponential" } },
});
```

## Docker Compose

```yaml
services:
  kafka:                       # Apache Kafka in KRaft mode (no ZooKeeper)
    image: apache/kafka:4.2.0
    ports: ["9092:9092"]
    environment:
      KAFKA_NODE_ID: "1"
      KAFKA_PROCESS_ROLES: "broker,controller"
      KAFKA_CONTROLLER_QUORUM_VOTERS: "1@kafka:9093"

  order-service:               # Order microservice
    ports: ["5001:5001"]
    environment:
      - KAFKA_BROKERS=kafka:29092

  inventory-service:           # Inventory microservice
    ports: ["5002:5002"]
    environment:
      - KAFKA_BROKERS=kafka:29092
```

## Technologies

- [Connectum](https://github.com/Connectum-Framework/connectum) — Proto-first gRPC/ConnectRPC framework for TypeScript
- [Apache Kafka](https://kafka.apache.org/) — distributed event streaming platform (KRaft mode)
- [@connectum/events](https://github.com/Connectum-Framework/connectum) — EventBus with proto-first routing
- [@connectum/events-kafka](https://github.com/Connectum-Framework/connectum) — KafkaJS adapter (Kafka + Redpanda)
