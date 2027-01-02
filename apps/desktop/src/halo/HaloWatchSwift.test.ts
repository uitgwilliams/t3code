// oxlint-disable-next-line effecttsgo/node-builtin-import -- Linux checks Swift source invariants without loading macOS frameworks.
import * as NodeFSP from "node:fs/promises";
import { expect, it } from "vite-plus/test";

const source = (file: string) =>
  NodeFSP.readFile(new URL("../../native/halo-watch/" + file + ".swift", import.meta.url), "utf8");

it("closes the exclusive callback before exchange and rejects unrelated or duplicate inputs", async () => {
  const loopback = await source("HaloWatchLoopback");
  expect(loopback).toContain("http://127.0.0.1:47831/halo/callback");
  expect(loopback).toContain('inet_addr("127.0.0.1")');
  expect(loopback).toContain("errno == EADDRINUSE");
  expect(loopback).not.toMatch(/SO_REUSEADDR|SO_REUSEPORT|INADDR_ANY/);
  expect(loopback).toContain('start[0] == "GET"');
  expect(loopback).toContain('target[0] == "/halo/callback"');
  expect(loopback).toContain("hosts == 1");
  expect(loopback).toContain("query[name] == nil");
  expect(loopback).toContain('query["state"] == state');
  expect(loopback).toContain("Cache-Control: no-store");
  expect(loopback).toContain("private let fd: Int32");
  expect(loopback).toContain("self.fd = fd");
  expect(loopback).toMatch(/shutdown\(fd, SHUT_RDWR\)\s+listener\.cancel\(\)/);
  expect(loopback).toMatch(
    /close\(fd\)\s+MainActor\.assumeIsolated \{\s+let callback = self\?\.completion[\s\S]+?callback\?\(\)/,
  );
});

it("bounds IPC reply backpressure with a monotonic writable wait", async () => {
  const helper = await source("HaloWatchHelper");
  expect(helper).toContain("let deadline = (DispatchTime.now() + .seconds(5)).uptimeNanoseconds");
  expect(helper).toContain("pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)");
  expect(helper).toMatch(
    /MSG_DONTWAIT\)[\s\S]+?errno == EAGAIN \|\| errno == EWOULDBLOCK[\s\S]+?guard now < deadline[\s\S]+?let remaining = deadline - now[\s\S]+?poll\(&writable, 1, milliseconds\)/,
  );
  expect(helper).toContain("writable.revents & Int16(POLLERR | POLLHUP | POLLNVAL) == 0");
});

it("lays out the prompt before removing default approval and centering the window", async () => {
  const prompt = await source("HaloWatchPrompt");
  expect(prompt).toMatch(
    /cancel\.action = #selector\(decline\)\s+alert\.layout\(\)\s+approve\.keyEquivalent = ""[\s\S]+?window\.defaultButtonCell = nil\s+window\.center\(\)[\s\S]+?window\.makeKeyAndOrderFront\(nil\)/,
  );
});

it("pins helper and parent identity and keeps the OAuth and display bounds native", async () => {
  const helper = await source("HaloWatchHelper");
  const trust = await source("HaloWatchTrust");
  expect(trust).toContain("LOCAL_PEERTOKEN");
  expect(trust).toContain("kSecGuestAttributeAudit");
  expect(trust).toContain("certificate leaf");
  expect(trust).toContain("SecCodeCheckValidity(parent, [], parentRequirement)");
  expect(trust).toContain("SecCodeCheckValidity(own, [], ownRequirement)");
  expect(trust).toContain("flags.uint32Value & 0x10000");
  expect(helper).toContain("HaloWatchPrompt");
  expect(helper).toMatch(/try HaloWatchLoopback[\s\S]+?NSWorkspace\.shared\.open/);
  expect(helper).toContain('.init(name: "code_challenge_method", value: "S256")');
  expect(helper).toContain("SecRandomCopyBytes");
  expect(helper).toContain(".seconds(120)");
  expect(helper).toContain("min(value.expires_in, 3600)");
  expect(helper).toMatch(
    /guard let scope = value\.scope[\s\S]+?"read:tickets"[\s\S]+?token = \(value\.access_token/,
  );
  expect(helper).not.toContain("refresh_token");
  expect(helper).toContain("completionHandler(nil)");
  expect(helper).toContain("defer { bytes.task.cancel() }");
  expect(helper).toContain('"/api/Tickets/\\(id)"');
  expect(helper).toContain("(1...2_147_483_647).contains(id)");
  expect(helper).toContain("case 401:");
  expect(helper).toContain("summary: display(ticket.summary, limit: 240)");
  expect(helper).toContain("details: display(ticket.details, limit: 4_000)");
  expect(helper).toContain('HaloWatchConfiguration.origin + "/ticket?id=\\(id)"');
  expect(helper).toContain("clock.now.duration(to: token.expiry)");
  expect(helper).toContain("min(displayLifetimeMs, 3_600_000)");
});
