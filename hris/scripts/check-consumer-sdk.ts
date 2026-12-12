import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http2";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { buildEventBus } from "#eventBus.ts";
import { GetEmployeeRequestSchema } from "#gen/directory/v1/directory_pb.ts";
import { TimeOffService } from "#gen/timeoff/v1/timeoff_pb.ts";
import { buildServer } from "#server.ts";
import { resolveTopology } from "#topology.ts";
import { makeTestDb } from "../tests/helpers/db.ts";
import { recordingAdapter } from "../tests/helpers/recordingAdapter.ts";

const run = promisify(execFile);
const compiler = ["--strict", "--module", "nodenext", "--target", "es2022", "--outDir", "dist"];
const template = JSON.stringify({
    version: "v2",
    plugins: [{ local: "protoc-gen-es", out: "gen", include_imports: true, opt: ["target=ts", "import_extension=js", "erasable_syntax=true"] }],
});

async function generate(descriptor: string, dir: string) {
    await run("buf", ["generate", descriptor, "--template", template, "-o", dir]);
}

async function pack(descriptor: string, stage: string, dest: string) {
    await generate(descriptor, stage);
    await copyFile("sdk/index.ts", join(stage, "index.ts"));
    await copyFile("sdk/package.json", join(stage, "package.json"));
    await run("tsc", [...compiler, "--declaration", "index.ts"], { cwd: stage });
    const { stdout } = await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dest], { cwd: stage });
    const [archive] = JSON.parse(stdout);
    const modules = ["index", "gen/buf/validate/validate_pb", "gen/timeoff/v1/timeoff_pb"];
    const allowed = ["package.json", ...modules.flatMap((m) => [`dist/${m}.js`, `dist/${m}.d.ts`])];
    assert.deepEqual(archive.files.map((file: { path: string }) => file.path).sort(), allowed.sort());
    console.log(`SDK archive: ${archive.size} bytes, ${archive.unpackedSize} unpacked, ${allowed.length} files`);
    return archive.filename as string;
}

async function prepare(dir: string, descriptor: string, archive?: string) {
    await mkdir(dir);
    await copyFile("sdk/consumer/check.ts", join(dir, "check.ts"));
    // Both consumers use the versions selected by the HRIS lockfile.
    const dependencies: Record<string, string> = {};
    for (const name of ["@bufbuild/protobuf", "@connectrpc/connect", "@connectrpc/connect-node", "@types/node", "typescript"]) {
        dependencies[name] = JSON.parse(await readFile(`node_modules/${name}/package.json`, "utf8")).version;
    }
    if (archive) {
        dependencies["@example/hris-timeoff"] = `file:../${archive}`;
        await copyFile("sdk/consumer/packed.ts", join(dir, "api.ts"));
    } else {
        await generate(descriptor, dir);
        // The descriptor-only consumer must supply its own error decoder.
        await copyFile("sdk/index.ts", join(dir, "api.ts"));
    }
    await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module", private: true, dependencies }));
    await run("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], { cwd: dir });
    await run(join(dir, "node_modules/.bin/tsc"), [...compiler, "check.ts"], { cwd: dir });
}

async function exercise(consumers: string[]) {
    const published: string[] = [];
    const topology = resolveTopology("*");
    const eventBus = buildEventBus({ localTypeNames: topology.localTypeNames, adapter: recordingAdapter(published) });
    const server = buildServer({ port: 0, topology, eventBus, db: await makeTestDb(), workflowClient: null });
    const headers: (string | null)[] = [];
    const policy = createServer(
        connectNodeAdapter({
            routes(router) {
                router.service(TimeOffService, {
                    requestLeave(_request, context) {
                        const authorization = context.requestHeader.get("authorization");
                        headers.push(authorization);
                        if (authorization === "Bearer consumer-fixture") {
                            return { leaveRequest: { id: "lr-fixture", status: "APPROVED" } };
                        }
                        throw new ConnectError("Missing credentials", Code.Unauthenticated, { "x-policy-id": "leave" }, [{ desc: GetEmployeeRequestSchema, value: { id: "xy" } }]);
                    },
                });
            },
        }),
    );
    try {
        await server.start();
        policy.listen(0, "127.0.0.1");
        await once(policy, "listening");
        const address = policy.address();
        assert.ok(address && typeof address !== "string" && server.address);
        for (const cwd of consumers) {
            const args = ["dist/check.js", `http://localhost:${server.address.port}`, `http://127.0.0.1:${address.port}`];
            await run(process.execPath, args, { cwd, timeout: 30000 });
            assert.deepEqual(published.splice(0), ["timeoff.leave-approved"]);
            assert.deepEqual(headers.splice(0), [null, "Bearer consumer-fixture"]);
            console.log(`${cwd}: typed calls, violations, unknown details and metadata passed`);
        }
    } finally {
        if (policy.listening) await promisify(policy.close.bind(policy))();
        if (server.state === "running") await server.stop();
    }
}

const temp = await mkdtemp(join(tmpdir(), "hris-consumers-"));
const stage = await mkdtemp(resolve("gen/sdk-"));
try {
    const descriptor = join(temp, "timeoff.binpb");
    await run("buf", ["build", "--path", "proto/timeoff/v1/timeoff.proto", "--as-file-descriptor-set", "--exclude-source-info", "-o", descriptor]);
    const bytes = await readFile(descriptor);
    console.log(`Descriptor: ${bytes.length} bytes, SHA-256 ${createHash("sha256").update(bytes).digest("hex")}`);
    const archive = await pack(descriptor, stage, temp);
    const packed = join(temp, "packed");
    const direct = join(temp, "direct");
    await prepare(packed, descriptor, archive);
    await prepare(direct, descriptor);
    await exercise([packed, direct]);
} finally {
    await Promise.all([stage, temp].map((path) => rm(path, { recursive: true, force: true })));
}
