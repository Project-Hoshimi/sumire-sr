import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../../config.ts';
import type { PreparedLiveInput } from '../input.ts';
import { simulateBattleLive } from './battle.ts';
import { evaluateSoloLive } from './solo.ts';
import { loadMusicBeatRateSupplement, loadQuestCriticalThresholdSupplement } from './master.ts';
import { newSoloMasterTables } from './records.ts';
import { prepareMatch, type Supplements } from './prepare.ts';
import { liveReport } from './report.ts';

// Go core fingerprint and the revision of this adapter's scoring inputs.
export const RULESET_VERSION = '1f896147-1';

let supplements: Supplements | undefined;
function matchSupplements(): Supplements {
  if (!supplements) {
    const master = newSoloMasterTables();
    const dir = join(DATA_DIR, 'solis-beat');
    const music = join(dir, 'music_beat_rate_supplement.json');
    const critical = join(dir, 'quest_critical_threshold_supplement.json');
    if (existsSync(music)) loadMusicBeatRateSupplement(music, master);
    if (existsSync(critical)) loadQuestCriticalThresholdSupplement(critical, master);
    supplements = master;
  }
  return supplements;
}

export function simulate(input: PreparedLiveInput) {
  const match = prepareMatch(input, matchSupplements());
  const report = match.mode === 'solo'
    ? evaluateSoloLive(match.input, match.master)
    : simulateBattleLive(match.input, match.master);
  return liveReport(input, report);
}
