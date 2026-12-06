// Golden-value tests for the salary core: totals, company-point arithmetic,
// JST month boundaries, and newState month assignment. No database.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Executor } from '../db/tx.ts';
import PAYSLIP from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Payslip.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import {
  companyPoints,
  measurementEnd,
  newState,
  payTime,
  total,
} from './salary.ts';

const JST_OFFSET_MILLIS = 9 * 60 * 60 * 1000;

function rowsExecutor(rows: unknown[]): Executor {
  const select = () => {
    const query = {
      from: () => query,
      where: () => query,
      limit: async () => rows,
      then: (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return query;
  };
  return { select } as unknown as Executor;
}

const companySetting = {
  Id: 'company_salary_setting',
  CalcActivateYear: 2024,
  CalcActivateMonth: 7,
  FunctionUnlockConditionId: 'cd-function_lock-company',
  PointCoefficientPermil: 500,
};

function payslip(fields: Partial<Decoded>): Decoded {
  return { __msg: PAYSLIP.name, ...fields };
}

// Formats an instant as an ISO string with an explicit +09:00 offset, so the
// expected JST wall-clock time is stated directly rather than via UTC.
function asJst(millis: number): string {
  const iso = new Date(millis + JST_OFFSET_MILLIS).toISOString().slice(0, 19);
  return `${iso}+09:00`;
}

test('total sums basic salary and card level bonus', () => {
  const value = payslip({ BasicSalary: 30, CardLevelBonus: 50 });
  assert.equal(total(value), 80);
});

test('total sums basic salary 6000 with bonuses summing to 340', () => {
  const value = payslip({
    BasicSalary: 6000,
    ActivityBonus: 100,
    GvgHighestPointBonus: 40,
    CardLevelBonus: 200,
    FanAmountBonus: 0,
    FanEventScoreBonus: 0,
    ContestScoreBonus: 0,
    HierarchyGradeBonus: 0,
  });
  assert.equal(total(value), 6340);
});

test('companyPoints scales the total by the coefficient permil (6340 -> 3170)', async () => {
  const value = payslip({
    BasicSalary: 6000,
    ActivityBonus: 100,
    GvgHighestPointBonus: 40,
    CardLevelBonus: 200,
    Year: 2026,
    Month: 11,
  });
  const company = await companyPoints(value, rowsExecutor([companySetting]));
  assert.equal(company.amount, 3170);
  assert.equal(company.setting.PointCoefficientPermil, 500);
});

test('companyPoints scales the total by the coefficient permil (80 -> 40)', async () => {
  const value = payslip({ BasicSalary: 30, CardLevelBonus: 50, Year: 2026, Month: 11 });
  const company = await companyPoints(value, rowsExecutor([companySetting]));
  assert.equal(company.amount, 40);
});

test('measurementEnd and payTime for November 2026 land at JST midnight and noon on the 30th', () => {
  assert.equal(asJst(measurementEnd(2026, 11).getTime()), '2026-11-30T00:00:00+09:00');
  assert.equal(asJst(payTime(2026, 11).getTime()), '2026-11-30T12:00:00+09:00');
});

test('measurementEnd and payTime for a 31-day month (December 2026)', () => {
  assert.equal(asJst(measurementEnd(2026, 12).getTime()), '2026-12-31T00:00:00+09:00');
  assert.equal(asJst(payTime(2026, 12).getTime()), '2026-12-31T12:00:00+09:00');
});

test('measurementEnd and payTime for February in a leap year (2028)', () => {
  assert.equal(asJst(measurementEnd(2028, 2).getTime()), '2028-02-29T00:00:00+09:00');
  assert.equal(asJst(payTime(2028, 2).getTime()), '2028-02-29T12:00:00+09:00');
});

test('newState assigns a JST time just after midnight on the 1st to that month', () => {
  // 00:30 JST on 2026-11-01 == 2026-10-31T15:30:00Z.
  const justAfterMidnight = Date.UTC(2026, 10, 1, 0, 30) - JST_OFFSET_MILLIS;
  const state = newState(justAfterMidnight);
  assert.equal(state.yearMonth, 202611);
  assert.equal(state.payslip.Year, 2026);
  assert.equal(state.payslip.Month, 11);
});
