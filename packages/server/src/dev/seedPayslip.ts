// Dev-only helper: seed a closed, unpaid salary payslip for one player so the
// emulator's salary screen has something to show during manual testing.
//
// Usage:
//   npm run dev:seed-payslip -- <publicId|playerId> [YYYYMM] [days]
//
// Defaults: the previous JST calendar month, 3 attendance days (days 1..N of
// the month at 10:00 JST). Uses the real salary service functions
// (recordAttendance + closeMeasurements), so the row is byte-identical to one
// the server would produce. Refuses to run against a production profile and
// refuses to touch a month that was already paid out.
import { and, eq, or, sql } from 'drizzle-orm';
import '@sumire-sr/protocol/gen/registry.ts';
import { db, client } from '../db/client.ts';
import { accounts, playerSalary, players } from '../db/schema.ts';
import PAYSLIP from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Payslip.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { closeMeasurements, payTime, recordAttendance, total } from '../services/salary.ts';

const JST_OFFSET_MILLIS = 9 * 60 * 60 * 1000;

const USAGE = `usage: npm run dev:seed-payslip -- <publicId|playerId> [YYYYMM] [days]
  (YYYYMM defaults to the previous JST month, days defaults to 3)`;

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function assertDevProfile(): void {
  const profile = process.env.SUMIRE_PROFILE;
  if (profile === 'sandbox' || profile === 'dev') return;
  if (process.env.NODE_ENV !== 'production') return;
  die('refusing to run outside the sandbox/dev profile (set SUMIRE_PROFILE=sandbox or NODE_ENV=dev)');
}

/** Previous JST calendar month as [year, month]. */
function previousJstMonth(): [number, number] {
  const now = new Date(Date.now() + JST_OFFSET_MILLIS);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  return m === 1 ? [y - 1, 12] : [y, m - 1];
}

async function resolvePlayer(ref: string): Promise<string> {
  const [row] = await db
    .select({ playerId: players.id })
    .from(players)
    .innerJoin(accounts, eq(players.accountId, accounts.id))
    .where(
      or(
        eq(players.id, ref),
        eq(accounts.id, ref),
        eq(accounts.seedId, ref),
        sql`${players.data} ->> 'publicUserId' = ${ref}`,
      ),
    )
    .limit(1);
  if (!row) die(`player not found for ${JSON.stringify(ref)}`);
  return row.playerId;
}

async function main(): Promise<void> {
  assertDevProfile();

  const [ref, ymArg, daysArg] = process.argv.slice(2);
  if (!ref) {
    console.error(USAGE);
    process.exit(1);
  }

  let year: number;
  let month: number;
  if (ymArg !== undefined) {
    if (!/^\d{6}$/.test(ymArg)) die(`invalid YYYYMM: ${JSON.stringify(ymArg)}`);
    year = Number(ymArg.slice(0, 4));
    month = Number(ymArg.slice(4, 6));
    if (month < 1 || month > 12) die(`invalid month in YYYYMM: ${ymArg}`);
  } else {
    [year, month] = previousJstMonth();
  }

  const days = daysArg !== undefined ? Number(daysArg) : 3;
  if (!Number.isInteger(days) || days < 1) die(`invalid days: ${JSON.stringify(daysArg)}`);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (days > lastDay - 1)
    die(`days (${days}) exceeds ${lastDay - 1}: salary measurement ends at 00:00 JST on day ${lastDay}, so the last day never counts`);

  const playerId = await resolvePlayer(ref);
  const yearMonth = year * 100 + month;

  const [existing] = await db
    .select()
    .from(playerSalary)
    .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, yearMonth)))
    .limit(1);
  if (existing && existing.paidAt !== 0n) {
    die(`player ${playerId} already has a PAID salary row for ${yearMonth}; refusing to touch it`);
  }
  if (existing) {
    await db
      .delete(playerSalary)
      .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, yearMonth)));
    console.log(`deleted existing unpaid salary row for ${yearMonth}`);
  }

  for (let day = 1; day <= days; day++) {
    // 10:00 JST on `day` == 01:00 UTC the same calendar day.
    const millis = Date.UTC(year, month - 1, day, 1, 0, 0);
    await recordAttendance(playerId, new Date(millis), db);
  }
  await closeMeasurements(playerId, new Date(), db);

  const [row] = await db
    .select()
    .from(playerSalary)
    .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, yearMonth)))
    .limit(1);
  if (!row) die(`salary row for ${yearMonth} missing after seeding`);

  const payslip = decodeMessage(PAYSLIP, new Reader(Uint8Array.from(row.payslip))) as Decoded;
  const num = (field: string): number => Number(payslip[field] ?? 0);

  console.log(`player ${playerId} (${ref}) payslip for ${yearMonth}:`);
  console.log(`  LoginDays:    ${num('LoginDays')}`);
  console.log(`  AbsenceDays:  ${num('AbsenceDays')}`);
  console.log(`  ActivityHours: ${num('ActivityHours')}`);
  console.log(`  BasicSalary:  ${num('BasicSalary')}`);
  console.log(`  ActivityBonus: ${num('ActivityBonus')}`);
  console.log(`  GvgHighestPointBonus: ${num('GvgHighestPointBonus')}`);
  console.log(`  CardLevelBonus: ${num('CardLevelBonus')}`);
  console.log(`  FanAmountBonus: ${num('FanAmountBonus')}`);
  console.log(`  FanEventScoreBonus: ${num('FanEventScoreBonus')}`);
  console.log(`  ContestScoreBonus: ${num('ContestScoreBonus')}`);
  console.log(`  HierarchyGradeBonus: ${num('HierarchyGradeBonus')}`);
  console.log(`  total:        ${total(payslip)}`);
  console.log(`  payTime:      ${payTime(year, month).toISOString()}`);
  console.log(`  closedAt:     ${row.closedAt}  paidAt: ${row.paidAt} (unpaid)`);
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  void client.end();
});
