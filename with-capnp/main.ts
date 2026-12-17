import { parseProtocols, protocols, startLab } from "./server.ts";

const enabled = process.env.PROTOCOLS === undefined ? protocols : parseProtocols(process.env.PROTOCOLS);
const host = process.env.HOST ?? "127.0.0.1";
const lab = await startLab({ protocols: enabled, host, port: Number(process.env.PORT ?? 8080) });
console.log(`Listening on ${host}:${lab.port} (${enabled.join(", ")})`);
process.once("SIGTERM", () => lab.stop());
process.once("SIGINT", () => lab.stop());
