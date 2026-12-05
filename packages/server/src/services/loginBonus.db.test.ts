// LoginBonus:List against the configured Postgres and the seeded master data.
// Skips (with a message) when the database is unreachable.
//
//   node --test src/services/loginBonus.db.test.ts
import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test, type TestContext } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { client, db } from '../db/client.ts';
import { accounts, playerEntities, players } from '../db/schema.ts';
import { listLoginBonuses } from '../master/index.ts';
import {
  decodeMessage,
  encodeMessage,
  msgRegistry,
  Reader,
  Writer,
  type Decoded,
} from '@sumire-sr/protocol/runtime/proto.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { putElements } from './playerState.ts';
// Registers `LoginBonus:List` / `LoginBonus:Receive` (the handlers this test drives).
import './loginBonus.ts';

const LIST_RESPONSE_MSG = 'Solis.Common.Proto.Api.LoginBonusListResponse';
const INFO_MSG = 'Solis.Common.Proto.Api.LoginBonusInfo';
const RECEIVE_RESPONSE_MSG = 'Solis.Common.Proto.Api.LoginBonusReceiveResponse';
const USER_LOGIN_BONUS_MSG = 'Solis.Common.Proto.Transaction.UserLoginBonus';
const COSTUME_MSG = 'Solis.Common.Proto.Transaction.UserCostume';

const CAPTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../captures/2026-11-30_dice_official_7/raw',
);
const CAPTURE_FILE = join(CAPTURE_DIR, '00004.resp-plain.LoginBonus:List.bin');

const created: { accountId: string; playerId: string }[] = [];
let available = false;

function ready(t: TestContext): boolean {
  if (available) return true;
  t.skip('dev postgres / master login bonus data is not available; run `npm run db:migrate` and retry');
  return false;
}

before(async () => {
  try {
    await db.execute(sql`select 1`);
  } catch {
    return;
  }
  try {
    available = (await listLoginBonuses()).length > 0;
  } catch {
    available = false;
  }
});

after(async () => {
  for (const entry of created) {
    try {
      await db.execute(sql`delete from player_entities where player_id = ${entry.playerId}`);
      await db.execute(sql`delete from players where id = ${entry.playerId}`);
      await db.execute(sql`delete from accounts where id = ${entry.accountId}`);
    } catch {
      // Nothing was created when the database is unreachable.
    }
  }
  await client.end({ timeout: 5 });
});

async function newPlayer(): Promise<{ accountId: string; playerId: string }> {
  const suffix = randomUUID();
  const accountId = `test-loginbonus-list-${suffix}`;
  const playerId = `test-loginbonus-list-player-${suffix}`;
  await db
    .insert(accounts)
    .values({ id: accountId, displayName: `loginbonus list ${suffix.slice(0, 8)}` });
  await db
    .insert(players)
    .values({ id: playerId, accountId, name: `loginbonus-list-${suffix.slice(0, 8)}` });
  const entry = { accountId, playerId };
  created.push(entry);
  return entry;
}

function rpcContext(name: string, accountId: string, request: Decoded): RpcContext {
  return {
    name,
    service: name.split(':')[0] ?? '',
    method: name.split(':')[1] ?? '',
    requestShape: '',
    responseShape: '',
    request,
    requestBytes: Buffer.alloc(0),
    fastifyReq: { log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } },
    auth: {
      ok: true,
      claims: { sub: accountId, iat: 0, exp: 0, iss: 'test', aud: 'test' },
    },
  } as unknown as RpcContext;
}

async function call(name: string, accountId: string, request: Decoded = {}): Promise<Decoded> {
  const handler = getHandler(name);
  return (await handler(rpcContext(name, accountId, request))) as Decoded;
}

function infosOf(response: Decoded): Decoded[] {
  return (response.Infos as Decoded[] | undefined) ?? [];
}

function userBonus(info: Decoded): Decoded {
  const ub = info.UserLoginBonus as Decoded | undefined;
  assert.ok(ub, 'LoginBonusInfo carries a UserLoginBonus');
  return ub;
}

function idOf(info: Decoded): string {
  return String(userBonus(info).LoginBonusId ?? '');
}

function countByLoginBonusId(infos: readonly Decoded[]): Map<string, Decoded> {
  return new Map(infos.map((info) => [idOf(info), userBonus(info)]));
}

async function stateRows(playerId: string) {
  return db
    .select({ id: playerEntities.id, key: playerEntities.entityKey, blob: playerEntities.blob })
    .from(playerEntities)
    .where(and(eq(playerEntities.playerId, playerId), eq(playerEntities.kind, 'LoginBonusState')));
}

/** Re-encode every stored LoginBonusState with `LastLoginTime` moved back by `byMs`. */
async function shiftStoredLoginTimes(playerId: string, byMs: number): Promise<void> {
  const shape = msgRegistry.get(USER_LOGIN_BONUS_MSG);
  assert.ok(shape, 'UserLoginBonus schema is registered');
  const rows = await stateRows(playerId);
  assert.ok(rows.length > 0, 'the first List call stored at least one state');
  for (const row of rows) {
    const state = decodeMessage(
      shape,
      new Reader(Uint8Array.from(Buffer.from(row.blob, 'base64'))),
    );
    state.LastLoginTime = Date.now() - byMs;
    const w = new Writer();
    encodeMessage(shape, state, w);
    await db
      .update(playerEntities)
      .set({ blob: Buffer.from(w.toBytes()).toString('base64') })
      .where(eq(playerEntities.id, row.id));
  }
}

function compareMaster(
  a: { Priority: unknown; Id: unknown },
  b: { Priority: unknown; Id: unknown },
): number {
  const byPriority = Number(b.Priority ?? 0) - Number(a.Priority ?? 0);
  if (byPriority !== 0) return byPriority;
  return String(a.Id) < String(b.Id) ? -1 : String(a.Id) > String(b.Id) ? 1 : 0;
}

/**
 * Comparable form of a decoded message: drop the decoder bookkeeping fields and
 * the protobuf default scalars the encoder omits on the wire, so an in-memory
 * response and its encode → decode round trip compare equal by value.
 */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key.startsWith('__')) continue;
      const normalized = plain(entry);
      if (isDefaultScalar(normalized)) continue;
      out[key] = normalized;
    }
    return out;
  }
  return value;
}

function isDefaultScalar(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === 0 ||
    value === 0n ||
    value === '' ||
    value === false ||
    (Array.isArray(value) && value.length === 0)
  );
}

function fieldNames(value: Decoded): string[] {
  return Object.keys(value)
    .filter((key) => !key.startsWith('__'))
    .sort();
}

test('first call lists the open bonuses and stores one LoginBonusState per bonus', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();

  const startedAt = Date.now();
  const response = await call('LoginBonus:List', accountId);
  const finishedAt = Date.now();

  assert.equal(response.__msg, LIST_RESPONSE_MSG);
  const infos = infosOf(response);
  assert.ok(infos.length > 0, 'a fresh player sees at least one login bonus');

  for (const info of infos) {
    assert.equal(info.__msg, INFO_MSG);
    assert.equal(info.NoticeInfo, undefined, 'no NoticeInfo on a normal list');
    const ub = userBonus(info);
    assert.ok(String(ub.LoginBonusId ?? '') !== '', 'LoginBonusId is set');
    assert.equal(Number(ub.LoginCount), 1, 'a first login starts at LoginCount 1');
    const lastLoginTime = Number(ub.LastLoginTime ?? 0);
    assert.ok(lastLoginTime >= startedAt - 1000, 'LastLoginTime is not in the past');
    assert.ok(lastLoginTime <= finishedAt + 1000, 'LastLoginTime is not in the future');
    assert.ok(Math.abs(lastLoginTime - finishedAt) < 5000, 'LastLoginTime is about now');
  }

  const ids = infos.map(idOf);
  assert.equal(new Set(ids).size, ids.length, 'each bonus appears once');
  const rows = await stateRows(playerId);
  assert.equal(rows.length, ids.length, 'one LoginBonusState row per listed bonus');
  assert.deepEqual(
    rows.map((row) => String(row.key)).sort(),
    [...ids].sort(),
    'the stored keys are the listed LoginBonusIds',
  );
});

test('Infos follow master Priority desc then Id asc', async (t) => {
  if (!ready(t)) return;
  const { accountId } = await newPlayer();
  const response = await call('LoginBonus:List', accountId);
  const infos = infosOf(response);
  assert.ok(infos.length > 0);

  const returnedIds = infos.map(idOf);
  const masters = await listLoginBonuses();
  const byId = new Map(masters.map((master) => [String(master.Id), master]));

  // The handler filters these before OpenCondition; OpenCondition itself depends
  // on the current clock, so the returned set can only be a subsequence of it.
  const candidates = masters
    .filter((master) => String(master.Id ?? '') !== '')
    .filter((master) => Array.isArray(master.RewardIds) && master.RewardIds.length > 0)
    .filter((master) => !String(master.Name ?? '').includes('スタートダッシュ'))
    .sort(compareMaster);

  const positions = returnedIds.map((id) => candidates.findIndex((m) => String(m.Id) === id));
  for (const [index, position] of positions.entries()) {
    assert.ok(position >= 0, `returned bonus ${returnedIds[index]} is an unfiltered master bonus`);
  }
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(
      positions[i - 1] < positions[i],
      `bonus ${returnedIds[i - 1]} is listed before ${returnedIds[i]}`,
    );
  }

  // The same ordering, stated directly from the master rows.
  for (let i = 1; i < returnedIds.length; i += 1) {
    const previous = byId.get(returnedIds[i - 1]);
    const current = byId.get(returnedIds[i]);
    assert.ok(previous && current);
    const previousPriority = Number(previous.Priority ?? 0);
    const currentPriority = Number(current.Priority ?? 0);
    assert.ok(
      previousPriority >= currentPriority,
      `Priority ${previousPriority} of ${returnedIds[i - 1]} must not be below ${currentPriority}`,
    );
    if (previousPriority === currentPriority) {
      assert.ok(
        returnedIds[i - 1] < returnedIds[i],
        `equal Priority ${previousPriority} must order by Id asc`,
      );
    }
  }
});

test('a second call on the same JST day leaves every LoginCount unchanged', async (t) => {
  if (!ready(t)) return;
  const { accountId } = await newPlayer();

  const first = countByLoginBonusId(infosOf(await call('LoginBonus:List', accountId)));
  assert.ok(first.size > 0);
  const second = countByLoginBonusId(infosOf(await call('LoginBonus:List', accountId)));

  assert.deepEqual([...second.keys()].sort(), [...first.keys()].sort());
  for (const [id, before] of first) {
    const after = second.get(id);
    assert.ok(after);
    assert.equal(Number(after.LoginCount), Number(before.LoginCount), `LoginCount of ${id}`);
    assert.equal(Number(after.LastLoginTime), Number(before.LastLoginTime), `LastLoginTime of ${id}`);
  }
});

test('the next JST day advances Normal bonuses to LoginCount 2', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();
  await call('LoginBonus:List', accountId);

  // Move every stored state a bit more than a day back, the way a day boundary
  // would: the next List must advance each one exactly once.
  await shiftStoredLoginTimes(playerId, 48 * 60 * 60 * 1000);

  const masters = await listLoginBonuses();
  const normalIds = new Set(
    masters.filter((master) => Number(master.Type ?? 0) === 1).map((master) => String(master.Id)),
  );
  assert.ok(normalIds.size > 0, 'the master data has at least one Normal (Type 1) bonus');

  const infos = infosOf(await call('LoginBonus:List', accountId));
  let checked = 0;
  for (const info of infos) {
    const id = idOf(info);
    if (!normalIds.has(id)) continue;
    checked += 1;
    assert.equal(Number(userBonus(info).LoginCount), 2, `LoginCount of ${id}`);
  }
  assert.ok(checked > 0, 'at least one Normal bonus is listed');
});

test('Receive advances ReceiveCount without resetting LoginCount', async (t) => {
  if (!ready(t)) return;
  const { accountId } = await newPlayer();

  const infos = infosOf(await call('LoginBonus:List', accountId));
  assert.ok(infos.length > 0);
  const firstId = idOf(infos[0]);
  const before = userBonus(infos[0]);
  assert.equal(Number(before.ReceiveCount), 0);

  const received = await call('LoginBonus:Receive', accountId, { LoginBonusId: firstId });
  assert.equal(received.__msg, RECEIVE_RESPONSE_MSG);
  const receivedBonus = received.UserLoginBonus as Decoded;
  assert.equal(String(receivedBonus.LoginBonusId ?? ''), firstId);
  assert.equal(Number(receivedBonus.ReceiveCount), 1, 'the first reward is claimed');
  const loginCountAfterReceive = Number(receivedBonus.LoginCount);

  const listed = countByLoginBonusId(infosOf(await call('LoginBonus:List', accountId))).get(firstId);
  assert.ok(listed, `${firstId} is still listed after receiving`);
  assert.equal(Number(listed.ReceiveCount), 1, 'ReceiveCount reflects the receive');
  assert.equal(Number(listed.LoginCount), loginCountAfterReceive, 'LoginCount was not reset');
});

test('the List response survives the wire round trip and matches the capture shape', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();
  // Own a costume that has a LoginBonusText, so the response carries the same
  // UserLoginBonus fields as the official capture.
  await putElements(playerId, 'Costumes', [
    { __msg: COSTUME_MSG, CostumeId: 'cos-ai-idol-00' } as Decoded,
  ]);

  // Claim the first reward so ReceiveCount is non-zero: protobuf omits default
  // scalars on the wire, and the capture carries every UserLoginBonus field.
  const firstList = infosOf(await call('LoginBonus:List', accountId));
  assert.ok(firstList.length > 0);
  await call('LoginBonus:Receive', accountId, { LoginBonusId: idOf(firstList[0]) });

  const response = await call('LoginBonus:List', accountId);
  const shape = msgRegistry.get(LIST_RESPONSE_MSG);
  assert.ok(shape, 'LoginBonusListResponse schema is registered');

  const w = new Writer();
  encodeMessage(shape, response, w);
  const decoded = decodeMessage(shape, new Reader(Uint8Array.from(Buffer.from(w.toBytes()))));
  assert.deepEqual(plain(decoded), plain(response), 'encode → decode preserves the response');

  if (!existsSync(CAPTURE_FILE)) {
    t.skip(`capture ${CAPTURE_FILE} is not present`);
    return;
  }
  const captureBytes = readFileSync(CAPTURE_FILE);
  if (captureBytes.subarray(0, 40).toString('utf8').startsWith('version https://git-lfs')) {
    t.skip('the LoginBonus:List capture is a Git LFS pointer');
    return;
  }
  const capture = decodeMessage(
    shape,
    new Reader(Uint8Array.from(captureBytes)),
  );
  assert.deepEqual(
    fieldNames(capture),
    ['CommonResponse', 'Infos'],
    'the capture carries exactly Infos and CommonResponse',
  );
  assert.deepEqual(fieldNames(decoded), fieldNames(capture), 'same top-level fields as the capture');

  const captureInfo = ((capture.Infos as Decoded[] | undefined) ?? [])[0];
  assert.ok(captureInfo, 'the capture has at least one LoginBonusInfo');
  const captureBonus = captureInfo.UserLoginBonus as Decoded;
  assert.ok(captureBonus, 'the capture info carries a UserLoginBonus');
  assert.deepEqual(
    fieldNames(userBonus(infosOf(decoded)[0])),
    fieldNames(captureBonus),
    'same UserLoginBonus field names as the capture',
  );
});
