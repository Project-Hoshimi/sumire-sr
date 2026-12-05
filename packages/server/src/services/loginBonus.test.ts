// LoginBonus:List's per-bonus state step, ported from solis-server
// internal/server/rpc/servers/login_bonus/list.go. Pure function, no DB.
//
//   node --test src/services/loginBonus.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';

import { advanceLoginBonusState } from './loginBonus.ts';
import { sameJstDay } from './marathon/eventInfo.ts';

const REWARDS_20 = Array.from({ length: 20 }, (_, i) => `reward-${i}`);
const normal = (rewardIds: string[] = REWARDS_20) => ({
  Id: 'login_bonus-normal-01',
  Type: 1,
  RewardIds: rewardIds,
});
const event = (rewardIds: string[] = REWARDS_20) => ({
  Id: 'login_bonus-event-01',
  Type: 2,
  RewardIds: rewardIds,
});

// 2026-01-05T03:00:00Z == 12:00 JST on 5 January.
const NOW = Date.UTC(2026, 0, 5, 3, 0, 0);

test('a bonus seen for the first time starts at LoginCount 1', () => {
  const res = advanceLoginBonusState(normal(), null, NOW, ['text-a', 'text-b']);
  assert.equal(res.changed, true);
  assert.equal(res.visible, true);
  assert.deepEqual(res.state, {
    __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
    LoginBonusId: 'login_bonus-normal-01',
    LastLoginTime: NOW,
    LoginCount: 1,
    ReceiveCount: 0,
    LoginBonusTextId: 'text-a',
  });
});

test('a second login on the same JST day changes nothing', () => {
  const state = {
    __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
    LoginBonusId: 'login_bonus-normal-01',
    LastLoginTime: NOW - 3 * 60 * 60 * 1000, // 09:00 JST, same day
    LoginCount: 3,
    ReceiveCount: 2,
    LoginBonusTextId: 'text-b',
  };
  const res = advanceLoginBonusState(normal(), state, NOW, ['text-a', 'text-b']);
  assert.equal(res.changed, false);
  assert.equal(res.visible, true);
  assert.equal(res.state.LoginCount, 3);
  assert.equal(res.state.LastLoginTime, state.LastLoginTime);
  assert.equal(res.state.LoginBonusTextId, 'text-b');
});

test('an empty LoginBonusTextId on the same JST day is assigned and persisted', () => {
  const state = {
    __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
    LoginBonusId: 'login_bonus-normal-01',
    LastLoginTime: NOW - 3 * 60 * 60 * 1000, // 09:00 JST, same day
    LoginCount: 2,
    ReceiveCount: 1,
    LoginBonusTextId: '',
  };
  const res = advanceLoginBonusState(normal(), state, NOW, ['text-a', 'text-b']);
  assert.equal(res.changed, true);
  // LoginCount 2 -> index (2 - 1) % 2 = 1.
  assert.equal(res.state.LoginBonusTextId, 'text-b');
  assert.equal(res.state.LastLoginTime, state.LastLoginTime);
  assert.equal(res.state.LoginCount, 2);
});

test('a Normal bonus advances on the next JST day and rotates its text', () => {
  const state = {
    __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
    LoginBonusId: 'login_bonus-normal-01',
    LastLoginTime: NOW - 24 * 60 * 60 * 1000,
    LoginCount: 3,
    ReceiveCount: 2,
    LoginBonusTextId: 'text-c',
  };
  const texts = ['text-a', 'text-b', 'text-c'];
  const res = advanceLoginBonusState(normal(), state, NOW, texts);
  assert.equal(res.changed, true);
  assert.equal(res.visible, true);
  assert.equal(res.state.LastLoginTime, NOW);
  assert.equal(res.state.LoginCount, 4);
  // LoginCount 4 -> index (4 - 1) % 3 = 0.
  assert.equal(res.state.LoginBonusTextId, 'text-a');
});

test('an Event bonus does not advance past its reward count', () => {
  const state = {
    __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
    LoginBonusId: 'login_bonus-event-01',
    LastLoginTime: NOW - 24 * 60 * 60 * 1000,
    LoginCount: 5,
    ReceiveCount: 2,
    LoginBonusTextId: '',
  };
  const res = advanceLoginBonusState(event(['r1', 'r2', 'r3', 'r4', 'r5']), state, NOW, []);
  assert.equal(res.changed, true); // LastLoginTime still moves
  assert.equal(res.visible, true); // not fully received yet
  assert.equal(res.state.LoginCount, 5); // capped: not Normal and count == rewards
  assert.equal(res.state.LastLoginTime, NOW);
  assert.equal(res.state.LoginBonusTextId, '');
});

test('a fully received Event bonus is persisted but not listed', () => {
  const state = {
    __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
    LoginBonusId: 'login_bonus-event-01',
    LastLoginTime: NOW - 60 * 60 * 1000,
    LoginCount: 5,
    ReceiveCount: 5,
    LoginBonusTextId: '',
  };
  const res = advanceLoginBonusState(event(['r1', 'r2', 'r3', 'r4', 'r5']), state, NOW, []);
  assert.equal(res.changed, false);
  assert.equal(res.visible, false);
});

test('14:59 and 15:00 UTC are different JST days even on the same UTC date', () => {
  const before = Date.UTC(2026, 0, 5, 14, 59, 0); // 23:59 JST 5 Jan
  const after = Date.UTC(2026, 0, 5, 15, 0, 0); // 00:00 JST 6 Jan
  assert.equal(sameJstDay(before, after), false);
  assert.equal(new Date(before).toISOString().slice(0, 10), new Date(after).toISOString().slice(0, 10));

  const res = advanceLoginBonusState(
    normal(),
    {
      __msg: 'Solis.Common.Proto.Transaction.UserLoginBonus',
      LoginBonusId: 'login_bonus-normal-01',
      LastLoginTime: before,
      LoginCount: 2,
      ReceiveCount: 1,
      LoginBonusTextId: 'text-b',
    },
    after,
    ['text-a', 'text-b'],
  );
  assert.equal(res.changed, true);
  assert.equal(res.state.LastLoginTime, after);
  assert.equal(res.state.LoginCount, 3);
});
