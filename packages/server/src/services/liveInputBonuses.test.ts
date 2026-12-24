// Focused data-free tests for the staff-level and company-bond live parameter
// bonuses (Issue #86).
//
//   node --test src/services/liveInputBonuses.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  addCompanyBondBonuses,
  addStaffLevelBonuses,
  applyLiveCardStats,
  type CompanyBondCharacter,
  type CompanyBondParameterInfo,
} from './liveInput.ts';
import {
  getCompanyEnjoyCharacterLevels,
  getStaffLevelMap,
  resetLiveBonusTableCache,
  type CompanyEnjoyCharacterLevelRow,
} from '../master/liveBonusTables.ts';
import { PhotoAbilityType } from '../live/enums.ts';

function withStructuredDir(dir: string | undefined, run: () => void): void {
  const previous = process.env.MASTER_STRUCTURED_DIR;
  if (dir === undefined) delete process.env.MASTER_STRUCTURED_DIR;
  else process.env.MASTER_STRUCTURED_DIR = dir;
  resetLiveBonusTableCache();
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.MASTER_STRUCTURED_DIR;
    else process.env.MASTER_STRUCTURED_DIR = previous;
    resetLiveBonusTableCache();
  }
}

test('addStaffLevelBonuses maps all six parameter types to flat bonuses', () => {
  const staffLevels = new Map<string, number>([
    ['1:5', 11],
    ['2:6', 22],
    ['3:7', 33],
    ['4:8', 44],
    ['5:50', 3030],
    ['6:9', 66],
  ]);
  const bonus = new Map<number, number>();
  addStaffLevelBonuses(
    bonus,
    [
      { ParameterType: 1, Level: 5 },
      { ParameterType: 2, Level: 6 },
      { ParameterType: 3, Level: 7 },
      { ParameterType: 4, Level: 8 },
      { ParameterType: 5, Level: 50 },
      { ParameterType: 6, Level: 9 },
    ],
    staffLevels,
  );
  assert.equal(bonus.get(PhotoAbilityType.DanceAdd), 11);
  assert.equal(bonus.get(PhotoAbilityType.VocalAdd), 22);
  assert.equal(bonus.get(PhotoAbilityType.VisualAdd), 33);
  assert.equal(bonus.get(PhotoAbilityType.StaminaAdd), 44);
  assert.equal(bonus.get(PhotoAbilityType.MentalAdd), 3030);
  assert.equal(bonus.get(PhotoAbilityType.TechniqueAdd), 66);
  assert.equal(bonus.size, 6);
});

test('addStaffLevelBonuses ignores missing, level-1, and non-positive advantages', () => {
  const staffLevels = new Map<string, number>([
    ['1:1', 0],
    ['2:1', -5],
  ]);
  const bonus = new Map<number, number>();
  addStaffLevelBonuses(
    bonus,
    [
      { ParameterType: 1, Level: 1 },
      { ParameterType: 2, Level: 1 },
      { ParameterType: 3, Level: 99 },
      { ParameterType: 4 },
    ],
    staffLevels,
  );
  assert.equal(bonus.size, 0);
});

test('addStaffLevelBonuses skips out-of-range parameter types', () => {
  const bonus = new Map<number, number>();
  addStaffLevelBonuses(bonus, [{ ParameterType: 7, Level: 1 }], new Map([['7:1', 500]]));
  assert.equal(bonus.size, 0);
  assert.equal(bonus.has(PhotoAbilityType.Unknown), false);
});

const normalCharacter = (
  enjoyPoint: number,
  bonusParameterInfos?: CompanyBondParameterInfo[],
): CompanyBondCharacter => ({ type: 1, enjoyPoint, bonusParameterInfos });
const specialCharacter = (type: number): CompanyBondCharacter => ({ type, enjoyPoint: 0 });

test('addCompanyBondBonuses sums cumulative tiers reached by the average', () => {
  const levels: CompanyEnjoyCharacterLevelRow[] = [
    { levelKey: 1, requiredPoint: 100, bonusParameterType: 5, bonusParameterUpPermil: 200 },
    { levelKey: 2, requiredPoint: 200, bonusParameterType: 5, bonusParameterUpPermil: 300 },
    { levelKey: 3, requiredPoint: 300, bonusParameterType: 5, bonusParameterUpPermil: 400 },
    { levelKey: 4, requiredPoint: 250, bonusParameterType: 1, bonusParameterUpPermil: 100 },
    { levelKey: 5, requiredPoint: 10, bonusParameterType: 2, bonusParameterUpPermil: 50 },
  ];
  const bonus = new Map<number, number>();
  addCompanyBondBonuses(bonus, normalCharacter(250), [normalCharacter(250)], levels);
  assert.equal(bonus.get(PhotoAbilityType.MentalMultiply), 500);
  assert.equal(bonus.get(PhotoAbilityType.VocalMultiply), 50);
  assert.equal(bonus.get(PhotoAbilityType.DanceMultiply), 100);
  assert.equal(bonus.has(PhotoAbilityType.TechniqueMultiply), false);
});

test('addCompanyBondBonuses uses own point for normal and floored average for special characters', () => {
  const levels: CompanyEnjoyCharacterLevelRow[] = [
    { levelKey: 1, requiredPoint: 150, bonusParameterType: 5, bonusParameterUpPermil: 100 },
    { levelKey: 2, requiredPoint: 151, bonusParameterType: 5, bonusParameterUpPermil: 200 },
  ];

  const single = new Map<number, number>();
  addCompanyBondBonuses(
    single,
    normalCharacter(151),
    [normalCharacter(0), normalCharacter(151)],
    levels,
  );
  assert.equal(single.get(PhotoAbilityType.MentalMultiply), 300);

  for (const type of [3, 4]) {
    const multi = new Map<number, number>();
    addCompanyBondBonuses(
      multi,
      specialCharacter(type),
      [normalCharacter(100), normalCharacter(201), { type: 3, enjoyPoint: 9999 }],
      levels,
    );
    // floor((100 + 201) / 2) = 150, the Type-3 point is excluded.
    assert.equal(multi.get(PhotoAbilityType.MentalMultiply), 100);
  }
});

test('company bond resolution ignores a special character point when Type-1 idols have none', () => {
  const levels: CompanyEnjoyCharacterLevelRow[] = [
    { levelKey: 1, requiredPoint: 1, bonusParameterType: 5, bonusParameterUpPermil: 100 },
    { levelKey: 2, requiredPoint: 500, bonusParameterType: 5, bonusParameterUpPermil: 900 },
  ];
  const owned = [
    normalCharacter(0),
    normalCharacter(0),
    normalCharacter(0),
    normalCharacter(0),
    { type: 3, enjoyPoint: 1000 },
  ];
  const special = new Map<number, number>();
  addCompanyBondBonuses(special, specialCharacter(3), owned, levels);
  assert.equal(special.size, 0);

  const normal = new Map<number, number>();
  addCompanyBondBonuses(normal, normalCharacter(0), owned, levels);
  assert.equal(normal.size, 0);
});

test('company bond resolution skips other character types', () => {
  const levels: CompanyEnjoyCharacterLevelRow[] = [
    { levelKey: 1, requiredPoint: 1, bonusParameterType: 5, bonusParameterUpPermil: 100 },
  ];
  for (const type of [0, 2, 5]) {
    const bonus = new Map<number, number>();
    addCompanyBondBonuses(bonus, { type, enjoyPoint: 1000 }, [normalCharacter(1000)], levels);
    assert.equal(bonus.size, 0);
  }
});

test('addCompanyBondBonuses applies stored normal-character bonuses when the point is non-positive', () => {
  const bonus = new Map<number, number>();
  addCompanyBondBonuses(
    bonus,
    normalCharacter(0, [
      { BonusParameterType: 5, BonusParameterUpPermil: 250 },
      { BonusParameterType: 1, BonusParameterUpPermil: 0 },
      { BonusParameterType: 7, BonusParameterUpPermil: 900 },
    ]),
    [],
    [{ levelKey: 1, requiredPoint: 100, bonusParameterType: 5, bonusParameterUpPermil: 999 }],
  );
  assert.equal(bonus.get(PhotoAbilityType.MentalMultiply), 250);
  assert.equal(bonus.size, 1);
});

test('addCompanyBondBonuses is a no-op for empty or zero-point inputs', () => {
  const levels: CompanyEnjoyCharacterLevelRow[] = [
    { levelKey: 1, requiredPoint: 1, bonusParameterType: 5, bonusParameterUpPermil: 100 },
  ];
  const noOwned = new Map<number, number>();
  addCompanyBondBonuses(noOwned, specialCharacter(3), [], levels);
  assert.equal(noOwned.size, 0);

  const zeroNormal = new Map<number, number>();
  addCompanyBondBonuses(zeroNormal, normalCharacter(0), [normalCharacter(0)], levels);
  assert.equal(zeroNormal.size, 0);

  const zeroAverage = new Map<number, number>();
  addCompanyBondBonuses(zeroAverage, specialCharacter(4), [normalCharacter(0), normalCharacter(0)], levels);
  assert.equal(zeroAverage.size, 0);

  const noLevels = new Map<number, number>();
  addCompanyBondBonuses(noLevels, normalCharacter(1000), [normalCharacter(1000)], []);
  assert.equal(noLevels.size, 0);
});

test('addCompanyBondBonuses skips non-positive type or permil tiers', () => {
  const levels: CompanyEnjoyCharacterLevelRow[] = [
    { levelKey: 1, requiredPoint: 10, bonusParameterType: 0, bonusParameterUpPermil: 100 },
    { levelKey: 2, requiredPoint: 10, bonusParameterType: 5, bonusParameterUpPermil: 0 },
    { levelKey: 3, requiredPoint: 10, bonusParameterType: 7, bonusParameterUpPermil: 500 },
  ];
  const bonus = new Map<number, number>();
  addCompanyBondBonuses(bonus, normalCharacter(100), [normalCharacter(100)], levels);
  assert.equal(bonus.size, 0);
  assert.equal(bonus.has(PhotoAbilityType.Unknown), false);
});

test('applyLiveCardStats combines flat staff and permil company bonuses', () => {
  const bonus = new Map<number, number>();
  addStaffLevelBonuses(bonus, [{ ParameterType: 5, Level: 50 }], new Map([['5:50', 3030]]));
  addCompanyBondBonuses(
    bonus,
    normalCharacter(1000),
    [normalCharacter(1000)],
    [{ levelKey: 1, requiredPoint: 100, bonusParameterType: 5, bonusParameterUpPermil: 600 }],
  );
  const card = { Mental: 100 } as Parameters<typeof applyLiveCardStats>[0];
  applyLiveCardStats(card, bonus);
  assert.equal(card.Mental, 3190);
});

test('missing structured directory yields empty tables without throwing', () => {
  const missing = join(tmpdir(), `sumire-live-bonus-missing-${process.pid}-${Date.now()}`);
  withStructuredDir(missing, () => {
    assert.equal(getStaffLevelMap().size, 0);
    assert.deepEqual(getCompanyEnjoyCharacterLevels(), []);
  });
});

test('structured loaders read, validate, sort, and tolerate a missing sibling file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sumire-live-bonus-'));
  try {
    writeFileSync(
      join(dir, 'StaffLevel.json'),
      JSON.stringify([
        { ParameterType: 1, Level: 5, Advantage: 10 },
        { ParameterType: 0, Level: 5, Advantage: 10 },
        { ParameterType: 1, Level: 0, Advantage: 10 },
        { ParameterType: 2, Level: 1, Advantage: 0 },
        { ParameterType: 3, Level: 2 },
        { ParameterType: 5, Level: 50, Advantage: 3030 },
      ]),
    );
    withStructuredDir(dir, () => {
      const staffs = getStaffLevelMap();
      assert.equal(staffs.size, 2);
      assert.equal(staffs.get('1:5'), 10);
      assert.equal(staffs.get('5:50'), 3030);
      assert.deepEqual(getCompanyEnjoyCharacterLevels(), []);
    });

    writeFileSync(
      join(dir, 'CompanyEnjoyCharacterLevel.json'),
      JSON.stringify([
        { LevelKey: 2, RequiredPoint: 200, BonusParameterType: 5, BonusParameterUpPermil: 300 },
        { LevelKey: 1, RequiredPoint: 100, BonusParameterType: 5, BonusParameterUpPermil: 200 },
        { LevelKey: 0, RequiredPoint: 100, BonusParameterType: 5, BonusParameterUpPermil: 100 },
        { LevelKey: -1, RequiredPoint: 100, BonusParameterType: 5, BonusParameterUpPermil: 100 },
        { LevelKey: 3, RequiredPoint: -1, BonusParameterType: 5, BonusParameterUpPermil: 100 },
        { LevelKey: 4, RequiredPoint: null, BonusParameterType: 1, BonusParameterUpPermil: 50 },
        { LevelKey: 5, BonusParameterType: 2, BonusParameterUpPermil: 25 },
      ]),
    );
    withStructuredDir(dir, () => {
      assert.deepEqual(getCompanyEnjoyCharacterLevels(), [
        { levelKey: 1, requiredPoint: 100, bonusParameterType: 5, bonusParameterUpPermil: 200 },
        { levelKey: 2, requiredPoint: 200, bonusParameterType: 5, bonusParameterUpPermil: 300 },
        { levelKey: 4, requiredPoint: 0, bonusParameterType: 1, bonusParameterUpPermil: 50 },
        { levelKey: 5, requiredPoint: 0, bonusParameterType: 2, bonusParameterUpPermil: 25 },
      ]);
      assert.equal(getStaffLevelMap().size, 2);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
