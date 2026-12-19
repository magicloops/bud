import { execFile } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { WebSocket, WebSocketServer } from "ws";
import { decodeGrpcLegacyJsonEnvelope, encodeGrpcLegacyJsonEnvelope } from "../grpc/envelope-codec.js";
import { decodeBudFrame, encodeBudFrame } from "../proto/wire.js";

type Frame = Record<string, unknown>;
type Gateway = (request: Frame) => Promise<Frame>;

// The gateway keeps the request. The other process receives the worker ID and
// isolated database schema only, and must be able to authorize the queued job.
export async function workOnce(schema: string, workerId: string) {
  await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { TerminalCliStore } from "./src/agent/terminal-cli-store.ts";
    import { pool } from "./src/db/client.ts";
    const store = new TerminalCliStore();
    try {
      for (let i = 0; i < 100; i++) {
        if (await store.work(process.env.FIXTURE_WORKER)) break;
        if (i === 99) throw Error("CLI action missing");
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    } finally { await pool.end(); }
  `], { timeout: 12000, cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { ...process.env, PGOPTIONS: "-c search_path=" + schema, FIXTURE_WORKER: workerId } });
}

// Exercise the actual binary carriers with the fixture's already-authenticated channel.
export async function websocketRead(request: Frame, gateway: Gateway) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing WebSocket port");
  const connected = once(server, "connection");
  const client = new WebSocket("ws://127.0.0.1:" + address.port);
  try {
    await once(client, "open");
    const [socket] = await connected;
    const received = once(socket, "message");
    client.send(encodeBudFrame(request));
    const result = await gateway(decodeBudFrame((await received)[0]) as Frame);
    const reply = once(client, "message");
    socket.send(encodeBudFrame(result));
    return decodeBudFrame((await reply)[0]) as Frame;
  } finally { client.terminate(); server.close(); }
}

export async function grpcRead(request: Frame, gateway: Gateway) {
  const protoDir = fileURLToPath(new URL("../../../proto/", import.meta.url));
  const definition = protoLoader.loadSync(protoDir + "bud/v1/bud.proto", {
    keepCase: false, longs: Number, enums: String, oneofs: true, includeDirs: [protoDir],
  });
  const Control = (grpc.loadPackageDefinition(definition) as unknown as {
    bud: { v1: { BudControl: grpc.ServiceClientConstructor } }
  }).bud.v1.BudControl;
  const server = new grpc.Server();
  const connected = new Promise<grpc.ServerDuplexStream<Frame, Frame>>(resolve => {
    server.addService(Control.service, { connect: resolve });
  });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync("127.0.0.1:0",
    grpc.ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)));
  const client = new Control("127.0.0.1:" + port, grpc.credentials.createInsecure());
  const stream = client.connect() as grpc.ClientDuplexStream<Frame, Frame>;
  try {
    stream.write(encodeGrpcLegacyJsonEnvelope(request));
    const call = await connected;
    const result = await gateway(decodeGrpcLegacyJsonEnvelope((await once(call, "data"))[0]));
    const reply = once(stream, "data");
    call.write(encodeGrpcLegacyJsonEnvelope(result));
    return decodeGrpcLegacyJsonEnvelope((await reply)[0]);
  } finally {
    const ended = once(stream, "end");
    // On a rejected gateway call no reply listener ever put this stream
    // in flowing mode. Drain it so 'end' also fires on the error path.
    stream.resume();
    stream.end();
    (await connected).end();
    try { await ended; } finally { client.close(); server.forceShutdown(); }
  }
}
