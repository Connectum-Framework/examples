import assert from "node:assert/strict";
import { test } from "node:test";
import { routes, traceSaga } from "../sagaTrace.ts";
import { checkTopology } from "../topology.ts";
import { compose } from "./support.ts";

test("Kafka has the topics used by the order and inventory handlers", async (t) => {
    const list = await compose("exec", "-T", "kafka", "/opt/kafka/bin/kafka-topics.sh", "--bootstrap-server", "localhost:29092", "--list");
    const inventory = new Set(list.trim().split(/\r?\n/));
    const report = checkTopology({ routes, inventory, publications: await traceSaga(t) });
    assert.deepEqual(report.failures, []);
    assert.deepEqual(report.unchecked, []);
});
