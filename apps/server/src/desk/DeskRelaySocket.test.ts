// oxlint-disable effecttsgo/node-builtin-import -- Test the actual Unix socket and descriptor.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";

import { parseDeskJson } from "./DeskJson.ts";
import { startDeskRelaySocket } from "./DeskRelaySocket.ts";

it("publishes a private socket and rejects mismatched environment before dispatch", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-socket-"));
  try {
    const requests: Record<string, unknown>[] = [];
    const endpoint = await startDeskRelaySocket({
      stateDir: directory,
      runtimeDir: undefined,
      environmentId: "environment",
      serverInstanceId: "boot",
      dispatch: (request) => {
        requests.push(request);
        return Promise.resolve({
          result: { fence: { deskGeneration: 0 }, serverInstanceId: "boot" },
        });
      },
    });
    const call = (environmentId: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const socket = NodeNet.createConnection(endpoint.socketPath);
        const chunks: Buffer[] = [];
        socket.on("error", reject);
        socket.on("connect", () =>
          socket.write(
            JSON.stringify({
              version: 1,
              id: "979196f0-730d-440f-8d5e-7e9667df167d",
              environmentId,
              authToken: endpoint.authToken,
              method: "deskRelay.getFence",
              params: {},
            }) + "\n",
          ),
        );
        socket.on("data", (chunk: Buffer) => chunks.push(chunk));
        socket.on("end", () => {
          try {
            resolve(parseDeskJson(Buffer.concat(chunks)));
          } catch (error) {
            reject(error);
          }
        });
      });
    try {
      for (const path of [endpoint.socketPath, NodePath.join(directory, "desk-relay-rpc.json")]) {
        const stat = NodeFS.lstatSync(path);
        expect(stat.uid).toBe(process.getuid?.());
        expect(stat.mode & 0o777).toBe(0o600);
      }
      expect(await call("remote")).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      expect(requests).toHaveLength(0);
      expect(await call("environment")).toMatchObject({
        ok: true,
        result: { serverInstanceId: "boot" },
      });
      expect(requests).toHaveLength(1);
    } finally {
      await endpoint.close();
    }
    expect(() => NodeFS.lstatSync(NodePath.join(directory, "desk-relay-rpc.json"))).toThrow();
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
