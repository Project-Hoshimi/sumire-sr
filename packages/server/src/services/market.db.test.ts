// Market:Reset against the configured Postgres and the corpus market list.
// Skips (with a message) when the database is unreachable.
//
//   node --test src/services/market.db.test.ts
import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { client, db } from '../db/client.ts';
import { accounts, players } from '../db/schema.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { getCorpusResponses, loadCorpus } from './replay/corpus.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { listPurchaseCounts } from './purchases.ts';
import { GRPC_STATUS, RpcError } from './errors.ts';
// Registers `Market:ListItem` / `Market:Purchase` / `Market:Reset`.
import { requiredResetStone } from './market.ts';

const LIST_RESPONSE_MSG = 'Solis.Common.Proto.Api.MarketListItemResponse';
const RESET_RESPONSE_MSG = 'Solis.Common.Proto.Api.MarketResetResponse';

const created: { accountId: string; playerId: string }[] = [];
let available = false;

function ready(t: TestContext): boolean {
  if (available) return true;
  t.skip('dev postgres is not available; run `npm run db:migrate` and retry');
  return false;
}

before(async () => {
  loadCorpus();
  try {
    await db.execute(sql`select 1`);
  } catch {
    return;
  }
  available = getCorpusResponses('Market:ListItem').length > 0;
});

after(async () => {
  for (const entry of created) {
    try {
      await db.execute(sql`delete from player_purchases where player_id = ${entry.playerId}`);
      await db.execute(sql`delete from player_entities where player_id = ${entry.playerId}`);
      await db.execute(sql`delete from players where id = ${entry.playerId}`);
      await db.execute(sql`delete from accounts where id = ${entry.accountId}`);
    } catch {
      // Nothing was created when the database is unreachable.
    }
  }
  await client.end({ timeout: 5 });
});

async function newPlayer(freeJewel = 0): Promise<{ accountId: string; playerId: string }> {
  const suffix = randomUUID();
  const accountId = `test-market-reset-${suffix}`;
  const playerId = `test-market-reset-player-${suffix}`;
  await db
    .insert(accounts)
    .values({ id: accountId, displayName: `market reset ${suffix.slice(0, 8)}` });
  await db
    .insert(players)
    .values({ id: playerId, accountId, name: `market-reset-${suffix.slice(0, 8)}`, freeJewel });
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

function itemsOf(response: Decoded): Decoded[] {
  return (response.MarketItems as Decoded[] | undefined) ?? [];
}

function itemByNumber(response: Decoded, number: number): Decoded | undefined {
  return itemsOf(response).find((it) => Number(it.Number) === number);
}

test('a free reset succeeds once and a second try in the same half-day fails', async (t) => {
  if (!ready(t)) return;
  const { accountId } = await newPlayer();

  const first = await call('Market:Reset', accountId, { IsFree: true });
  assert.equal(first.__msg, RESET_RESPONSE_MSG);
  assert.equal(Number(first.FreeResetRemainCount), 0, 'the free reset is now used');

  await assert.rejects(
    () => call('Market:Reset', accountId, { IsFree: true }),
    (err: unknown) =>
      err instanceof RpcError &&
      err.grpcStatus === GRPC_STATUS.FAILED_PRECONDITION &&
      /free market reset is unavailable/.test(err.message),
  );
});

test('a paid reset deducts the stone cost and clears market purchases', async (t) => {
  if (!ready(t)) return;
  const cost = requiredResetStone();
  const { accountId, playerId } = await newPlayer(cost + 500);

  // A sold-out item the reset should make buyable again.
  await db.execute(
    sql`insert into player_purchases (id, player_id, kind, item_key, count) values (${randomUUID()}, ${playerId}, 'market', '1', 1)`,
  );
  assert.equal((await listPurchaseCounts(playerId, 'market')).size, 1);

  const response = await call('Market:Reset', accountId, { IsFree: false });
  assert.equal(response.__msg, RESET_RESPONSE_MSG);
  assert.equal(Number(response.RequiredResetStoneAmount), cost);
  assert.equal(Number(response.ResetRemainCount), 9, 'one of ten paid resets used');
  assert.equal(Number(response.FreeResetRemainCount), 1, 'the free reset is untouched');

  const [row] = await db
    .select({ freeJewel: players.freeJewel })
    .from(players)
    .where(eq(players.id, playerId));
  assert.equal(Number(row?.freeJewel), 500, 'the stone cost was deducted');
  assert.equal((await listPurchaseCounts(playerId, 'market')).size, 0, 'market purchases cleared');
});

test('after a reset a purchased item reports SoldOut false', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();

  const initial = await call('Market:ListItem', accountId);
  assert.equal(initial.__msg, LIST_RESPONSE_MSG);
  const items = itemsOf(initial);
  assert.ok(items.length > 0, 'the corpus list has items');
  const number = Number(items[0].Number);
  assert.ok(number > 0, 'the first item has a Number');

  await db.execute(
    sql`insert into player_purchases (id, player_id, kind, item_key, count) values (${randomUUID()}, ${playerId}, 'market', ${String(number)}, 1)`,
  );
  const soldOut = await call('Market:ListItem', accountId);
  assert.equal(itemByNumber(soldOut, number)?.SoldOut, true, 'the purchased item is sold out');

  await call('Market:Reset', accountId, { IsFree: true });

  const afterReset = await call('Market:ListItem', accountId);
  const item = itemByNumber(afterReset, number);
  assert.ok(item, 'the item is still listed');
  assert.ok(!item.SoldOut, 'the item is buyable again');
});
