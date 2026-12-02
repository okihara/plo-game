import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../config/database.js';
import { loadPrivateStats, clearPrivateStatsCache } from '../privateStats.js';

vi.mock('../../../config/database.js', () => ({
  prisma: { handHistory: { findMany: vi.fn() } },
}));

const findMany = vi.mocked(prisma.handHistory.findMany);

/** 3人卓・ディーラー席0。me(席0) がオープンレイズして SB/BB がフォールド */
function hand(profit: number) {
  return {
    id: `h${profit}`,
    actions: [
      { seatIndex: 0, odId: 'me', odName: 'me', action: 'raise', amount: 6, street: 'preflop' },
      { seatIndex: 1, odId: 'a', odName: 'a', action: 'fold', amount: 0, street: 'preflop' },
      { seatIndex: 2, odId: 'b', odName: 'b', action: 'fold', amount: 0, street: 'preflop' },
    ],
    dealerPosition: 0,
    winners: profit > 0 ? ['me'] : [],
    blinds: '1/2',
    communityCards: [],
    players: [
      { userId: 'me', seatPosition: 0, profit, finalHand: null, allInEVProfit: null },
      { userId: 'a', seatPosition: 1, profit: -1, finalHand: null, allInEVProfit: null },
      { userId: 'b', seatPosition: 2, profit: -2, finalHand: null, allInEVProfit: null },
    ],
  };
}

describe('loadPrivateStats', () => {
  beforeEach(() => {
    findMany.mockReset();
    clearPrivateStatsCache();
  });

  it('プライベート卓（トナメ外）の本人参加ハンドだけを読む', async () => {
    findMany.mockResolvedValue([] as never);
    await loadPrivateStats('me');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isPrivate: true, tournamentId: null, players: { some: { userId: 'me' } } },
    }));
  });

  it('ハンドが無ければ null', async () => {
    findMany.mockResolvedValue([] as never);
    expect(await loadPrivateStats('me')).toBeNull();
  });

  it('ハンド数・収支・VPIP/PFR を集計する', async () => {
    findMany.mockResolvedValue([hand(3), hand(3)] as never);
    const data = await loadPrivateStats('me');
    expect(data?.stats.handsPlayed).toBe(2);
    expect(data?.stats.totalProfit).toBe(6);
    expect(data?.stats.vpip).toBe(100);
    expect(data?.stats.pfr).toBe(100);
  });

  it('同じハンドから卓内 HUD の項目も集計する', async () => {
    findMany.mockResolvedValue([hand(3), hand(3)] as never);
    const data = await loadPrivateStats('me');
    expect(data?.hud.hands).toBe(2);
    expect(data?.hud.vpip).toEqual({ n: 2, d: 2 });
    expect(data?.hud.pfr).toEqual({ n: 2, d: 2 });
  });

  it('TTL 内は DB を読み直さない', async () => {
    findMany.mockResolvedValue([hand(3)] as never);
    await loadPrivateStats('me', 0);
    await loadPrivateStats('me', 30_000);
    expect(findMany).toHaveBeenCalledTimes(1);
    await loadPrivateStats('me', 61_000);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
