// JST market reset window boundaries (pure; no database).
//
//   node --test src/services/market.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { jstDayStartMs, jstHalfDayStartMs } from './market.ts';

// JST is UTC+9 with no DST, so 03:00Z is 12:00 JST and 15:00Z is 00:00 JST.
const CASES: ReadonlyArray<{ now: string; day: string; half: string }> = [
  {
    now: '2026-12-04T02:59:59Z',
    day: '2026-12-03T15:00:00Z',
    half: '2026-12-03T15:00:00Z',
  },
  {
    now: '2026-12-04T03:00:00Z',
    day: '2026-12-03T15:00:00Z',
    half: '2026-12-04T03:00:00Z',
  },
  {
    now: '2026-12-04T14:59:59Z',
    day: '2026-12-03T15:00:00Z',
    half: '2026-12-04T03:00:00Z',
  },
  {
    now: '2026-12-04T15:00:00Z',
    day: '2026-12-04T15:00:00Z',
    half: '2026-12-04T15:00:00Z',
  },
];

for (const { now, day, half } of CASES) {
  test(`jst windows at ${now}`, () => {
    const at = Date.parse(now);
    assert.equal(jstDayStartMs(at), Date.parse(day), 'JST day start');
    assert.equal(jstHalfDayStartMs(at), Date.parse(half), 'JST half-day start');
  });
}
