// プライベート卓専用スタッツ
// - isPrivate のハンド履歴（練習卓を含む、トナメ外）だけを computeStats で集計する。卓内 HUD の項目も同じハンドから出す
// - プライベート卓のハンド数は通常のキャッシュより桁違いに少ないため、キャッシュ列は持たずに都度集計し、
//   短時間のメモリキャッシュで連続アクセスを吸収する

import type { PlayerHudStats } from '@plo/shared';
import { prisma } from '../../config/database.js';
import { computeStats, type PlayerStats, type StoredAction } from './computeStats.js';
import { sumStoredHandsHud } from './hudLoader.js';

export interface PrivateStats {
  stats: PlayerStats;
  hud: PlayerHudStats;
}

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { data: PrivateStats | null; expiresAt: number }>();

/** userId のプライベート卓スタッツと HUD。1ハンドも無ければ null */
export async function loadPrivateStats(userId: string, now: number = Date.now()): Promise<PrivateStats | null> {
  const cached = cache.get(userId);
  if (cached && now < cached.expiresAt) return cached.data;

  const hands = await prisma.handHistory.findMany({
    where: { isPrivate: true, tournamentId: null, players: { some: { userId } } },
    select: {
      id: true,
      actions: true,
      dealerPosition: true,
      winners: true,
      blinds: true,
      communityCards: true,
      players: {
        select: { userId: true, seatPosition: true, profit: true, finalHand: true, allInEVProfit: true },
      },
    },
  });

  const stats = computeStats(
    hands.map(h => ({ ...h, actions: h.actions as unknown as StoredAction[] })),
    userId,
  );
  const data = stats.handsPlayed > 0 ? { stats, hud: sumStoredHandsHud(hands, userId) } : null;
  cache.set(userId, { data, expiresAt: now + CACHE_TTL_MS });
  return data;
}

/** テスト用: メモリキャッシュを捨てる */
export function clearPrivateStatsCache(): void {
  cache.clear();
}
