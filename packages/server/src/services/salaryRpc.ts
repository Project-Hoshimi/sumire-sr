// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import { and, asc, eq } from 'drizzle-orm';
import { register } from './handlers.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { playerSalary } from '../db/schema.ts';
import PAYSLIP from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Payslip.ts';
import { Reader, Writer, decodeMessage, encodeMessage, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { activityConditionUnlock } from './activityCatalog.ts';
import { ConditionEvaluator } from './conditions.ts';
import { getCurrency, grantCurrency } from './currency.ts';
import { isSandbox } from '../profile.ts';
import { GRPC_STATUS, RpcError } from './errors.ts';
import {
  attachPlayerBalance,
  getSingleton,
  putSingleton,
} from './playerState.ts';
import {
  closeMeasurements,
  companyPoints,
  payTime,
  refreshSnapshot,
  total,
} from './salary.ts';

const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const MAX_INT32 = 2_147_483_647;
const MAX_INT64 = 9_223_372_036_854_775_807n;

function validateYearMonth(year: number, month: number): void {
  if (
    !Number.isInteger(year)
    || !Number.isInteger(month)
    || year < 2000
    || year > 9999
    || month < 1
    || month > 12
  ) {
    throw new RpcError('invalid salary year/month', GRPC_STATUS.INVALID_ARGUMENT);
  }
}

async function loadPayslip(playerId: string, yearMonth: number, tx: Executor): Promise<{
  payslip: Decoded;
  paidAt: bigint;
}> {
  const [row] = await tx
    .select()
    .from(playerSalary)
    .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, yearMonth)))
    .limit(1);
  if (!row) throw new RpcError('no attendance was recorded for that month', GRPC_STATUS.FAILED_PRECONDITION);
  return {
    payslip: decodeMessage(PAYSLIP, new Reader(Uint8Array.from(row.payslip))),
    paidAt: row.paidAt,
  };
}

async function savePayslip(
  playerId: string,
  yearMonth: number,
  payslip: Decoded,
  paidAt: bigint,
  tx: Executor,
): Promise<void> {
  const writer = new Writer();
  encodeMessage(PAYSLIP, payslip, writer);
  await tx
    .update(playerSalary)
    .set({ payslip: Buffer.from(writer.toBytes()), paidAt })
    .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, yearMonth)));
}

register('Salary:Pay', async (ctx) => {
  const player = await playerForAccount(accountOf(ctx), 'Salary:Pay');

  return withPlayerTx(player.id, async (tx) => {
    const year = Number(ctx.request?.Year ?? 0);
    const month = Number(ctx.request?.Month ?? 0);
    validateYearMonth(year, month);
    const now = Date.now();
    if (now < payTime(year, month).getTime()) throw new RpcError("salary is payable at 12:00 JST on the month's final day", GRPC_STATUS.FAILED_PRECONDITION);
    const yearMonth = year * 100 + month;

    await closeMeasurements(player.id, now, tx);
    const { payslip, paidAt } = await loadPayslip(player.id, yearMonth, tx);
    if (paidAt !== 0n) throw new RpcError('salary was already received', GRPC_STATUS.FAILED_PRECONDITION);
    if (Number(payslip.LoginDays ?? 0) === 0) throw new RpcError('no attendance was recorded for that month', GRPC_STATUS.FAILED_PRECONDITION);

    const amount = total(payslip);
    const freeJewel = await getCurrency(player.id, 'freeJewel', tx);
    if (freeJewel < 0 || freeJewel > MAX_INT32 - amount) {
      throw new RpcError('salary diamond balance overflows', GRPC_STATUS.FAILED_PRECONDITION);
    }
    await grantCurrency(player.id, 'freeJewel', amount, tx);

    const user = await getSingleton(player.id, 'User', tx);
    if (!user) throw new Error('User singleton is missing');
    if (amount > Number(user.HighestSalary ?? 0)) {
      user.HighestSalary = amount;
      await putSingleton(player.id, 'User', user, tx);
    }

    const points = await companyPoints(payslip, tx);
    const evaluator = new ConditionEvaluator(player.id, now, tx);
    const unlocked = await activityConditionUnlock(
      evaluator,
      false,
      points.setting.FunctionUnlockConditionId,
      true,
    );
    const grantedPoints = unlocked ? points.amount : 0;
    payslip.ArchiveCompanyPoint = grantedPoints;
    if (unlocked) {
      payslip.ArchiveCompanyPointCoefficientPermil = points.setting.PointCoefficientPermil;
    }

    if (grantedPoints > 0 && !isSandbox()) {
      let company = await getSingleton(player.id, 'Company', tx);
      if (!company) {
        company = { __msg: 'Solis.Common.Proto.Transaction.UserCompany' } as Decoded;
      }
      const currentPoints = BigInt(company.SalaryPoint ?? 0);
      const increment = BigInt(grantedPoints);
      const nextPoints = currentPoints + increment;
      if (currentPoints < 0n || currentPoints > MAX_INT64 - increment) {
        throw new RpcError('company salary point amount overflows', GRPC_STATUS.FAILED_PRECONDITION);
      }
      company.SalaryPoint = nextPoints <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(nextPoints) : nextPoints;
      await putSingleton(player.id, 'Company', company, tx);
    }

    await savePayslip(player.id, yearMonth, payslip, BigInt(now), tx);

    const updated: Decoded = { __msg: UPDATED_DATA_MSG, User: user } as Decoded;
    await attachPlayerBalance(player.id, updated, tx);
    return {
      __msg: 'Solis.Common.Proto.Api.SalaryPayResponse',
      Payslip: payslip,
      CommonResponse: commonResponse(updated),
    } as Decoded;
  });
}, { ownsState: true });

register('Salary:GetPayslip', async (ctx) => {
  const player = await playerForAccount(accountOf(ctx), 'Salary:GetPayslip');
  const requested = [
    ...new Set((Array.isArray(ctx.request?.YearMonths) ? ctx.request.YearMonths : []).map(Number)),
  ];
  for (const yearMonth of requested) {
    validateYearMonth(Math.trunc(yearMonth / 100), yearMonth % 100);
  }
  const now = Date.now();

  return withPlayerTx(player.id, async (tx) => {
    await refreshSnapshot(player.id, now, tx);
    const rows = await tx
      .select()
      .from(playerSalary)
      .where(eq(playerSalary.playerId, player.id))
      .orderBy(asc(playerSalary.yearMonth));
    const selected = requested.length === 0
      ? rows
      : rows.filter((row) => requested.includes(row.yearMonth));
    return {
      __msg: 'Solis.Common.Proto.Api.SalaryGetPayslipResponse',
      Payslips: selected.map((row) => decodeMessage(PAYSLIP, new Reader(Uint8Array.from(row.payslip)))),
      CommonResponse: commonResponse({ __msg: UPDATED_DATA_MSG } as Decoded),
    } as Decoded;
  });
}, { ownsState: true });
