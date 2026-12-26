// Unit tests for the item-consumption path (no DB, no game data required):
//   - spendItem rejects with RESOURCE_NOT_ENOUGH instead of a bare assert when
//     the player's batches cannot cover the spend;
//   - consumptionUpdatedData emits the fallback UpdatedData rows for item,
//     accessory and gold resource types;
//   - mergeConsumptionUpdatedData re-reads undated item amounts from the store,
//     merges by identity key, and preserves ExpiredTime on dated item batches.
//
//   node --test src/services/consumption.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Executor } from '../db/tx.ts';
import { Writer, encodeMessage, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
// The runtime resolves message references by name, so every gen module must be
// registered before any encode/decode call (fieldSpecs() reads msgRegistry).
import '@sumire-sr/protocol/gen/registry.ts';
import userItem from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserItem.ts';
import { db } from '../db/client.ts';
import { AppRpcError, ERROR_CODE } from './errors.ts';
import { spendItem } from './inventory.ts';
import {
  attachSpentItems,
  consume,
  consumptionUpdatedData,
  mergeConsumptionUpdatedData,
} from './consumption.ts';

const USER_ITEM_MSG = 'Solis.Common.Proto.Transaction.UserItem';
const USER_ACCESSORY_MSG = 'Solis.Common.Proto.Transaction.UserAccessory';
const USER_POINT_MSG = 'Solis.Common.Proto.Transaction.UserPoint';
const CONSUMPTION_RESULT_MSG = 'Solis.Common.Proto.Transaction.ConsumptionResult';

type Row = { blob: string };

/** Fake executor answering only the ordered-select chain listElements uses. */
function fakeExecutor(rows: Row[]): Executor {
  return {
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => Promise.resolve(rows) }),
      }),
    }),
  } as unknown as Executor;
}

function userItemRow(itemId: string, amount: number, expiredTime = 0): Row {
  const w = new Writer();
  encodeMessage(userItem, { ItemId: itemId, Amount: amount, ExpiredTime: expiredTime }, w, true, undefined);
  return { blob: Buffer.from(w.toBytes()).toString('base64') };
}

type EntityRow = {
  id: string;
  playerId: string;
  kind: string;
  entityKey: string;
  ordinal: number;
  blob: string;
};

/**
 * In-memory executor that supports the select/update/insert/delete chains
 * spendItem -> putElements/removeElements issue. Single-player, Items-only.
 */
function statefulExecutor(rows: Row[]): Executor {
  const entities: EntityRow[] = rows.map((row, i) => ({
    id: `row-${i}`,
    playerId: 'player-1',
    kind: 'Items',
    entityKey: '',
    ordinal: i,
    blob: row.blob,
  }));
  return {
    select: () => ({
      from: () => ({
        where: () => {
          const result = entities.slice();
          return Object.assign(Promise.resolve(result), {
            orderBy: () => Promise.resolve(result.slice()),
          });
        },
      }),
    }),
    update: () => ({
      set: (patch: { blob?: string }) => ({
        where: () => {
          for (const row of entities) if (patch.blob !== undefined) row.blob = patch.blob;
          return Promise.resolve();
        },
      }),
    }),
    insert: () => ({
      values: (values: EntityRow[]) => {
        const promise = Promise.resolve();
        entities.push(...values);
        return Object.assign(promise, { onConflictDoNothing: () => promise });
      },
    }),
    delete: () => ({
      where: () => {
        entities.length = 0;
        return Promise.resolve();
      },
    }),
  } as unknown as Executor;
}

function consumptionResult(type: number, resourceId: string, afterAmount: number) {
  return {
    __msg: CONSUMPTION_RESULT_MSG,
    ResourceType: type,
    ResourceId: resourceId,
    Amount: 1,
    BeforeAmount: afterAmount + 1,
    AfterAmount: afterAmount,
  };
}

/** A dated daily-ticket batch: the only item id shape whose expiry survives row keys. */
const DATED_TICKET = 'item-daily_quest_ticket_01';
const FUTURE = 4_102_444_800_000; // 2100-01-01, safely in the future for this test.

test('spendItem rejects an insufficient balance with RESOURCE_NOT_ENOUGH', async () => {
  // The player holds 5; the spend asks for 10. spendItem must reject with an
  // AppRpcError carrying ERROR_CODE.RESOURCE_NOT_ENOUGH before writing anything.
  const exec = fakeExecutor([userItemRow('item_upgrade_stone', 5)]);
  await assert.rejects(
    () => spendItem('player-1', 'item_upgrade_stone', 10, exec, Date.now()),
    (err: unknown) => {
      assert.ok(err instanceof AppRpcError, `expected AppRpcError, got ${String(err)}`);
      assert.equal(err.code, ERROR_CODE.RESOURCE_NOT_ENOUGH);
      assert.match(err.message, /insufficient/i);
      return true;
    },
  );
});

test('consumptionUpdatedData emits fallback rows for item, accessory and gold spends', () => {
  // Undated item spend falls back to the plain UserItem row (the SPENT_ITEMS
  // carrier that keeps dated batch rows is private to consumption.ts and only
  // set inside consume()).
  assert.deepEqual(
    consumptionUpdatedData([consumptionResult(1, 'item_exp_potion', 6)]),
    [['Items', [{ __msg: USER_ITEM_MSG, ItemId: 'item_exp_potion', Amount: 6 }]]],
  );
  // Accessory resources update Accessories keyed by AccessoryId.
  assert.deepEqual(
    consumptionUpdatedData([consumptionResult(3, 'acc_1', 3)]),
    [['Accessories', [{ __msg: USER_ACCESSORY_MSG, AccessoryId: 'acc_1', Amount: 3 }]]],
  );
  // Gold spend produces the Points row with PointType 1.
  assert.deepEqual(
    consumptionUpdatedData([consumptionResult(8, '', 1500)]),
    [['Points', [{ __msg: USER_POINT_MSG, PointType: 1, Amount: 1500 }]]],
  );
});

test('mergeConsumptionUpdatedData re-reads undated item amounts and merges by ItemId', async () => {
  // An existing grant row for item_exp_potion (Amount 6) plus a consumption
  // result for the same item: the merge re-reads the post-spend total from the
  // store (8) instead of trusting the fallback row's AfterAmount.
  const exec = fakeExecutor([userItemRow('item_exp_potion', 8)]);
  const out = await mergeConsumptionUpdatedData(
    'player-1',
    { __msg: 'UpdatedData', Items: [{ __msg: USER_ITEM_MSG, ItemId: 'item_exp_potion', Amount: 6 }] },
    [consumptionResult(1, 'item_exp_potion', 0)],
    exec,
  );
  assert.deepEqual(out.Items, [
    { __msg: USER_ITEM_MSG, ItemId: 'item_exp_potion', Amount: 8 },
  ]);
});

test('mergeConsumptionUpdatedData preserves ExpiredTime on dated item batches', async () => {
  // updated already holds a dated daily-ticket batch (keyed by id + expiry).
  // An undated consumption result for the same item id must not fold the dated
  // batch into an undated total: with no undated stock, the synthetic undated
  // summary row is omitted so the dated row is not double-counted.
  const exec = fakeExecutor([userItemRow(DATED_TICKET, 2, FUTURE)]);
  const out = await mergeConsumptionUpdatedData(
    'player-1',
    {
      __msg: 'UpdatedData',
      Items: [{ __msg: USER_ITEM_MSG, ItemId: DATED_TICKET, Amount: 1, ExpiredTime: FUTURE }],
    },
    [consumptionResult(1, DATED_TICKET, 0)],
    exec,
  );
  const items = out.Items as Array<Record<string, unknown>>;
  const dated = items.find((r) => r.ExpiredTime === FUTURE);
  assert.ok(dated, 'the dated daily-ticket row survives the merge');
  assert.equal(dated.Amount, 1, 'the dated batch keeps its own amount');
  const undated = items.filter((r) => !r.ExpiredTime);
  assert.equal(undated.length, 0, 'no synthetic undated total row when dated batches exist');
});

test('mergeConsumptionUpdatedData keeps unrelated existing rows untouched', async () => {
  // A consumption result for a different item must not disturb existing rows.
  const exec = fakeExecutor([userItemRow('item_exp_potion', 8)]);
  const out = await mergeConsumptionUpdatedData(
    'player-1',
    {
      __msg: 'UpdatedData',
      Items: [{ __msg: USER_ITEM_MSG, ItemId: 'item_other', Amount: 3 }],
      Points: [{ __msg: USER_POINT_MSG, PointType: 1, Amount: 99 }],
    },
    [consumptionResult(1, 'item_exp_potion', 0)],
    exec,
  );
  const items = out.Items as Array<Record<string, unknown>>;
  assert.deepEqual(items.find((r) => r.ItemId === 'item_other'), {
    __msg: USER_ITEM_MSG,
    ItemId: 'item_other',
    Amount: 3,
  });
  assert.deepEqual(out.Points, [{ __msg: USER_POINT_MSG, PointType: 1, Amount: 99 }]);
});

test('mergeConsumptionUpdatedData keeps a later grant of the same dated batch', async () => {
  // spendItem reduced the batch to 2 (or emptied it), then grantItem placed the
  // post-grant row in updated. The pre-grant spent row must not overwrite it.
  const spent = attachSpentItems(consumptionResult(1, DATED_TICKET, 2), [
    { __msg: USER_ITEM_MSG, ItemId: DATED_TICKET, Amount: 2, ExpiredTime: FUTURE },
  ]);
  const out = await mergeConsumptionUpdatedData(
    'player-1',
    {
      __msg: 'UpdatedData',
      Items: [{ __msg: USER_ITEM_MSG, ItemId: DATED_TICKET, Amount: 5, ExpiredTime: FUTURE }],
    },
    [spent],
    fakeExecutor([]),
  );
  const items = out.Items as Array<Record<string, unknown>>;
  assert.equal(items.length, 1);
  assert.equal(items[0].ItemId, DATED_TICKET);
  assert.equal(items[0].ExpiredTime, FUTURE);
  assert.equal(items[0].Amount, 5, 'the post-grant amount wins over the spent row');

  const emptied = attachSpentItems(consumptionResult(1, DATED_TICKET, 0), [
    { __msg: USER_ITEM_MSG, ItemId: DATED_TICKET, Amount: 0, ExpiredTime: FUTURE },
  ]);
  const out2 = await mergeConsumptionUpdatedData(
    'player-1',
    {
      __msg: 'UpdatedData',
      Items: [{ __msg: USER_ITEM_MSG, ItemId: DATED_TICKET, Amount: 4, ExpiredTime: FUTURE }],
    },
    [emptied],
    fakeExecutor([]),
  );
  const items2 = out2.Items as Array<Record<string, unknown>>;
  assert.equal(items2.length, 1, 'an emptied spent row does not overwrite the grant');
  assert.equal(items2[0].Amount, 4);
});

test('mergeConsumptionUpdatedData does not double-count mixed dated and undated batches', async () => {
  const exec = fakeExecutor([
    userItemRow(DATED_TICKET, 3, FUTURE),
    userItemRow(DATED_TICKET, 7),
  ]);
  const out = await mergeConsumptionUpdatedData(
    'player-1',
    {
      __msg: 'UpdatedData',
      Items: [{ __msg: USER_ITEM_MSG, ItemId: DATED_TICKET, Amount: 2, ExpiredTime: FUTURE }],
    },
    [consumptionResult(1, DATED_TICKET, 0)],
    exec,
  );
  const items = out.Items as Array<Record<string, unknown>>;
  assert.equal(items.length, 2);
  const dated = items.find((r) => r.ExpiredTime === FUTURE);
  assert.ok(dated, 'the dated batch row is present');
  assert.equal(dated.Amount, 2);
  const undated = items.find((r) => !r.ExpiredTime);
  assert.ok(undated, 'the undated batch row is present');
  assert.equal(undated.Amount, 7, 'only the undated batch is summed');
});

test('consume attaches spent item batches and consumptionUpdatedData keeps ExpiredTime', async () => {
  const exec = statefulExecutor([userItemRow(DATED_TICKET, 3, FUTURE)]);
  const hadOwn = Object.prototype.hasOwnProperty.call(db, 'select');
  const original = (db as unknown as Record<string, unknown>).select;
  (db as unknown as Record<string, unknown>).select = () => ({
    from: () => ({
      where: () => ({
        limit: () => Promise.resolve([{
          Resources: [{ ResourceType: 1, Amount: 1, ResourceIds: [DATED_TICKET] }],
        }]),
      }),
    }),
  });
  let results: Decoded[] = [];
  try {
    results = await consume('player-1', 'consumption-1', 1, exec);
  } finally {
    if (hadOwn) (db as unknown as Record<string, unknown>).select = original;
    else delete (db as unknown as Record<string, unknown>).select;
  }
  assert.equal(results.length, 1);
  const rows = consumptionUpdatedData(results) as Array<[string, Array<Record<string, unknown>>]>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0][0], 'Items');
  assert.equal(rows[0][1].length, 1);
  assert.equal(rows[0][1][0].ItemId, DATED_TICKET);
  assert.equal(rows[0][1][0].Amount, 2);
  assert.equal(rows[0][1][0].ExpiredTime, FUTURE);

  const merged = await mergeConsumptionUpdatedData(
    'player-1',
    { __msg: 'UpdatedData' },
    results,
    exec,
  );
  const mergedItems = merged.Items as Array<Record<string, unknown>>;
  assert.equal(mergedItems.length, 1);
  assert.equal(mergedItems[0].ExpiredTime, FUTURE);
  assert.equal(mergedItems[0].Amount, 2);
});