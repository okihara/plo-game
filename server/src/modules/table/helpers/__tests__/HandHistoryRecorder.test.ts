// ショーダウンで負けたプレイヤーの役名も履歴とスタッツに残す
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../../../config/database.js';
import { HandHistoryRecorder } from '../HandHistoryRecorder.js';
import type { Card, GameState } from '../../../../shared/logic/types.js';
import type { SeatInfo } from '../../types.js';

vi.mock('../../../../config/database.js', () => ({
  prisma: {
    handHistory: { create: vi.fn().mockResolvedValue({ id: 'h', players: [] }) },
    tournamentStatsCache: { upsert: vi.fn().mockResolvedValue({}) },
  },
}));
vi.mock('../evWorkerPool.js', () => ({ evWorkerPool: { enqueue: vi.fn() } }));
vi.mock('../../../badges/badgeService.js', () => ({
  checkHandCountBadges: vi.fn().mockResolvedValue(undefined),
  checkBadBeatBadges: vi.fn().mockResolvedValue(undefined),
}));

const cards = (s: string) => s.split(' ').map(c => ({ rank: c[0], suit: c[1] }) as Card);
const seats = [{ odId: 'W', odName: 'W' }, { odId: 'L', odName: 'L' }, { odId: 'F', odName: 'F' }] as SeatInfo[];

// 席0 が AA でスリーカード、席1 が KQ でツーペアの負け、席2 はフォールド
function showdownState(variant: 'plo' | 'plo5' | 'plo6', holeCount: number): GameState {
  const player = (hole: string, folded = false) => ({ chips: 100, totalBetThisRound: 0, folded, holeCards: cards(hole).slice(0, holeCount) });
  return {
    variant,
    players: [player('As Ad 3c 4h 5c 6h'), player('Kd Qs 3h 4s 5h 6s'), player('Jc Tc 9c 8c 7c 7s', true)],
    communityCards: cards('Ah Kc Qd 2s 7h'),
    handHistory: [
      { playerId: 2, action: 'fold', amount: 0, street: 'preflop' },
      { playerId: 0, action: 'check', amount: 0, street: 'flop' },
      { playerId: 1, action: 'check', amount: 0, street: 'flop' },
    ],
    winners: [{ playerId: 0, amount: 100, handName: 'スリーカード' }],
    dealerPosition: 0, smallBlind: 1, bigBlind: 2, pot: 100, rake: 0,
  } as unknown as GameState;
}

describe('HandHistoryRecorder の役名保存', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([['plo', 4], ['plo5', 5], ['plo6', 6]] as const)('%s: 負けた人の役名を保存し、ショーダウン参加として数える', async (variant, holeCount) => {
    const recorder = new HandHistoryRecorder({ tournamentId: 't' });
    const state = showdownState(variant, holeCount);
    recorder.recordHandStart(seats, state, '1/2');
    await recorder.recordHandComplete('table', state, seats);

    const records = (vi.mocked(prisma.handHistory.create).mock.calls[0][0].data.players as { create: { seatPosition: number; finalHand: string | null }[] }).create;
    expect(records[0].finalHand).toBe('スリーカード');
    expect(records[1].finalHand).toContain('ツーペア');
    expect(records[2].finalHand).toBeNull();

    const loser = vi.mocked(prisma.tournamentStatsCache.upsert).mock.calls.map(c => c[0]).find(a => a.where.userId === 'L')!;
    expect(loser.update.wtsdCount).toEqual({ increment: 1 });
  });
});
