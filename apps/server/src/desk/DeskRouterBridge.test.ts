// oxlint-disable effecttsgo/node-builtin-import -- The fixture is a real executable with an inherited descriptor.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";

import { makeDeskRouterBridge } from "./DeskRouterBridge.ts";

it("authenticates handoff and closure commands over the detached read-only FIFO", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-fixture-"));
  try {
    const executable = NodePath.join(directory, "uit-desk");
    NodeFS.writeFileSync(
      executable,
      `#!/usr/bin/env python3
import fcntl, hashlib, hmac, json, os, stat, sys
argv = sys.argv[1:]
authority_index = argv.index('--server-authority-fd')
assert argv[authority_index+1] == '3'
handoff_key = argv[argv.index('--handoff-key')+1]
assert handoff_key in ('key', 'exit-two')
assert 'T3CODE_THREAD_ID' not in os.environ
s = os.fstat(3)
assert stat.S_ISFIFO(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 0
assert stat.S_IMODE(s.st_mode) == 0o600
assert fcntl.fcntl(3, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
key = os.read(3, 33)
assert len(key) == 32 and os.read(3, 1) == b''
body = json.load(sys.stdin)
mac = body.pop('mac')
assert body['environmentId'] == 'environment' and body['serverInstanceId'] == 'boot'
assert body['projectId'] == 'project' and body['itemId'] == 'item' and body['handoffKey'] == handoff_key
assert body['deskGeneration'] == 2
assert hmac.compare_digest(mac, hmac.new(key, json.dumps(body, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode(), hashlib.sha256).hexdigest())
common = {'version','operation','environmentId','serverInstanceId','projectId','itemId','handoffKey','deskGeneration','nonce','issuedAt','expiresAt'}
if argv[0] == 'card-handoff':
    assert set(body) == common | {'pmThreadId', 'cardKind'}
    assert body['operation'] == 'card_handoff' and body['pmThreadId'] == 'pm' and body['cardKind'] == 'user_input'
    assert argv[:13] == ['card-handoff','--project','project','--pm-thread','pm','--kind','user_input',
                         '--handoff-key','key','--item-id','item','--desk-generation','2']
    assert argv[13] == '--spec' and json.loads(argv[14]) == {'nativeRequestId':'async:provider-request'}
    assert authority_index == 15 and len(argv) == 17
    print(json.dumps({
        'outcome':'reserved',
        'reservation':{
            'schema':1, 'handoffKey':'key', 'itemId':'item', 'cardKind':'user_input',
            'environmentId':'environment', 'projectId':'project', 'pmThreadId':'pm', 'ownerGeneration':'a'*32,
            'deskThreadId':'desk', 'deskGeneration':2, 'expiresAt':'2026-12-14T10:30:00+00:00',
            'driver':'codex', 'responseCapability':'message', 'originId':'origin', 'originRevision':1,
            'runId':'run', 'providerTurnId':'turn', 'nativeRequestId':'async:provider-request',
            'questions':[{'id':'q','question':'Which option?','options':[{'id':'a','label':'A'}]}]
        },
        'grant':{
            'grantId':'grant', 'reservationId':'key', 'invocationId':'invocation', 'operation':'create',
            'deskGeneration':2, 'grantExpiresAt':'2026-12-14T10:01:00+00:00', 'credential':'fixture'
        }
    }))
    sys.exit(0)
assert set(body) == common | {'outcome'}
assert argv[:9] == ['resolve','--handoff-key',handoff_key,'--project','project','--id','item','--outcome','orphaned']
assert authority_index == 9 and body['outcome'] == 'orphaned'
if handoff_key == 'exit-two':
    print(json.dumps({'outcome':'resolved','resolved':True,'reason':'resolved','observedGrantIds':['grant']}))
    sys.exit(2)
if body['operation'] == 'resolve_removed_project_handoff':
    assert sys.argv[12:] == ['--removed-project-maintenance']
    print(json.dumps({'outcome':'resolved','resolved':True,'reason':'already-resolved','observedGrantIds':['grant']}))
    sys.exit(0)
assert body['operation'] == 'resolve_handoff' and not sys.argv[12:]
print(json.dumps({'outcome':'rejected','resolved':False,'reason':'pilot_project_removed'}))
sys.exit(1)
`,
    );
    NodeFS.chmodSync(executable, 0o700);
    const bridge = makeDeskRouterBridge(executable, "environment", "boot");
    const input = {
      projectId: "project",
      itemId: "item",
      handoffKey: "key",
      deskGeneration: 2,
      outcome: "orphaned",
      now: 0,
    } as const;
    await expect(bridge.resolve(input, false)).resolves.toEqual({
      kind: "removed",
    });
    await expect(bridge.resolve({ ...input, handoffKey: "exit-two" }, false)).resolves.toEqual({
      kind: "retry",
    });
    await expect(
      bridge.cardHandoff(
        { ...input, pmThreadId: "pm", cardKind: "user_input" },
        { nativeRequestId: "async:provider-request" },
      ),
    ).resolves.toMatchObject({
      reservation: { nativeRequestId: "async:provider-request" },
      grant: { grantId: "grant" },
    });
    await expect(bridge.resolve(input, true)).resolves.toEqual({
      kind: "closed",
      observedGrantIds: ["grant"],
    });
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
