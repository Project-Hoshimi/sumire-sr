// Issue #87: pure helpers for the Quest:Start hierarchy-change slice and the
// deferred card-story reconciliation diff. No DB, no real game data.
//
//   node --test src/services/issue87.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { buildHierarchyChangeInfo, type HierarchyStanding } from './hierarchy.ts';
import { diffNewCardStoryIds } from './cardStories.ts';

type Standing = HierarchyStanding & { total: number };

function standing(total: number, detailGradeId: string, rank: number): Standing {
  return { total, detailGradeId, gradeId: detailGradeId.split('-')[0] ?? '', rank };
}

test('buildHierarchyChangeInfo returns undefined when no points were gained', () => {
  const before = standing(100, 'grade-a-1', 5);
  assert.equal(buildHierarchyChangeInfo(before, standing(100, 'grade-a-1', 5)), undefined);
  assert.equal(buildHierarchyChangeInfo(before, standing(80, 'grade-a-1', 5)), undefined);
});

test('buildHierarchyChangeInfo reports the delta and the afterwards standing', () => {
  const before = standing(100, 'grade-a-1', 5);
  const info = buildHierarchyChangeInfo(before, standing(175, 'grade-a-2', 4));
  assert.ok(info);
  assert.equal((info as Decoded).__msg, 'Solis.Common.Proto.Api.HierarchyChangeInfo');
  assert.equal((info as Decoded).AddHierarchyPoint, 75);
  assert.equal((info as Decoded).OldDetailGradeId, 'grade-a-1');
  assert.equal((info as Decoded).NewDetailGradeId, 'grade-a-2');
  assert.equal((info as Decoded).CurrentRank, 4);
});

test('diffNewCardStoryIds keeps only genuinely new story ids in order', () => {
  const candidates = ['s3', 's1', 's3', 's2', 's1'];
  assert.deepEqual(diffNewCardStoryIds(candidates, []), ['s3', 's1', 's2']);
});

test('diffNewCardStoryIds skips unread and read existing stories', () => {
  const existing = [
    { StoryId: 's1', StatusType: 1 },
    { StoryId: 's2', StatusType: 2 },
  ];
  assert.deepEqual(diffNewCardStoryIds(['s1', 's2', 's3', 's4'], existing), ['s3', 's4']);
});

test('diffNewCardStoryIds returns empty for no candidates', () => {
  assert.deepEqual(diffNewCardStoryIds([], [{ StoryId: 's1' }]), []);
});
