import assert from "node:assert/strict";
import { test } from "node:test";
import { clone, createFileRegistry } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import { file_orders_v1_orders, InventoryEventHandlers } from "#gen/orders/v1/orders_pb.ts";
import { routes, traceSaga } from "../sagaTrace.ts";
import { checkTopology } from "../topology.ts";

const inventory = new Set(["orders.v1.OrderCreated", "orders.cancelled", "inventory.reserved", "unrelated"]);

test("the saga uses the default topic and two explicit publish overrides", async (t) => {
    const publications = await traceSaga(t);
    assert.deepEqual(publications, [
        { message: "orders.v1.OrderCreated", topic: "orders.v1.OrderCreated", override: undefined },
        { message: "orders.v1.InventoryReserved", topic: "inventory.reserved", override: "inventory.reserved" },
        { message: "orders.v1.OrderCancelled", topic: "orders.cancelled", override: "orders.cancelled" },
    ]);
    const report = checkTopology({ routes, inventory, publications });
    assert.equal(report.ok, true);
    assert.equal(report.topics.length, 3);
    assert.ok(report.topics.every(({ role }) => role === "handler"));
});

test("moving to v2 changes only the implicit name in publish-only declarations", () => {
    const file = clone(FileDescriptorProtoSchema, file_orders_v1_orders.proto);
    file.package = "orders.v2";
    file.name = "orders/v2/orders.proto";
    file.messageType = file.messageType.filter(message => ["OrderCreated", "OrderCancelled"].includes(message.name));
    file.service = file.service.filter(service => service.name === "InventoryEventHandlers");
    for (const method of file.service[0].method) method.inputType = method.inputType.replace(".orders.v1.", ".orders.v2.");
    const registry = createFileRegistry(file, name => file_orders_v1_orders.dependencies.find(dep => dep.proto.name === name));
    const service = registry.getService("orders.v2.InventoryEventHandlers");
    assert.ok(service);
    const publications = [
        { message: "orders.v2.OrderCreated", topic: "orders.v2.OrderCreated" },
        { message: "orders.v2.OrderCancelled", topic: "orders.cancelled", override: "orders.cancelled" },
    ];
    const report = checkTopology({ publishes: [service], inventory, publications });
    assert.deepEqual(report.failures, ["publishes orders.v2.InventoryEventHandlers/OnOrderCreated: missing topic orders.v2.OrderCreated"]);
    assert.equal(report.ok, false);
    assert.deepEqual(report.unchecked, []);
    assert.deepEqual(report.topics.map(item => item.topic), ["orders.v2.OrderCreated", "orders.cancelled"]);
    assert.ok(checkTopology({ publishes: [service], inventory: new Set([...inventory, "orders.v2.OrderCreated"]), publications }).ok);
});

test("a matching publish does not hide a later override to a different topic", () => {
    const publications = [
        { message: "orders.v1.OrderCreated", topic: "orders.v1.OrderCreated" },
        { message: "orders.v1.OrderCreated", topic: "legacy", override: "legacy" },
    ];
    const report = checkTopology({ publishes: [InventoryEventHandlers], inventory, publications });
    assert.deepEqual(report.failures, ["publishes orders.v1.InventoryEventHandlers/OnOrderCreated: expected orders.v1.OrderCreated, observed publish override legacy"]);
    assert.deepEqual(report.unchecked, ["publishes orders.v1.InventoryEventHandlers/OnOrderCancelled: no publication trace for orders.v1.OrderCancelled"]);
    assert.equal(report.ok, false);
});

test("missing evidence leaves a check incomplete, while an empty inventory proves topics are missing", () => {
    const missing = checkTopology({ routes });
    assert.deepEqual(missing.failures, []);
    assert.ok(missing.unchecked.includes("Topic inventory unavailable"));
    assert.equal(missing.unchecked.filter(reason => reason.includes("no publication trace")).length, 3);
    assert.equal(missing.ok, false);
    const empty = checkTopology({ routes, inventory: new Set(), publications: [] });
    assert.equal(empty.failures.length, 3);
    assert.equal(empty.ok, false);
    assert.equal(checkTopology({ inventory, publications: [] }).ok, false);
});
