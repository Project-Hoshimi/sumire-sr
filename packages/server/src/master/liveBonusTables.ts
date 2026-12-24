// Lazy loaders for the live parameter bonus master tables that are not stored
// in PostgreSQL: `StaffLevel` (flat parameter bonus per staff level) and
// `CompanyEnjoyCharacterLevel` (cumulative bond permil ratio tiers).
//
// The structured JSON lives under `phaseA2/out/structured` (or
// `MASTER_STRUCTURED_DIR`). A fresh boot / CI checkout may not have the game
// data at all, so a missing directory or file caches an empty result instead
// of throwing.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../config.ts';

export type CompanyEnjoyCharacterLevelRow = {
  levelKey: number;
  requiredPoint: number;
  bonusParameterType: number;
  bonusParameterUpPermil: number;
};

type RawRow = Record<string, unknown>;

let staffLevelCache: Map<string, number> | null = null;
let companyEnjoyLevelCache: CompanyEnjoyCharacterLevelRow[] | null = null;

/** Test hook: clear both lazy caches so env/directory changes are re-read. */
export function resetLiveBonusTableCache(): void {
  staffLevelCache = null;
  companyEnjoyLevelCache = null;
}

function structuredDir(): string {
  return process.env.MASTER_STRUCTURED_DIR ?? join(DATA_DIR, 'phaseA2', 'out', 'structured');
}

function readStructuredRows(type: string): RawRow[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(structuredDir(), `${type}.json`), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is RawRow => typeof row === 'object' && row !== null);
  } catch {
    return [];
  }
}

function finiteNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function loadStaffLevelMap(): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of readStructuredRows('StaffLevel')) {
    const parameterType = positiveNumber(row.ParameterType);
    const level = positiveNumber(row.Level);
    const advantage = positiveNumber(row.Advantage);
    if (parameterType === null || level === null || advantage === null) continue;
    map.set(`${parameterType}:${level}`, advantage);
  }
  return map;
}

function loadCompanyEnjoyCharacterLevels(): CompanyEnjoyCharacterLevelRow[] {
  const rows: CompanyEnjoyCharacterLevelRow[] = [];
  for (const raw of readStructuredRows('CompanyEnjoyCharacterLevel')) {
    const levelKey = finiteNumber(raw.LevelKey);
    const requiredPoint =
      raw.RequiredPoint === undefined || raw.RequiredPoint === null ? 0 : finiteNumber(raw.RequiredPoint);
    const bonusParameterType = finiteNumber(raw.BonusParameterType);
    const bonusParameterUpPermil = finiteNumber(raw.BonusParameterUpPermil);
    if (
      levelKey === null ||
      levelKey <= 0 ||
      requiredPoint === null ||
      requiredPoint < 0 ||
      bonusParameterType === null ||
      bonusParameterUpPermil === null
    ) {
      continue;
    }
    rows.push({ levelKey, requiredPoint, bonusParameterType, bonusParameterUpPermil });
  }
  rows.sort((a, b) => a.levelKey - b.levelKey);
  return rows;
}

/** Index of `StaffLevel` rows by `${ParameterType}:${Level}` → `Advantage`. */
export function getStaffLevelMap(): ReadonlyMap<string, number> {
  staffLevelCache ??= loadStaffLevelMap();
  return staffLevelCache;
}

/** `CompanyEnjoyCharacterLevel` rows sorted ascending by `levelKey`. */
export function getCompanyEnjoyCharacterLevels(): readonly CompanyEnjoyCharacterLevelRow[] {
  companyEnjoyLevelCache ??= loadCompanyEnjoyCharacterLevels();
  return companyEnjoyLevelCache;
}
