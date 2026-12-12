import type { DescService } from "@bufbuild/protobuf";
import { EventRouterImpl, resolveTopicName, type EventRoute } from "@connectum/events";

export interface Publication {
    message: string;
    topic: string;
    override?: string;
}

interface Selection {
    routes?: readonly EventRoute[];
    publishes?: readonly DescService[];
    inventory?: ReadonlySet<string>;
    publications?: readonly Publication[];
}

export function checkTopology({ routes = [], publishes = [], inventory, publications }: Selection) {
    const router = new EventRouterImpl();
    for (const route of routes) route(router);
    const declarations = [
        ...router.entries.map(({ method }) => ({ role: "handler", method })),
        ...publishes.flatMap(service => service.methods.map(method => ({ role: "publishes", method }))),
    ];
    const failures: string[] = [];
    const unchecked: string[] = [];
    if (!declarations.length) unchecked.push("No event declarations selected");
    if (!inventory) unchecked.push("Topic inventory unavailable");
    const topics = declarations.map(({ role, method }) => {
        const rpc = `${method.parent.typeName}/${method.name}`;
        const message = method.input.typeName;
        const topic = resolveTopicName(method);
        const observed = publications?.filter(event => event.message === message) ?? [];
        if (inventory && !inventory.has(topic)) failures.push(`${role} ${rpc}: missing topic ${topic}`);
        if (!observed.length) unchecked.push(`${role} ${rpc}: no publication trace for ${message}`);
        for (const event of observed) {
            if (event.topic !== topic) {
                const source = event.override === undefined ? "publication" : "publish override";
                failures.push(`${role} ${rpc}: expected ${topic}, observed ${source} ${event.topic}`);
            }
        }
        return { role, rpc, message, topic, observed };
    });
    return { topics, failures, unchecked, ok: failures.length === 0 && unchecked.length === 0 };
}
