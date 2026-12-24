import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server } from 'socket.io';
import { TournamentManager } from '../TournamentManager.js';
import { TournamentConfig, BlindLevel } from '../types.js';
import { prisma } from '../../../config/database.js';

// ============================================
// モック設定
// ============================================

vi.mock('../../../config/database.js', () => ({
  prisma: {
    handHistory: {
      create: vi.fn().mockResolvedValue({ id: 'test-hand-id' }),
    },
    $transaction: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../maintenance/MaintenanceService.js', () => ({
  maintenanceService: {
    isMaintenanceActive: vi.fn().mockReturnValue(false),
  },
}));

vi.mock('../../stats/updateStatsIncremental.js', () => ({
  updatePlayerStats: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../shared/logic/equityCalculator.js', () => ({
  calculateAllInEVProfits: vi.fn().mockReturnValue(new Map()),
}));

// ============================================
// ヘルパー
// ============================================

const testBlindSchedule: BlindLevel[] = [
  { level: 1, smallBlind: 1, bigBlind: 2, ante: 0, durationMinutes: 5 },
];

function createTestConfig(id: string): TournamentConfig {
  return {
    id,
    name: `Tournament ${id}`,
    buyIn: 100,
    startingChips: 1500,
    minPlayers: 2,
    maxPlayers: 18,
    playersPerTable: 6,
    blindSchedule: testBlindSchedule,
    registrationLevels: 2,
    payoutPercentage: [],
    startCondition: 'manual',
    allowReentry: false,
    maxReentries: 0,
    reentryDeadlineLevel: 4,
    gameVariant: 'plo',
  };
}

function createMockIO(): Server {
  const roomEmit = vi.fn();
  return {
    to: vi.fn().mockReturnValue({ emit: roomEmit }),
    emit: vi.fn(),
  } as unknown as Server;
}

// ============================================
// テスト
// ============================================

describe('TournamentManager', () => {
  let io: Server;
  let manager: TournamentManager;

  beforeEach(() => {
    vi.useFakeTimers();
    io = createMockIO();
    manager = new TournamentManager(io);
  });

  afterEach(() => {
    manager.destroy();
    vi.useRealTimers();
  });

  it('トーナメントを作成できる', () => {
    const tournament = manager.createTournament(createTestConfig('t1'));
    expect(tournament).toBeDefined();
    expect(manager.getTournament('t1')).toBe(tournament);
  });

  it('存在しないトーナメントはundefinedを返す', () => {
    expect(manager.getTournament('nonexistent')).toBeUndefined();
  });

  it('プレイヤーのトーナメント関連付けを管理できる', () => {
    manager.setPlayerTournament('p1', 't1');
    expect(manager.getPlayerTournament('p1')).toBe('t1');

    manager.removePlayerFromTracking('p1');
    expect(manager.getPlayerTournament('p1')).toBeUndefined();
  });

  describe('isPlayerSeatedInTournament', () => {
    function createMockSocket(): any {
      return { id: 's1', connected: true, emit: vi.fn(), join: vi.fn(), leave: vi.fn(), on: vi.fn() };
    }

    it('トラッキングされていなければ false', () => {
      expect(manager.isPlayerSeatedInTournament('unknown')).toBe(false);
    });

    it('トラッキングされていてもトーナメントが存在しなければ false', () => {
      manager.setPlayerTournament('p1', 'gone');
      expect(manager.isPlayerSeatedInTournament('p1')).toBe(false);
    });

    it('プレイ中のプレイヤーは true', () => {
      const tournament = manager.createTournament(createTestConfig('t1'));
      tournament.start();
      tournament.enterPlayer('p1', 'Player 1', createMockSocket());
      manager.setPlayerTournament('p1', 't1');

      expect(manager.isPlayerSeatedInTournament('p1')).toBe(true);
    });

    it('バスト（eliminated）したプレイヤーは false（リング戦に参加できる）', () => {
      const tournament = manager.createTournament(createTestConfig('t1'));
      tournament.start();
      tournament.enterPlayer('p1', 'Player 1', createMockSocket());
      manager.setPlayerTournament('p1', 't1');

      // バストをシミュレート（トラッキングは完了時までクリアされない）
      tournament.getPlayer('p1')!.status = 'eliminated';

      expect(manager.isPlayerSeatedInTournament('p1')).toBe(false);
      expect(manager.getPlayerTournament('p1')).toBe('t1'); // トラッキング自体は残る
    });
  });

  describe('getActiveTournaments', () => {
    it('完了・キャンセル以外のトーナメントを返す', () => {
      manager.createTournament(createTestConfig('t1'));
      manager.createTournament(createTestConfig('t2'));

      const active = manager.getActiveTournaments();
      expect(active).toHaveLength(2);
    });

    it('キャンセルされたトーナメントは含まない', () => {
      const t1 = manager.createTournament(createTestConfig('t1'));
      manager.createTournament(createTestConfig('t2'));

      t1.cancel();
      const active = manager.getActiveTournaments();
      expect(active).toHaveLength(1);
      expect(active[0].id).toBe('t2');
    });
  });

  describe('cleanupCompleted (#12)', () => {
    it('完了・キャンセル済みトーナメントをメモリから削除する', () => {
      manager.createTournament(createTestConfig('t1'));
      const t2 = manager.createTournament(createTestConfig('t2'));
      t2.cancel();

      expect(manager.getAllTournaments()).toHaveLength(2);

      manager.cleanupCompleted();

      expect(manager.getAllTournaments()).toHaveLength(1);
      expect(manager.getTournament('t1')).toBeDefined();
      expect(manager.getTournament('t2')).toBeUndefined();
    });

    it('進行中のトーナメントは削除しない', () => {
      manager.createTournament(createTestConfig('t1'));
      manager.cleanupCompleted();
      expect(manager.getAllTournaments()).toHaveLength(1);
    });
  });

  describe('onTournamentComplete コールバック', () => {
    it('トーナメント完了時にプレイヤートラッキングがクリアされる', () => {
      const tournament = manager.createTournament(createTestConfig('t1'));
      manager.setPlayerTournament('p1', 't1');
      manager.setPlayerTournament('p2', 't1');
      manager.setPlayerTournament('p3', 't2'); // 別トーナメント

      // onTournamentCompleteを手動で呼ぶ（結果データ付き）
      tournament.onTournamentComplete?.('t1', []);

      expect(manager.getPlayerTournament('p1')).toBeUndefined();
      expect(manager.getPlayerTournament('p2')).toBeUndefined();
      expect(manager.getPlayerTournament('p3')).toBe('t2'); // 他は影響なし
    });

    it('全員の結果を一括保存し、入賞者にだけ賞金を支払う', async () => {
      const tx = {
        tournamentResult: { createMany: vi.fn() },
        bankroll: { update: vi.fn() },
        transaction: { createMany: vi.fn() },
        tournament: { update: vi.fn() },
      };
      vi.mocked(prisma.$transaction).mockImplementationOnce(async (fn: any) => fn(tx));
      const tournament = manager.createTournament(createTestConfig('t1'));

      tournament.onTournamentComplete?.('t1', [
        { odId: 'p1', name: 'P1', position: 1, prize: 200, reentries: 1, avatarUrl: null },
        { odId: 'p2', name: 'P2', position: 2, prize: 0, reentries: 0, avatarUrl: null },
      ]);
      await vi.waitFor(() => expect(tx.tournament.update).toHaveBeenCalled());

      expect(tx.tournamentResult.createMany).toHaveBeenCalledWith({
        data: [
          { tournamentId: 't1', userId: 'p1', position: 1, prize: 200, reentries: 1 },
          { tournamentId: 't1', userId: 'p2', position: 2, prize: 0, reentries: 0 },
        ],
      });
      expect(tx.bankroll.update).toHaveBeenCalledTimes(1);
      expect(tx.bankroll.update).toHaveBeenCalledWith({
        where: { userId: 'p1' },
        data: { balance: { increment: 200 } },
      });
      expect(tx.transaction.createMany).toHaveBeenCalledWith({
        data: [{ userId: 'p1', type: 'TOURNAMENT_PRIZE', amount: 200 }],
      });
    });
  });
});
