import { eq } from 'drizzle-orm';
import { register } from './handlers.ts';
import { db } from '../db/client.ts';
import { withPlayerTx } from '../db/tx.ts';
import { players } from '../db/schema.ts';
import { getCorpusResponses } from './replay/corpus.ts';
import { applyRewardRefs } from '../master/reward.ts';
import { spendCurrency } from './currency.ts';
import { attachPlayerBalance } from './playerState.ts';
import {
  clearPurchases,
  getPurchaseCount,
  incrementPurchase,
  listPurchaseCounts,
} from './purchases.ts';
import { RpcError, GRPC_STATUS } from './errors.ts';
import { msgRegistry, decodeMessage, Reader } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Executor } from '../db/tx.ts';

const LIST_RESPONSE_MSG = 'Solis.Common.Proto.Api.MarketListItemResponse';
const PURCHASE_RESPONSE_MSG = 'Solis.Common.Proto.Api.MarketPurchaseResponse';
const RESET_RESPONSE_MSG = 'Solis.Common.Proto.Api.MarketResetResponse';
const COMMON_RESPONSE_MSG = 'Solis.Common.Proto.Api.CommonResponse';
const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const DELETED_DATA_MSG = 'Solis.Common.Proto.Api.DeletedData';

const PURCHASE_KIND = 'market';
const RESOURCE_GOLD = 8;
const RESOURCE_STONE = 15;

/** Purchase kind holding the free/paid market reset counters. */
export const RESET_KIND = 'market-reset';
/** Paid resets allowed per JST day. */
export const PAID_RESET_LIMIT = 10;
/** Fallback stone cost when the corpus list carries no RequiredResetStoneAmount. */
export const DEFAULT_RESET_STONE = 50;

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HALF_DAY_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the current JST half-day (00:00 or 12:00 JST) as epoch ms. */
export function jstHalfDayStartMs(now: number): number {
  const shifted = now + JST_OFFSET_MS;
  return Math.floor(shifted / HALF_DAY_MS) * HALF_DAY_MS - JST_OFFSET_MS;
}

/** Start of the current JST day (00:00 JST) as epoch ms. */
export function jstDayStartMs(now: number): number {
  const shifted = now + JST_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS - JST_OFFSET_MS;
}

/** Stone cost of one paid market reset, from the listed corpus entry. */
export function requiredResetStone(): number {
  return Number(marketListDecoded()?.RequiredResetStoneAmount) || DEFAULT_RESET_STONE;
}

/** Free/paid reset counters for the current half-day and day. */
async function resetCounts(
  playerId: string,
  now: number,
  exec: Executor = db,
): Promise<{ freeRemain: 0 | 1; paidRemain: number }> {
  const freeUsed = await getPurchaseCount(
    playerId,
    RESET_KIND,
    `free:${jstHalfDayStartMs(now)}`,
    exec,
  );
  const paidUsed = await getPurchaseCount(playerId, RESET_KIND, `paid:${jstDayStartMs(now)}`, exec);
  return {
    freeRemain: freeUsed > 0 ? 0 : 1,
    paidRemain: Math.max(0, PAID_RESET_LIMIT - paidUsed),
  };
}

function emptyCommon(): Decoded {
  return {
    __msg: COMMON_RESPONSE_MSG,
    UpdatedData: { __msg: UPDATED_DATA_MSG },
    DeletedData: { __msg: DELETED_DATA_MSG },
  } as Decoded;
}

/** First captured Market:ListItem response that actually lists items. */
function marketListDecoded(): Decoded | null {
  for (const b of getCorpusResponses('Market:ListItem')) {
    const shape = msgRegistry.get(LIST_RESPONSE_MSG);
    if (!shape) throw new Error(`unknown shape ${LIST_RESPONSE_MSG}`);
    const decoded = decodeMessage(shape, new Reader(Uint8Array.from(b)));
    const items = (decoded.MarketItems as Decoded[] | undefined) ?? [];
    if (items.length) return decoded;
  }
  return null;
}

function catalogItems(): Decoded[] {
  return ((marketListDecoded()?.MarketItems as Decoded[] | undefined) ?? []) as Decoded[];
}

async function resolvePlayer(accountId: string | undefined) {
  if (!accountId) throw new Error('unauthenticated');
  const [pl] = await db.select().from(players).where(eq(players.accountId, accountId)).limit(1);
  if (!pl) throw new Error('no player');
  return pl;
}

function accountIdOf(ctx: { auth: { ok: boolean; claims?: { sub?: string } | null } }): string | undefined {
  return ctx.auth.ok ? (ctx.auth.claims?.sub ?? undefined) : undefined;
}

function spent(type: number, amount: number, playerId: string, tx: Parameters<typeof spendCurrency>[3]) {
  if (type === RESOURCE_GOLD) return spendCurrency(playerId, 'gold', amount, tx);
  if (type === RESOURCE_STONE) return spendCurrency(playerId, 'freeJewel', amount, tx);
  throw new Error(`market: unsupported consumption resource type ${type}`);
}

register(
  'Market:ListItem',
  async (ctx) => {
    const pl = await resolvePlayer(accountIdOf(ctx));
    const decoded = marketListDecoded();
    const items = (decoded?.MarketItems as Decoded[] | undefined) ?? [];
    const counts = await listPurchaseCounts(pl.id, PURCHASE_KIND);
    const adjusted = items.map((it) => {
      const soldOut = (counts.get(String(it.Number)) ?? 0) > 0;
      return { ...it, SoldOut: soldOut || undefined } as Decoded;
    });
    const resets = await resetCounts(pl.id, Date.now());
    return {
      __msg: LIST_RESPONSE_MSG,
      MarketItems: adjusted,
      NextResetTime: decoded?.NextResetTime,
      FreeResetRemainCount: resets.freeRemain,
      ResetRemainCount: resets.paidRemain,
      RequiredResetStoneAmount: requiredResetStone(),
      CommonResponse: emptyCommon(),
    } as Decoded;
  },
  { ownsState: true },
);

register(
  'Market:Purchase',
  async (ctx) => {
    const pl = await resolvePlayer(accountIdOf(ctx));
    const number = Number(ctx.request?.Number ?? 0);
    if (!number) throw new Error('missing market Number');

    const items = catalogItems();
    const item = items.find((it) => Number(it.Number) === number);
    if (!item) throw new Error(`unknown market item ${number}`);

    const applied = await withPlayerTx(pl.id, async (tx) => {
      const purchased = await getPurchaseCount(pl.id, PURCHASE_KIND, String(number), tx);
      if (purchased > 0) throw new Error(`market item ${number} already sold out`);

      const type = Number(item.ConsumptionResourceType ?? 0);
      const cost = Number(item.DiscountAmount ?? item.BaseAmount ?? 0);
      if (type && cost > 0) await spent(type, cost, pl.id, tx);

      const result = await applyRewardRefs(pl.id, [String(item.RewardId)], tx);
      if (type === RESOURCE_STONE && cost > 0) {
        result.updated = result.updated ?? ({ __msg: UPDATED_DATA_MSG } as Decoded);
        await attachPlayerBalance(pl.id, result.updated, tx);
      }
      await incrementPurchase(pl.id, PURCHASE_KIND, String(number), tx);
      return result;
    });

    ctx.fastifyReq.log.info({ playerId: pl.id, number }, 'market purchase (server-authoritative)');
    const updatedItems = items.map((it) =>
      Number(it.Number) === number ? ({ ...it, SoldOut: true } as Decoded) : it,
    );
    return {
      __msg: PURCHASE_RESPONSE_MSG,
      MarketItems: updatedItems,
      CommonResponse: {
        __msg: COMMON_RESPONSE_MSG,
        UpdatedData: applied.updated ?? ({ __msg: UPDATED_DATA_MSG } as Decoded),
        DeletedData: { __msg: DELETED_DATA_MSG } as Decoded,
      },
    } as Decoded;
  },
  { ownsState: true },
);

// Items are not regenerated: the catalog is the corpus `Market:ListItem` list,
// unlike solis `generateMarketItems`. A reset only clears the purchase rows so
// every listed item is buyable again.
register(
  'Market:Reset',
  async (ctx) => {
    const pl = await resolvePlayer(accountIdOf(ctx));
    const isFree = Boolean(ctx.request?.IsFree);
    const now = Date.now();

    const result = await withPlayerTx(pl.id, async (tx) => {
      const counts = await resetCounts(pl.id, now, tx);
      const updated = { __msg: UPDATED_DATA_MSG } as Decoded;

      if (isFree) {
        if (counts.freeRemain === 0) {
          throw new RpcError(
            'Market:Reset: free market reset is unavailable',
            GRPC_STATUS.FAILED_PRECONDITION,
          );
        }
        await incrementPurchase(pl.id, RESET_KIND, `free:${jstHalfDayStartMs(now)}`, tx);
      } else {
        if (counts.paidRemain === 0) {
          throw new RpcError(
            'Market:Reset: market reset limit reached',
            GRPC_STATUS.FAILED_PRECONDITION,
          );
        }
        await spendCurrency(pl.id, 'freeJewel', requiredResetStone(), tx);
        await incrementPurchase(pl.id, RESET_KIND, `paid:${jstDayStartMs(now)}`, tx);
        await attachPlayerBalance(pl.id, updated, tx);
      }

      await clearPurchases(pl.id, PURCHASE_KIND, tx);
      const after = await resetCounts(pl.id, now, tx);
      return { after, updated };
    });

    ctx.fastifyReq.log.info({ playerId: pl.id, isFree }, 'market reset (server-authoritative)');
    return {
      __msg: RESET_RESPONSE_MSG,
      MarketItems: catalogItems().map((it) => ({ ...it, SoldOut: undefined }) as Decoded),
      FreeResetRemainCount: result.after.freeRemain,
      ResetRemainCount: result.after.paidRemain,
      RequiredResetStoneAmount: requiredResetStone(),
      CommonResponse: {
        __msg: COMMON_RESPONSE_MSG,
        UpdatedData: result.updated,
        DeletedData: { __msg: DELETED_DATA_MSG } as Decoded,
      },
    } as Decoded;
  },
  { ownsState: true },
);