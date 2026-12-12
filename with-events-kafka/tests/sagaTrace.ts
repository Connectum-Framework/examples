import { AsyncLocalStorage } from "node:async_hooks";
import type { TestContext } from "node:test";
import { createServer } from "@connectum/core";
import { createEventBus, MemoryAdapter, type EventBus } from "@connectum/events";
import { OrderService } from "#gen/orders/v1/orders_pb.ts";
import { orderEventBus } from "../src/orderEventBus.ts";
import { inventoryEventBus } from "../src/inventoryEventBus.ts";
import { inventoryEventRoutes } from "../src/services/inventoryEvents.ts";
import { orderEventRoutes } from "../src/services/orderEvents.ts";
import { orderServiceRoutes } from "../src/services/orderService.ts";
import type { Publication } from "./topology.ts";

export const routes = [orderEventRoutes, inventoryEventRoutes];

export async function traceSaga(t: TestContext): Promise<Publication[]> {
    const publications: Publication[] = [];
    const messageType = new AsyncLocalStorage<string>();
    const adapter = MemoryAdapter();
    const deliver = adapter.publish;
    adapter.publish = async (topic, payload, options) => {
        const message = messageType.getStore();
        if (!message) throw new Error("Missing publish context");
        publications.push({ message, topic, override: options?.topic });
        await deliver(topic, payload, options);
    };

    // Keep each publisher's topic lookup separate, as in the two processes.
    for (const [source, route] of [[orderEventBus, orderEventRoutes], [inventoryEventBus, inventoryEventRoutes]] as const) {
        const bus = createEventBus({ adapter, routes: [route] });
        await bus.start();
        t.after(() => bus.stop());
        const publish: EventBus["publish"] = (schema, data, options) =>
            messageType.run(schema.typeName, () => bus.publish(schema, data, options));
        t.mock.method(source, "publish", publish);
    }

    const client = createServer({ services: [orderServiceRoutes], readMaxBytes: 1024 }).localClient(OrderService);
    const { orderId } = await client.createOrder({ product: "Widget", quantity: 1, customer: "Alice" });
    await client.cancelOrder({ orderId, reason: "Changed my mind" });
    return publications;
}
