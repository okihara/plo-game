import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Server, Socket } from 'socket.io';
import { TournamentInstance } from '../TournamentInstance.js';
import { TournamentConfig, BlindLevel } from '../types.js';

// ============================================
// モック設定（TableInstance と同じ依存）
// ============================================

vi.mock('../../../config/database.js', () => ({
  prisma: {
    handHistory: {
      create: vi.fn().mockResolvedValue({ id: 'test-hand-id' }),
    },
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
// テストヘルパー
// ============================================

const testBlindSchedule: BlindLevel[] = [
  { level: 1, smallBlind: 1, bigBlind: 2, ante: 0, durationMinutes: 5 },
  { level: 2, smallBlind: 2, bigBlind: 4, ante: 0, durationMinutes: 5 },
  { level: 3, smallBlind: 3, bigBlind: 6, ante: 0, durationMinutes: 5 },
];

function createTestConfig(overrides?: Partial<TournamentConfig>): TournamentConfig {
  return {
    id: 'test-tournament',
    name: 'Test Tournament',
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
    ...overrides,
  };
}

let socketCounter = 0;

function createMockIO(): Server {
  const roomEmit = vi.fn();
  const io = {
    to: vi.fn().mockReturnValue({ emit: roomEmit }),
    emit: vi.fn(),
  } as unknown as Server;
  return io;
}

function createMockSocket(id?: string): Socket {
  const socket = {
    id: id ?? `sock_${socketCounter++}`,
    connected: true,
    emit: vi.fn(),
    join: vi.fn(),
    leave: vi.fn(),
    on: vi.fn(),
  } as unknown as Socket;
  return socket;
}

/**
 * トーナメントを開始してからN人のプレイヤーを参加させるヘルパー。
 * 事前登録は廃止されたため、start() → enterPlayer() の順で呼ぶ。
 */
function startAndEnterNPlayers(
  tournament: TournamentInstance,
  n: number
): { odIds: string[]; sockets: Socket[] } {
  tournament.start();
  const odIds: string[] = [];
  const sockets: Socket[] = [];
  for (let i = 0; i < n; i++) {
    const odId = `player_${i}`;
    const socket = createMockSocket();
    tournament.enterPlayer(odId, `Player ${i}`, socket);
    odIds.push(odId);
    sockets.push(socket);
  }
  return { odIds, sockets };
}

/**
 * コールバック経由でバスト→ハンド完了をシミュレートするヘルパー。
 * TournamentInstance の private メソッド (onPlayerBusted / onHandSettled) を
 * テストから直接呼び出すことで、TableInstance を介さずにコアロジックを検証する。
 */
function simulateBust(
  tournament: TournamentInstance,
  odId: string,
  chipsAtHandStart: number
): void {
  const player = tournament.getPlayer(odId);
  const socket = player?.socket ?? null;
  (tournament as any).onPlayerBusted(odId, 0, socket, chipsAtHandStart);
}

function simulateHandSettled(
  tournament: TournamentInstance,
  seatChips: { odId: string; seatIndex: number; chips: number }[]
): void {
  // 実際の finalizeHand では _isHandInProgress = false が先に設定される。
  // テストでは手動で全テーブルのハンド中フラグをクリアしてから onHandSettled を呼ぶ。
  const tables = (tournament as any).tables as Map<string, any>;
  for (const table of tables.values()) {
    table._isHandInProgress = false;
  }
  (tournament as any).onHandSettled(seatChips);
  if ((tournament as any).pendingBusts.length > 0) {
    (tournament as any).finalizeBustedPlayers();
  }
  (tournament as any).onHandPresentationComplete();
}

/**
 * 全テーブルのライブチップ読み取りを差し替えて、着席中プレイヤーのチップを固定する。
 * getStandings() はテーブル側のライブチップを優先して読むが、テストでは実際の
 * ハンドを進行させないため、その読み取り経路を直接制御する。
 *
 * getPlayerChips（手元の残り）と getPlayerTournamentChips（ポット内も含む総額）の
 * 両方を差し替える。両者の差はハンド中のみ生じるもので、ハンドを進めないテストでは
 * 同じ値になる。
 */
function setLiveChips(tournament: TournamentInstance, chipsByOdId: Record<string, number>): void {
  const tables = (tournament as any).tables as Map<string, any>;
  for (const table of tables.values()) {
    for (const method of ['getPlayerChips', 'getPlayerTournamentChips'] as const) {
      vi.spyOn(table, method).mockImplementation(
        (odId: unknown) => chipsByOdId[odId as string] ?? null
      );
    }
  }
}

// ============================================
// テスト
// ============================================

describe('TournamentInstance', () => {
  let io: Server;

  beforeEach(() => {
    vi.useFakeTimers();
    socketCounter = 0;
    io = createMockIO();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ============================================
  // A. 参加テスト
  // ============================================

  describe('参加', () => {
    it('running中にプレイヤーが参加できる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      tournament.start();
      const socket = createMockSocket();
      const result = tournament.enterPlayer('p1', 'Player 1', socket);

      expect(result.success).toBe(true);
      expect(tournament.getPlayerCount()).toBe(1);
      expect(tournament.getPrizePool()).toBe(100);
      expect(tournament.getPlayer('p1')?.status).toBe('playing');
      expect(tournament.getPlayer('p1')?.tableId).not.toBeNull();
    });

    it('開始時刻前は参加できない', () => {
      const futureTime = new Date(Date.now() + 60 * 60 * 1000); // 1時間後
      const tournament = new TournamentInstance(io, createTestConfig({ scheduledStartTime: futureTime }));
      const socket = createMockSocket();
      const result = tournament.enterPlayer('p1', 'Player 1', socket);

      expect(result.success).toBe(false);
      expect(result.error).toContain('まだ開始されていません');
    });

    it('同一プレイヤーの二重参加を防ぐ', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      tournament.start();
      const socket = createMockSocket();
      tournament.enterPlayer('p1', 'Player 1', socket);
      const result = tournament.enterPlayer('p1', 'Player 1', socket);

      expect(result.success).toBe(false);
      expect(result.error).toContain('プレイ中');
    });

    it('定員に達すると参加できない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ maxPlayers: 2 }));
      tournament.start();
      tournament.enterPlayer('p1', 'P1', createMockSocket());
      tournament.enterPlayer('p2', 'P2', createMockSocket());
      const result = tournament.enterPlayer('p3', 'P3', createMockSocket());

      expect(result.success).toBe(false);
      expect(result.error).toContain('定員');
    });

    it('レイト登録で新テーブルができた直後に即時バランス調整する', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));

      startAndEnterNPlayers(tournament, 6);

      const tablesBefore = (tournament as any).tables as Map<string, any>;
      for (const table of tablesBefore.values()) {
        table._isHandInProgress = false;
        table.gameState = null;
      }

      const result = tournament.enterPlayer('late_player', 'Late Player', createMockSocket());
      expect(result.success).toBe(true);

      const tablesAfter = (tournament as any).tables as Map<string, any>;
      const playerCounts = Array.from(tablesAfter.values())
        .map((table: any) => table.getPlayerCount())
        .sort((a, b) => a - b);

      expect(tournament.getTableCount()).toBe(2);
      expect(playerCounts).toEqual([2, 5]);
    });
  });

  // ============================================
  // B. トーナメント開始テスト
  // ============================================

  describe('開始', () => {
    it('開始するとrunning状態になる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const result = tournament.start();

      expect(result.success).toBe(true);
      expect(tournament.getStatus()).toBe('running');
    });

    it('既に開始済みのトーナメントは再開始できない', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      tournament.start();
      const result = tournament.start();

      expect(result.success).toBe(false);
    });

    it('開始後にプレイヤーが参加するとテーブルが作成される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 4);

      expect(tournament.getTableCount()).toBeGreaterThanOrEqual(1);

      // 全プレイヤーがplaying状態でテーブルに着席済み
      for (let i = 0; i < 4; i++) {
        const player = tournament.getPlayer(`player_${i}`);
        expect(player?.status).toBe('playing');
        expect(player?.tableId).not.toBeNull();
      }
    });

    it('既に開始済みのトーナメントは再開始できない', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      const result = tournament.start();
      expect(result.success).toBe(false);
    });
  });

  // ============================================
  // C. 切断/再接続テスト
  // ============================================

  describe('切断/再接続', () => {
    it('切断でプレイヤーがdisconnected状態になる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.handleDisconnect('player_0');
      const player = tournament.getPlayer('player_0');
      expect(player?.status).toBe('disconnected');
      expect(player?.socket).toBeNull();
    });

    it('再接続でplaying状態に復帰する', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.handleDisconnect('player_0');
      const newSocket = createMockSocket('new_sock');
      const result = tournament.handleReconnect('player_0', newSocket);

      expect(result).toBe(true);
      const player = tournament.getPlayer('player_0');
      expect(player?.status).toBe('playing');
      expect(player?.socket).toBe(newSocket);
    });

    it('再接続で切断タイマーがクリアされる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.handleDisconnect('player_0');
      const newSocket = createMockSocket('new_sock');
      tournament.handleReconnect('player_0', newSocket);

      vi.advanceTimersByTime(3 * 60 * 1000);
      const player = tournament.getPlayer('player_0');
      expect(player?.status).toBe('playing');
    });

    it('再接続でトーナメントルームに再参加する', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.handleDisconnect('player_0');
      const newSocket = createMockSocket('new_sock');
      tournament.handleReconnect('player_0', newSocket);

      expect(newSocket.join).toHaveBeenCalledWith(`tournament:test-tournament`);
    });

    it('再接続でtournament:stateが送信される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.handleDisconnect('player_0');
      const newSocket = createMockSocket('new_sock');
      tournament.handleReconnect('player_0', newSocket);

      expect(newSocket.emit).toHaveBeenCalledWith(
        'tournament:state',
        expect.objectContaining({ tournamentId: 'test-tournament' })
      );
    });

    it('eliminated プレイヤーは再接続できない', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { sockets } = startAndEnterNPlayers(tournament, 3);

      // コールバック経由でeliminatedにする
      simulateBust(tournament, 'player_0', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2500 },
      ]);

      const newSocket = createMockSocket();
      const result = tournament.handleReconnect('player_0', newSocket);
      expect(result).toBe(false);
    });
  });

  // ============================================
  // D. プレイヤーバスト・順位計算テスト
  // ============================================

  describe('バスト順位計算', () => {
    it('1人バスト: 正しい順位が付与される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { sockets } = startAndEnterNPlayers(tournament, 4);

      expect(tournament.getPlayersRemaining()).toBe(4);

      // player_3 がバスト（チップ300でハンド開始→バスト）
      simulateBust(tournament, 'player_3', 300);
      // ハンド完了（残り3人のチップ情報）
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
      ]);

      expect(tournament.getPlayersRemaining()).toBe(3);
      const busted = tournament.getPlayer('player_3');
      expect(busted?.status).toBe('eliminated');
      expect(busted?.finishPosition).toBe(4); // 4人中4位
    });

    it('連続バスト: 順位が正しくインクリメントされる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 4);

      // 1人目バスト: 4人→3人、順位4位
      simulateBust(tournament, 'player_3', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
      ]);

      expect(tournament.getPlayer('player_3')?.finishPosition).toBe(4);

      // 2人目バスト: 3人→2人、順位3位
      simulateBust(tournament, 'player_2', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 3000 },
      ]);

      expect(tournament.getPlayer('player_2')?.finishPosition).toBe(3);
    });

    it('同一ハンドで2人バスト: チップ多い方が上位', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 4);

      // 2人同時バスト: player_2(チップ500) と player_3(チップ300)
      simulateBust(tournament, 'player_2', 500);
      simulateBust(tournament, 'player_3', 300);

      // ハンド完了
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 3000 },
      ]);

      expect(tournament.getPlayersRemaining()).toBe(2);
      // player_2 はチップ多い（500）→ 3位
      expect(tournament.getPlayer('player_2')?.finishPosition).toBe(3);
      // player_3 はチップ少ない（300）→ 4位
      expect(tournament.getPlayer('player_3')?.finishPosition).toBe(4);
    });

    it('同一ハンドで同チップバスト: 同順位が付与される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 4);

      // 同チップ（400）で2人同時バスト
      simulateBust(tournament, 'player_2', 400);
      simulateBust(tournament, 'player_3', 400);

      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 3000 },
      ]);

      // 同チップなので同順位
      expect(tournament.getPlayer('player_2')?.finishPosition).toBe(3);
      expect(tournament.getPlayer('player_3')?.finishPosition).toBe(3);
    });

    it('onHandSettled が先に player.chips=0 にしてから onPlayerBusted が呼ばれても順位が正しく付く', () => {
      // TableInstance の実際のコールバック順序:
      //   1. onHandSettled(seatChips) → バスト者は chips=0 に同期
      //   2. onPlayerBusted(..., chipsAtHandStart) → pendingBusts に蓄積
      //   3. onBustsProcessed → finalizeBustedPlayers で順位確定
      // この順序で呼ばれても、引数で渡された chipsAtHandStart を使って
      // ハンド開始時チップの多い方が上位になることを検証する。
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 4);

      // 1. onHandSettled: バスト者の chips も 0 で上書きされる
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 3000 },
        { odId: 'player_2', seatIndex: 2, chips: 0 },
        { odId: 'player_3', seatIndex: 3, chips: 0 },
      ]);

      // 2. onPlayerBusted: この時点で player.chips は既に 0
      simulateBust(tournament, 'player_2', 500);
      simulateBust(tournament, 'player_3', 300);

      // 3. onBustsProcessed 相当
      (tournament as any).finalizeBustedPlayers();

      // chipsAtHandStart が異なるので別順位になる（player.chips を見ていたら両方同順位になる）
      expect(tournament.getPlayer('player_2')?.finishPosition).toBe(3);
      expect(tournament.getPlayer('player_3')?.finishPosition).toBe(4);
    });

    it('バスト通知が個人・全体に送信される（レイト登録中はposition=null）', () => {
      // registrationLevels: 2 (デフォルト) → level 1 なのでレイト登録中
      const tournament = new TournamentInstance(io, createTestConfig());
      const { sockets } = startAndEnterNPlayers(tournament, 3);

      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      // 個人通知 (tournament:eliminated) — レイト登録中はposition=null
      expect(sockets[2].emit).toHaveBeenCalledWith(
        'tournament:eliminated',
        expect.objectContaining({
          position: null,
          totalPlayers: 3,
        })
      );

      // 全体通知 (tournament:player_eliminated)
      const roomEmit = (io.to as ReturnType<typeof vi.fn>).mock.results[0]?.value?.emit;
      const eliminatedCalls = roomEmit.mock.calls.filter(
        (args: unknown[]) => args[0] === 'tournament:player_eliminated'
      );
      expect(eliminatedCalls.length).toBeGreaterThan(0);

      // 全体通知もposition=null
      const eliminatedData = eliminatedCalls[0][1] as { position: number | null };
      expect(eliminatedData.position).toBeNull();
    });

    it('レイト登録締切後のバスト通知はpositionが数値で送信される', () => {
      // registrationLevels: 1 → level 1 で登録可、level 2 以降は締切
      const tournament = new TournamentInstance(io, createTestConfig({ registrationLevels: 1 }));
      const { sockets } = startAndEnterNPlayers(tournament, 3);

      // 5分経過 → level 2 に進む（registrationLevels: 1 を超過）
      vi.advanceTimersByTime(5 * 60 * 1000);

      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      // 個人通知: 締切後なのでposition=3（数値）
      expect(sockets[2].emit).toHaveBeenCalledWith(
        'tournament:eliminated',
        expect.objectContaining({
          position: 3,
          totalPlayers: 3,
        })
      );

      // 全体通知も数値
      const roomEmit = (io.to as ReturnType<typeof vi.fn>).mock.results[0]?.value?.emit;
      const eliminatedCalls = roomEmit.mock.calls.filter(
        (args: unknown[]) => args[0] === 'tournament:player_eliminated'
      );
      expect(eliminatedCalls.length).toBeGreaterThan(0);
      const eliminatedData = eliminatedCalls[0][1] as { position: number | null };
      expect(eliminatedData.position).toBe(3);
    });

    it('席のソケットが古くても、トーナメント側の最新ソケットに脱落通知が届く', () => {
      // ハンド中に再接続するとテーブル席と TournamentPlayer でソケットが食い違いうる。
      // 片方にしか送らないとクライアントは結果画面へ遷移できず卓画面で固まる。
      const tournament = new TournamentInstance(io, createTestConfig({ registrationLevels: 1 }));
      const { sockets } = startAndEnterNPlayers(tournament, 3);
      vi.advanceTimersByTime(5 * 60 * 1000);

      const staleSocket = sockets[2];
      const freshSocket = createMockSocket();
      tournament.getPlayer('player_2')!.socket = freshSocket;

      // バスト時に席が持っていたのは古いソケット
      (tournament as any).onPlayerBusted('player_2', 0, staleSocket, 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      const expected = expect.objectContaining({ position: 3, totalPlayers: 3 });
      expect(freshSocket.emit).toHaveBeenCalledWith('tournament:eliminated', expected);
      expect(staleSocket.emit).toHaveBeenCalledWith('tournament:eliminated', expected);
    });

    it('getEliminationInfo: 脱落前は null、脱落後は結果情報、リエントリーで再び null', () => {
      const tournament = new TournamentInstance(
        io,
        createTestConfig({ registrationLevels: 1, allowReentry: true, maxReentries: 1 })
      );
      const { sockets } = startAndEnterNPlayers(tournament, 3);
      vi.advanceTimersByTime(5 * 60 * 1000);

      expect(tournament.getEliminationInfo('player_2')).toBeNull();

      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      expect(tournament.getEliminationInfo('player_2')).toEqual({
        position: 3,
        totalPlayers: 3,
        prizeAmount: tournament.getPrizeForPosition(3),
      });

      // リエントリーすると再びプレイ中 → 結果情報は返さない
      tournament.enterPlayer('player_2', 'Player 2', sockets[2]);
      expect(tournament.getEliminationInfo('player_2')).toBeNull();
    });

    it('レイト登録中の内部finishPositionは正しく保持される', () => {
      // レイト登録中でも内部順位は計算・保持される（トーナメント完了時に使うため）
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      // 通知ではnullだが、内部のfinishPositionは正しい値を保持
      expect(tournament.getPlayer('player_2')?.finishPosition).toBe(3);
    });

    it('レイト登録境界: 締切レベルちょうどではまだ登録中', () => {
      // registrationLevels: 2 → level 2 まで登録可能
      const tournament = new TournamentInstance(io, createTestConfig({ registrationLevels: 2 }));
      const { sockets } = startAndEnterNPlayers(tournament, 3);

      // 5分経過 → level 2（registrationLevels: 2 以内 → まだ登録中）
      vi.advanceTimersByTime(5 * 60 * 1000);

      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      expect(sockets[2].emit).toHaveBeenCalledWith(
        'tournament:eliminated',
        expect.objectContaining({ position: null })
      );
    });

    it('レイト登録境界: 締切レベルを1超えるとpositionが送信される', () => {
      // registrationLevels: 2 → level 3 で締切後
      const tournament = new TournamentInstance(io, createTestConfig({ registrationLevels: 2 }));
      const { sockets } = startAndEnterNPlayers(tournament, 3);

      // 10分経過 → level 3（registrationLevels: 2 を超過）
      vi.advanceTimersByTime(10 * 60 * 1000);

      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      expect(sockets[2].emit).toHaveBeenCalledWith(
        'tournament:eliminated',
        expect.objectContaining({ position: 3 })
      );
    });

    it('onHandSettled でプレイヤーチップが同期される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      // バストなしでハンド完了
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2000 },
        { odId: 'player_1', seatIndex: 1, chips: 1000 },
        { odId: 'player_2', seatIndex: 2, chips: 1500 },
      ]);

      expect(tournament.getPlayer('player_0')?.chips).toBe(2000);
      expect(tournament.getPlayer('player_1')?.chips).toBe(1000);
      expect(tournament.getPlayer('player_2')?.chips).toBe(1500);
    });
  });

  // ============================================
  // E. フェーズ遷移テスト
  // ============================================

  describe('フェーズ遷移', () => {
    it('残り1人でトーナメント完了 (completed)', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const onComplete = vi.fn();
      tournament.onTournamentComplete = onComplete;
      startAndEnterNPlayers(tournament, 3);

      // 2人バスト → 残り1人
      simulateBust(tournament, 'player_1', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_2', seatIndex: 2, chips: 1500 },
      ]);

      simulateBust(tournament, 'player_2', 1500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 4500 },
      ]);

      expect(tournament.getStatus()).toBe('completed');
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    it('残り2人でheads_upに遷移', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      // 1人バスト → 残り2人
      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      expect(tournament.getStatus()).toBe('heads_up');
    });

    it('残りプレイヤーが多い場合はrunningのまま', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 5);

      // 1人バスト → 残り4人（playersPerTable=6 なのでfinal_tableにはならない）
      simulateBust(tournament, 'player_4', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 1500 },
        { odId: 'player_3', seatIndex: 3, chips: 2000 },
      ]);

      expect(tournament.getStatus()).toBe('running');
    });

    it('多テーブルで残りプレイヤーがplayersPerTable以下になるとfinal_tableへ遷移', () => {
      // 10人 → 2テーブル（5+5）
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      expect(tournament.getTableCount()).toBe(2);

      // レイト登録締切後（registrationLevels=2 を超えるためlevel 3へ）
      vi.advanceTimersByTime(10 * 60 * 1000);

      // 4人バスト → 残り6人 → playersPerTable(6)以下でfinal_table形成
      simulateBust(tournament, 'player_6', 300);
      simulateBust(tournament, 'player_7', 300);
      simulateBust(tournament, 'player_8', 300);
      simulateBust(tournament, 'player_9', 300);

      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2500 },
        { odId: 'player_3', seatIndex: 3, chips: 3500 },
        { odId: 'player_4', seatIndex: 4, chips: 2000 },
        { odId: 'player_5', seatIndex: 5, chips: 2000 },
      ]);

      expect(tournament.getStatus()).toBe('final_table');
    });
  });

  // ============================================
  // F. トーナメント完了テスト
  // ============================================

  describe('トーナメント完了', () => {
    it('優勝者に1位が割り当てられる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const onComplete = vi.fn();
      tournament.onTournamentComplete = onComplete;
      startAndEnterNPlayers(tournament, 3);

      // player_1 バスト（3位）
      simulateBust(tournament, 'player_1', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_2', seatIndex: 2, chips: 1500 },
      ]);

      // player_2 バスト（2位）→ player_0 が優勝
      simulateBust(tournament, 'player_2', 1500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 4500 },
      ]);

      expect(tournament.getStatus()).toBe('completed');
      expect(tournament.getPlayer('player_0')?.finishPosition).toBe(1);
      expect(tournament.getPlayer('player_1')?.finishPosition).toBe(3);
      expect(tournament.getPlayer('player_2')?.finishPosition).toBe(2);
    });

    it('onTournamentComplete に結果配列が渡される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const onComplete = vi.fn();
      tournament.onTournamentComplete = onComplete;
      startAndEnterNPlayers(tournament, 2);

      simulateBust(tournament, 'player_1', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
      ]);

      expect(onComplete).toHaveBeenCalledWith(
        'test-tournament',
        expect.arrayContaining([
          expect.objectContaining({ odId: 'player_0', position: 1 }),
          expect.objectContaining({ odId: 'player_1', position: 2 }),
        ])
      );
    });

    it('完了時にtournament:completedイベントが送信される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 2);

      simulateBust(tournament, 'player_1', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
      ]);

      const roomEmit = (io.to as ReturnType<typeof vi.fn>).mock.results[0]?.value?.emit;
      const completedCalls = roomEmit.mock.calls.filter(
        (args: unknown[]) => args[0] === 'tournament:completed'
      );
      expect(completedCalls.length).toBeGreaterThan(0);
      expect(completedCalls[0][1]).toEqual(expect.objectContaining({
        totalPlayers: 2,
        prizePool: 200,
      }));
    });

    it('完了後にテーブルがクリアされる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 2);

      expect(tournament.getTableCount()).toBeGreaterThan(0);

      simulateBust(tournament, 'player_1', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
      ]);

      expect(tournament.getTableCount()).toBe(0);
    });

    it('完了後に未着席の登録者が入っても running に戻らない', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 2);

      simulateBust(tournament, 'player_1', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
      ]);
      expect(tournament.getStatus()).toBe('completed');

      const result = tournament.enterPlayer('late_player', 'Late Player', createMockSocket());

      expect(result.success).toBe(false);
      expect(tournament.getStatus()).toBe('completed');
      expect(tournament.start().success).toBe(false);
      expect(tournament.getStatus()).toBe('completed');
    });
  });

  // ============================================
  // G. ファイナルテーブル形成テスト
  // ============================================

  describe('ファイナルテーブル形成', () => {
    it('テーブルが1つのみの場合はテーブル移動しない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ playersPerTable: 6 }));
      startAndEnterNPlayers(tournament, 4);

      expect(tournament.getTableCount()).toBe(1);
      expect(tournament.getStatus()).toBe('running');
    });

    it('多テーブルで開始される', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      expect(tournament.getTableCount()).toBe(2);
    });

    it('ファイナルテーブル形成後は1テーブルになる', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      // レイト登録締切後にバストでFT形成
      vi.advanceTimersByTime(10 * 60 * 1000);

      // 4人バスト → 残り6人
      for (let i = 6; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }

      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2500 },
        { odId: 'player_3', seatIndex: 3, chips: 3500 },
        { odId: 'player_4', seatIndex: 4, chips: 2000 },
        { odId: 'player_5', seatIndex: 5, chips: 2000 },
      ]);

      expect(tournament.getTableCount()).toBe(1);
      expect(tournament.getStatus()).toBe('final_table');

      // 全残りプレイヤーが同じテーブルにいる
      const tableIds = new Set<string>();
      for (let i = 0; i < 6; i++) {
        const player = tournament.getPlayer(`player_${i}`);
        if (player?.tableId) tableIds.add(player.tableId);
      }
      expect(tableIds.size).toBe(1);
    });

    it('ファイナルテーブル通知が送信される', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      // レイト登録締切後にバストでFT形成
      vi.advanceTimersByTime(10 * 60 * 1000);

      for (let i = 6; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }

      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2500 },
        { odId: 'player_3', seatIndex: 3, chips: 3500 },
        { odId: 'player_4', seatIndex: 4, chips: 2000 },
        { odId: 'player_5', seatIndex: 5, chips: 2000 },
      ]);

      const roomEmit = (io.to as ReturnType<typeof vi.fn>).mock.results[0]?.value?.emit;
      const ftCalls = roomEmit.mock.calls.filter(
        (args: unknown[]) => args[0] === 'tournament:final_table'
      );
      expect(ftCalls.length).toBeGreaterThan(0);
    });

    it('レイト登録中はFT形成されず、締切後のレベル変更で形成される', () => {
      // registrationLevels: 2 → level 1,2 中はFT形成しない
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
        registrationLevels: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      expect(tournament.getTableCount()).toBe(2);

      // レイト登録中(level 1)に4人バスト → 残り6人だがFT形成しない
      for (let i = 6; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
        { odId: 'player_3', seatIndex: 3, chips: 2000 },
        { odId: 'player_4', seatIndex: 4, chips: 2000 },
        { odId: 'player_5', seatIndex: 5, chips: 2000 },
      ]);

      // レイト登録中なのでFT形成されない
      expect(tournament.getStatus()).toBe('running');
      expect(tournament.getTableCount()).toBe(2);

      // 10分経過 → level 3（registrationLevels: 2 を超過、レイト締切後）
      vi.advanceTimersByTime(10 * 60 * 1000);
      // 何らかのトリガーでblindScheduler.tickが呼ばれる必要がある
      // 実運用ではonHandSettled経由で発火するため、ハンド完了を再現
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2000 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
        { odId: 'player_3', seatIndex: 3, chips: 2000 },
        { odId: 'player_4', seatIndex: 4, chips: 2000 },
        { odId: 'player_5', seatIndex: 5, chips: 2000 },
      ]);

      // レイト締切後はFT形成される
      expect(tournament.getStatus()).toBe('final_table');
      expect(tournament.getTableCount()).toBe(1);
    });
  });

  describe('FT は 7 人から（席数可変のバリアントのみ）', () => {
    /** 10人2卓で開始し、レイト締切後に指定人数までバストさせる */
    function bustDownTo(tournament: TournamentInstance, remaining: number): void {
      startAndEnterNPlayers(tournament, 10);
      expect(tournament.getTableCount()).toBe(2);
      vi.advanceTimersByTime(10 * 60 * 1000);
      for (let i = remaining; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }
      simulateHandSettled(
        tournament,
        Array.from({ length: remaining }, (_, i) => ({ odId: `player_${i}`, seatIndex: i, chips: 2000 }))
      );
    }

    it('PLO は残り7人で 9 席の FT 1卓にまとまる', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ minPlayers: 2 }));
      bustDownTo(tournament, 7);

      expect(tournament.getStatus()).toBe('final_table');
      expect(tournament.getTableCount()).toBe(1);
      const table = Array.from(((tournament as any).tables as Map<string, any>).values())[0];
      expect(table.maxPlayers).toBe(9);
      expect(table.getPlayerCount()).toBe(7);
    });

    it('PLO は残り8人ではまだ FT にならない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ minPlayers: 2 }));
      bustDownTo(tournament, 8);

      expect(tournament.getStatus()).toBe('running');
      expect(tournament.getTableCount()).toBe(2);
    });

    it('FT 形成待ちの間は、ハンドを終えた卓で次のハンドを始めず、最後の卓が終わったら FT を作る', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ minPlayers: 2 }));
      startAndEnterNPlayers(tournament, 10);
      vi.advanceTimersByTime(10 * 60 * 1000);

      const [tableA, tableB] = Array.from(((tournament as any).tables as Map<string, any>).values());
      // A はハンド中、B はハンドを終えた状態で 3 人バスト → 残り 7 人
      for (const t of [tableA, tableB]) t._isHandInProgress = false;
      tableA._isHandInProgress = true;
      for (let i = 7; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }
      (tournament as any).finalizeBustedPlayers();

      // A がハンド中なので FT 形成は延期される
      expect((tournament as any).pendingFinalTable).toBe(true);
      expect(tournament.getTableCount()).toBe(2);

      // 延期中、B は次のハンドを始めない
      tableB.triggerMaybeStartHand();
      expect(tableB.isHandInProgress).toBe(false);

      // A のハンドが終わると FT が形成される
      tableA._isHandInProgress = false;
      (tournament as any).onHandPresentationComplete();
      expect(tournament.getStatus()).toBe('final_table');
      expect(tournament.getTableCount()).toBe(1);
      expect((tournament as any).pendingFinalTable).toBe(false);
    });

    it('FT を作るとき、元の卓でバスト処理待ち（チップ 0）の人は移さず、元の卓のバスト処理に任せる', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ minPlayers: 2 }));
      startAndEnterNPlayers(tournament, 10);
      vi.advanceTimersByTime(10 * 60 * 1000);
      for (let i = 7; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }
      // player_6 は元の卓でチップ 0 になったが、まだバスト処理されていない
      const oldTableId = tournament.getPlayer('player_6')!.tableId!;
      const oldTable = ((tournament as any).tables as Map<string, any>).get(oldTableId);
      const realGetChips = oldTable.getPlayerChips.bind(oldTable);
      vi.spyOn(oldTable, 'getPlayerChips').mockImplementation(
        (odId: unknown) => (odId === 'player_6' ? 0 : realGetChips(odId))
      );
      // 卓をまたいだ処理順を再現するため、バスト確定前に直接 FT を作る
      for (const t of ((tournament as any).tables as Map<string, any>).values()) t._isHandInProgress = false;
      (tournament as any).formFinalTable();

      expect(tournament.getTableCount()).toBe(1);
      const finalTable = Array.from(((tournament as any).tables as Map<string, any>).values())[0];
      expect(finalTable.getPlayerChips('player_6')).toBeNull();
      expect(finalTable.getPlayerCount()).toBe(6);
      // 元の卓には残っており、元の卓のバスト処理で飛べる
      expect(realGetChips('player_6')).not.toBeNull();
    });

    it('DBBP も残り7人で 9 席の FT 1卓にまとまる', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        minPlayers: 2,
        gameVariant: 'plo_double_board_bomb',
      }));
      bustDownTo(tournament, 7);

      expect(tournament.getStatus()).toBe('final_table');
      expect(tournament.getTableCount()).toBe(1);
      const table = Array.from(((tournament as any).tables as Map<string, any>).values())[0];
      expect(table.maxPlayers).toBe(9);
      expect(table.getPlayerCount()).toBe(7);
    });

    it('席数固定のバリアント（Omaha Hi-Lo）は残り7人では FT にならず、6人で 6 席の FT になる', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        minPlayers: 2,
        gameVariant: 'omaha_hilo',
      }));
      bustDownTo(tournament, 7);
      expect(tournament.getStatus()).toBe('running');
      expect(tournament.getTableCount()).toBe(2);

      simulateBust(tournament, 'player_6', 300);
      simulateHandSettled(
        tournament,
        Array.from({ length: 6 }, (_, i) => ({ odId: `player_${i}`, seatIndex: i, chips: 2000 }))
      );

      expect(tournament.getStatus()).toBe('final_table');
      expect(tournament.getTableCount()).toBe(1);
      const table = Array.from(((tournament as any).tables as Map<string, any>).values())[0];
      expect(table.maxPlayers).toBe(6);
    });
  });

  // ============================================
  // G-2. ヘッズアップでのハンド開始テスト
  // ============================================

  describe('ヘッズアップでのハンド開始', () => {
    it('ヘッズアップ（残り2人）でminPlayersToStartが2に設定される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      // 1人バスト → 残り2人 → heads_up
      simulateBust(tournament, 'player_2', 300);
      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 2500 },
        { odId: 'player_1', seatIndex: 1, chips: 2000 },
      ]);

      expect(tournament.getStatus()).toBe('heads_up');

      // テーブルのminPlayersToStartが2に設定されている
      const tables = (tournament as any).tables as Map<string, any>;
      const table = tables.values().next().value;
      expect(table._minPlayersToStart).toBe(2);
    });

    it('多テーブルからヘッズアップ: ファイナルテーブル形成時にminPlayersToStartが2に設定される', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      expect(tournament.getTableCount()).toBe(2);

      // レイト登録締切後にバストを進める
      vi.advanceTimersByTime(10 * 60 * 1000);

      // 8人バスト → 残り2人
      for (let i = 2; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }

      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 8000 },
        { odId: 'player_1', seatIndex: 1, chips: 7000 },
      ]);

      expect(tournament.getTableCount()).toBe(1);

      const tables = (tournament as any).tables as Map<string, any>;
      const table = tables.values().next().value;
      expect(table._minPlayersToStart).toBe(2);
    });

    it('3人以上残りの場合はminPlayersToStartが変更されない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 10);

      // レイト登録締切後にバストでFT形成
      vi.advanceTimersByTime(10 * 60 * 1000);

      // 5人バスト → 残り5人 → final_table
      for (let i = 5; i < 10; i++) {
        simulateBust(tournament, `player_${i}`, 300);
      }

      simulateHandSettled(tournament, [
        { odId: 'player_0', seatIndex: 0, chips: 3000 },
        { odId: 'player_1', seatIndex: 1, chips: 3000 },
        { odId: 'player_2', seatIndex: 2, chips: 3000 },
        { odId: 'player_3', seatIndex: 3, chips: 3000 },
        { odId: 'player_4', seatIndex: 4, chips: 3000 },
      ]);

      expect(tournament.getStatus()).toBe('final_table');

      const tables = (tournament as any).tables as Map<string, any>;
      const table = tables.values().next().value;
      expect(table._minPlayersToStart).toBeNull();
    });
  });

  // ============================================
  // G-3. 切断中プレイヤーのテーブルバランシング
  // ============================================

  describe('切断中プレイヤーのテーブルバランシング', () => {
    it('切断中のプレイヤーもmovePlayerで移動される', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
      }));
      startAndEnterNPlayers(tournament, 8);

      expect(tournament.getTableCount()).toBe(2);

      const tables = (tournament as any).tables as Map<string, any>;
      const tablePlayerMap = (tournament as any).tablePlayerMap as Map<string, Set<string>>;
      const tableEntries = Array.from(tables.entries()) as [string, any][];

      // テーブルAとBを取得
      const [tableAId] = tableEntries[0];
      const [tableBId] = tableEntries[1];
      const tableAPlayers = Array.from(tablePlayerMap.get(tableAId) ?? []);

      // テーブルAのプレイヤーを1人選んで切断する
      const disconnectedPlayer = tableAPlayers[0];
      tournament.handleDisconnect(disconnectedPlayer);

      const player = tournament.getPlayer(disconnectedPlayer);
      expect(player?.socket).toBeNull();
      expect(player?.status).toBe('disconnected');
      expect(player?.tableId).toBe(tableAId);

      // movePlayer を直接呼び出して切断中プレイヤーの移動をテスト
      const movePlayer = (tournament as any).movePlayer.bind(tournament);
      movePlayer(disconnectedPlayer, tableAId, tableBId);

      // 切断中プレイヤーがテーブルBに移動していることを確認
      const movedPlayer = tournament.getPlayer(disconnectedPlayer);
      expect(movedPlayer?.tableId).toBe(tableBId);
    });
  });

  // ============================================
  // G-4. テーブル移動のエッジケース
  // ============================================

  describe('テーブル移動のエッジケース', () => {
    /**
     * ヘルパー: 2テーブルトーナメントを作成し、テーブル情報を返す
     */
    function setup2Tables(
      ioRef: Server,
      playerCount = 8,
      configOverrides: Partial<TournamentConfig> = {}
    ) {
      const tournament = new TournamentInstance(ioRef, createTestConfig({
        playersPerTable: 6,
        minPlayers: 2,
        ...configOverrides,
      }));
      const { odIds, sockets } = startAndEnterNPlayers(tournament, playerCount);

      const tables = (tournament as any).tables as Map<string, any>;
      const tablePlayerMap = (tournament as any).tablePlayerMap as Map<string, Set<string>>;
      const entries = Array.from(tables.entries()) as [string, any][];
      const [tableAId] = entries[0];
      const [tableBId] = entries[1];
      const tableAPlayers = Array.from(tablePlayerMap.get(tableAId) ?? []);
      const tableBPlayers = Array.from(tablePlayerMap.get(tableBId) ?? []);

      return { tournament, odIds, sockets, tables, tablePlayerMap, tableAId, tableBId, tableAPlayers, tableBPlayers };
    }

    it('onHandSettledではテーブル移動せず、結果表示完了後にpending moveを実行する', () => {
      const { tournament, tableAPlayers, tableAId, tableBId, tables } = setup2Tables(io);
      const targetPlayer = tableAPlayers[0];
      const socket = tournament.getPlayer(targetPlayer)?.socket;

      for (const table of tables.values()) {
        table._isHandInProgress = false;
      }

      const pendingMoves = (tournament as any).pendingMoves as any[];
      pendingMoves.push({
        odId: targetPlayer,
        fromTableId: tableAId,
        toTableId: tableBId,
      });

      (tournament as any).onHandSettled([
        { odId: targetPlayer, seatIndex: 0, chips: 1500 },
      ]);

      expect(tournament.getPlayer(targetPlayer)?.tableId).toBe(tableAId);
      expect(socket?.emit).not.toHaveBeenCalledWith('tournament:table_move', expect.any(Object));

      (tournament as any).onHandPresentationComplete();

      expect(tournament.getPlayer(targetPlayer)?.tableId).toBe(tableBId);
      expect(socket?.emit).toHaveBeenCalledWith('tournament:table_move', expect.any(Object));
    });

    it('バスト済みプレイヤーのpending moveはスキップされる', () => {
      const { tournament, tableAPlayers, tableAId, tableBId } = setup2Tables(io);

      const targetPlayer = tableAPlayers[0];

      // ペンディング移動をキューに追加
      const pendingMoves = (tournament as any).pendingMoves as any[];
      pendingMoves.push({
        odId: targetPlayer,
        fromTableId: tableAId,
        toTableId: tableBId,
      });

      // プレイヤーをバスト
      simulateBust(tournament, targetPlayer, 300);
      // onHandSettled 前に finalizeBustedPlayers を手動実行
      (tournament as any).finalizeBustedPlayers();

      const player = tournament.getPlayer(targetPlayer);
      expect(player?.status).toBe('eliminated');

      // executePendingMoves がエラーなく完了し、移動がスキップされること
      const executePendingMoves = (tournament as any).executePendingMoves.bind(tournament);
      expect(() => executePendingMoves()).not.toThrow();

      // プレイヤーはeliminatedのまま
      expect(tournament.getPlayer(targetPlayer)?.status).toBe('eliminated');
    });

    it('移動先テーブルが削除済みならpending moveはスキップされる', () => {
      const { tournament, tableAPlayers, tableAId, tableBId, tables, tablePlayerMap } = setup2Tables(io);

      const targetPlayer = tableAPlayers[0];

      // ペンディング移動をキュー（A→Bへの移動）
      const pendingMoves = (tournament as any).pendingMoves as any[];
      pendingMoves.push({
        odId: targetPlayer,
        fromTableId: tableAId,
        toTableId: tableBId,
      });

      // テーブルBを手動削除（全員バストした想定）
      tables.delete(tableBId);
      tablePlayerMap.delete(tableBId);

      // executePendingMoves がエラーなく完了し、移動がスキップされること
      const executePendingMoves = (tournament as any).executePendingMoves.bind(tournament);
      expect(() => executePendingMoves()).not.toThrow();

      // プレイヤーは元のテーブルAに残っている
      expect(tournament.getPlayer(targetPlayer)?.tableId).toBe(tableAId);
    });

    it('movePlayerで着席失敗時に元テーブルにリカバリされる', () => {
      const { tournament, tableAPlayers, tableAId, tableBId } = setup2Tables(io);

      const targetPlayer = tableAPlayers[0];

      // ハンドを停止（unseatPlayerが席を実際に解放するために必要）
      const tables = (tournament as any).tables as Map<string, any>;
      for (const table of tables.values()) {
        table._isHandInProgress = false;
        table.gameState = null;
      }

      // テーブルBの空席をすべて埋めて満席にする
      const tableB = tables.get(tableBId)!;
      while (tableB.hasAvailableSeat()) {
        const dummyId = `dummy_${Math.random().toString(36).slice(2)}`;
        tableB.seatPlayer({
          odId: dummyId,
          odName: 'Dummy',
          profile: { name: 'Dummy', avatarId: 0, avatarUrl: null },
          socket: createMockSocket(),
          buyIn: 1000,
        });
      }

      // movePlayer を呼ぶ（着席失敗 → リカバリ）
      const movePlayer = (tournament as any).movePlayer.bind(tournament);
      movePlayer(targetPlayer, tableAId, tableBId);

      // プレイヤーは元テーブルAにリカバリされている
      const player = tournament.getPlayer(targetPlayer);
      expect(player?.tableId).toBe(tableAId);

      // tablePlayerMapもテーブルAで追跡されている
      const tablePlayerMap = (tournament as any).tablePlayerMap as Map<string, Set<string>>;
      expect(tablePlayerMap.get(tableAId)?.has(targetPlayer)).toBe(true);
      expect(tablePlayerMap.get(tableBId)?.has(targetPlayer)).toBeFalsy();
    });

    it('ハンド中テーブルからのmovePlayerは席をleftForFastFoldにする（席は解放されない）', () => {
      const { tournament, tableAPlayers, tableAId, tableBId } = setup2Tables(io);

      const targetPlayer = tableAPlayers[0];

      // テーブルAはハンド中（デフォルト状態）
      const tables = (tournament as any).tables as Map<string, any>;
      const tableA = tables.get(tableAId)!;
      expect(tableA.isHandInProgress).toBe(true);

      // テーブルBのハンドは完了
      const tableB = tables.get(tableBId)!;
      tableB._isHandInProgress = false;
      tableB.gameState = null;

      // ハンド中テーブルからmovePlayer → unseatPlayerが席を即解放しない
      const movePlayer = (tournament as any).movePlayer.bind(tournament);
      movePlayer(targetPlayer, tableAId, tableBId);

      // プレイヤーはテーブルBに移動できている（テーブルBに空席があるため）
      const player = tournament.getPlayer(targetPlayer);
      expect(player?.tableId).toBe(tableBId);
    });

    /**
     * ヘルパー: テーブルAを「全員ハンド参加中」の状態に揃え、テーブルBを
     * ハンド外で2人減らして人数差2を作る（move-balance が発火する状況）。
     */
    function setupImbalanceWithHandInProgress(playerCount = 10) {
      const ctx = setup2Tables(io, playerCount);
      const { tournament, tableAId, tableBId, tables, tablePlayerMap } = ctx;

      const tableA = tables.get(tableAId)!;
      const tableB = tables.get(tableBId)!;
      expect(tableA.isHandInProgress).toBe(true);

      // テーブルAの次ハンド待ち席を「ハンド参加中（未フォールド）」に変換する
      // （5人参加のハンドを模擬。waiting席は本来 canMoveNow=true で先に選ばれるため除外）
      const seatsA = tableA.playerManager.getSeats();
      for (let i = 0; i < seatsA.length; i++) {
        const seat = seatsA[i];
        if (seat?.waitingForNextHand) {
          seat.waitingForNextHand = false;
          tableA.gameState.players[i].isSittingOut = false;
          tableA.gameState.players[i].folded = false;
          tableA.gameState.players[i].chips = seat.chips;
        }
      }

      // テーブルBはハンド外にして2人バスト → A=5人(ハンド中) / B=3人
      tableB._isHandInProgress = false;
      tableB.gameState = null;
      const tableBPlayersNow = Array.from(tablePlayerMap.get(tableBId)!);
      for (const odId of tableBPlayersNow.slice(0, 2)) {
        simulateBustWithUnseat(tournament, odId, 300);
      }
      expect(tableA.getPlayerCount() - tableB.getPlayerCount()).toBeGreaterThanOrEqual(2);

      return { ...ctx, tableA, tableB };
    }

    it('ハンド中でもフォールド済みプレイヤーはバランス調整で即移動される', () => {
      const { tournament, tableAId, tableBId, tableA, tableB, tablePlayerMap } =
        setupImbalanceWithHandInProgress();

      // テーブルAのプレイヤーを1人フォールド済みにする
      const target = Array.from(tablePlayerMap.get(tableAId)!)[1];
      const targetSeat = tournament.getPlayer(target)!.seatIndex!;
      tableA.gameState.players[targetSeat].folded = true;
      expect(tableA.canRemoveSafelyDuringHand(target)).toBe(true);

      // ハンド中のままバランス実行
      (tournament as any).checkAndExecuteBalance();

      // フォールド済みプレイヤーが即時移動している（pendingにならない）
      expect(tournament.getPlayer(target)?.tableId).toBe(tableBId);
      expect(tablePlayerMap.get(tableBId)?.has(target)).toBe(true);
      expect(tablePlayerMap.get(tableAId)?.has(target)).toBe(false);
      expect((tournament as any).pendingMoves).toHaveLength(0);

      // 移動先でチップが引き継がれている
      expect(tableB.getPlayerChips(target)).toBe(tournament.getPlayer(target)?.chips);

      // 移動元では席が leftForFastFold マークされ、人数カウントから除外されている
      expect(tableA.getPlayerCount()).toBe(4);
      expect(tableA.isHandInProgress).toBe(true);
    });

    it('ハンド中で誰もフォールドしていなければ移動は発生しない', () => {
      const { tournament, tableAId, tablePlayerMap } = setupImbalanceWithHandInProgress();

      const before = Array.from(tablePlayerMap.get(tableAId)!);

      // 誰もフォールドしていない状態でバランス実行
      (tournament as any).checkAndExecuteBalance();

      // ハンド参加中のプレイヤーは誰も移動せず、pendingにも積まれない
      // （ハンド完了後の onHandPresentationComplete → 再チェックで調整される）
      expect(Array.from(tablePlayerMap.get(tableAId)!)).toEqual(before);
      expect((tournament as any).pendingMoves).toHaveLength(0);
      for (const odId of before) {
        expect(tournament.getPlayer(odId)?.tableId).toBe(tableAId);
      }
    });

    it('再接続したプレイヤーのpending moveが正しく実行される', () => {
      const { tournament, sockets, tableAPlayers, tableAId, tableBId } = setup2Tables(io);

      const targetPlayer = tableAPlayers[0];

      // 切断
      tournament.handleDisconnect(targetPlayer);
      expect(tournament.getPlayer(targetPlayer)?.socket).toBeNull();

      // ペンディング移動をキュー
      const pendingMoves = (tournament as any).pendingMoves as any[];
      pendingMoves.push({
        odId: targetPlayer,
        fromTableId: tableAId,
        toTableId: tableBId,
      });

      // 再接続
      const newSocket = createMockSocket();
      tournament.handleReconnect(targetPlayer, newSocket);
      expect(tournament.getPlayer(targetPlayer)?.socket).toBe(newSocket);

      // executePendingMoves — 再接続済みなので移動は実行される
      const tables = (tournament as any).tables as Map<string, any>;
      for (const table of tables.values()) {
        table._isHandInProgress = false;
      }
      const executePendingMoves = (tournament as any).executePendingMoves.bind(tournament);
      executePendingMoves();

      // 移動が成功し、新しいsocketに通知が送られている
      const player = tournament.getPlayer(targetPlayer);
      expect(player?.tableId).toBe(tableBId);
      expect(newSocket.emit).toHaveBeenCalledWith('tournament:table_move', expect.any(Object));
    });

    it('pendingFinalTable中のonHandSettledでファイナルテーブルが正しく形成される', () => {
      // pendingFinalTable=true は本番ではレイト登録締切後にしか発生しないため、
      // registrationLevels: 1 を超える時間を進めて締切後の状態にする
      const { tournament, tableAPlayers, tableBPlayers } = setup2Tables(
        io,
        10,
        { registrationLevels: 1 }
      );
      vi.advanceTimersByTime(5 * 60 * 1000);

      // テーブルAから4人バスト → 残り6人（= PLAYERS_PER_TABLE）
      for (let i = 1; i < tableAPlayers.length; i++) {
        simulateBust(tournament, tableAPlayers[i], 300);
      }

      // pendingFinalTable を立てる
      // （通常は handlePhaseTransition → scheduleFormFinalTable で設定される）
      (tournament as any).pendingFinalTable = true;

      // onHandSettled を呼ぶ（pendingFinalTable処理 → formFinalTable → 1テーブルに統合）
      const remainingPlayers = [tableAPlayers[0], ...tableBPlayers];
      const seatChips = remainingPlayers.map((id, i) => ({
        odId: id, seatIndex: i, chips: 2000,
      }));
      simulateHandSettled(tournament, seatChips);

      // テーブルが1つになりファイナルテーブルが形成されている
      expect(tournament.getTableCount()).toBe(1);

      // 全残りプレイヤーが同一テーブルにいる
      const tableIds = new Set<string>();
      for (const odId of remainingPlayers) {
        const p = tournament.getPlayer(odId);
        if (p?.status === 'playing' && p.tableId) {
          tableIds.add(p.tableId);
        }
      }
      expect(tableIds.size).toBe(1);
    });

    it('checkAndExecuteBalanceで空テーブルが正しく削除される', () => {
      const { tournament, tableAPlayers, tableBPlayers, tableAId } = setup2Tables(io);

      // テーブルAの全員をバスト（本番同様に席も解放）→ テーブルAが空になる
      for (const odId of tableAPlayers) {
        simulateBustWithUnseat(tournament, odId, 300);
      }

      const seatChips = tableBPlayers.map((id, i) => ({
        odId: id, seatIndex: i, chips: 2000,
      }));
      simulateHandSettled(tournament, seatChips);

      // テーブルAが削除されている
      const tables = (tournament as any).tables as Map<string, any>;
      expect(tables.has(tableAId)).toBe(false);
      expect(tournament.getTableCount()).toBe(1);
    });

    /**
     * 本番の finalizeHand を模した bust ヘルパー:
     * - TournamentInstance.onPlayerBusted を呼ぶ
     * - TableInstance.unseatPlayer も呼ぶ (本番では line 1245 で行う処理)
     */
    function simulateBustWithUnseat(
      tournament: TournamentInstance,
      odId: string,
      chipsAtHandStart: number,
    ): void {
      const player = tournament.getPlayer(odId);
      const tableId = player?.tableId;
      const tables = (tournament as any).tables as Map<string, any>;
      const table = tableId ? tables.get(tableId) : undefined;
      simulateBust(tournament, odId, chipsAtHandStart);
      table?.unseatPlayer(odId);
    }

    // バグ報告再現: レイト登録中に「2-2」(両卓2人ずつ・合計4人)になっても
    // 統合されず、各テーブル2人のままハンドが始まらない。
    // 期待動作: maxTotalForBreak=5 で 4 ≤ 5 のため統合される。
    it('レイト中 2-2 (合計4人) は1テーブルに統合される', () => {
      const { tournament, tableAPlayers, tableBPlayers } = setup2Tables(io, 8);

      // レイト登録中であることを確認 (registrationLevels: 2 デフォルト)
      expect((tournament as any).isRegistrationOpen()).toBe(true);

      // 各テーブルから 2人ずつバスト → 2-2 (合計4人残り)
      simulateBustWithUnseat(tournament, tableAPlayers[0], 300);
      simulateBustWithUnseat(tournament, tableAPlayers[1], 300);
      simulateBustWithUnseat(tournament, tableBPlayers[0], 300);
      simulateBustWithUnseat(tournament, tableBPlayers[1], 300);

      const survivors = [
        tableAPlayers[2], tableAPlayers[3],
        tableBPlayers[2], tableBPlayers[3],
      ];
      const seatChips = survivors.map((id, i) => ({
        odId: id, seatIndex: i, chips: 3000,
      }));

      // ハンド完了をシミュレート (onHandSettled → finalize → onHandPresentationComplete)
      simulateHandSettled(tournament, seatChips);

      // 1テーブルに統合されている
      expect(tournament.getTableCount()).toBe(1);

      // 全生き残り4人が同一テーブルに集まっている
      const tableIds = new Set<string>();
      for (const odId of survivors) {
        const p = tournament.getPlayer(odId);
        if (p?.status === 'playing' && p.tableId) {
          tableIds.add(p.tableId);
        }
      }
      expect(tableIds.size).toBe(1);
    });

    // 「次ハンドが始まらず止まった」シナリオ:
    // 2-2 状態で統合が発火しないと、各テーブル2人ずつでは
    // MIN_PLAYERS_TO_START=3 を下回ってハンドが始まらず詰む。
    it('レイト中 2-2 から統合後、移動先テーブルでハンドが開始可能になる', () => {
      const { tournament, tableAPlayers, tableBPlayers } = setup2Tables(io, 8);

      simulateBustWithUnseat(tournament, tableAPlayers[0], 300);
      simulateBustWithUnseat(tournament, tableAPlayers[1], 300);
      simulateBustWithUnseat(tournament, tableBPlayers[0], 300);
      simulateBustWithUnseat(tournament, tableBPlayers[1], 300);

      const survivors = [
        tableAPlayers[2], tableAPlayers[3],
        tableBPlayers[2], tableBPlayers[3],
      ];
      const seatChips = survivors.map((id, i) => ({
        odId: id, seatIndex: i, chips: 3000,
      }));

      simulateHandSettled(tournament, seatChips);

      // 統合後の残りテーブルの人数が MIN_PLAYERS_TO_START (=3) 以上であること
      // これを満たさないと maybeStartHand() で next hand が発火しない
      const tables = (tournament as any).tables as Map<string, any>;
      const remainingTables = Array.from(tables.values()) as any[];
      expect(remainingTables).toHaveLength(1);
      expect(remainingTables[0].getPlayerCount()).toBeGreaterThanOrEqual(3);
    });
  });

  // ============================================
  // H. リエントリーテスト
  // ============================================

  describe('リエントリー', () => {
    it('リエントリー不可のトーナメントでは失敗する', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ allowReentry: false }));
      startAndEnterNPlayers(tournament, 3);

      // eliminated状態にしてからリエントリー試行
      simulateBust(tournament, 'player_0', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_1', seatIndex: 1, chips: 2500 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
      ]);

      const socket = createMockSocket();
      const result = tournament.enterPlayer('player_0', 'Player 0', socket);
      expect(result.success).toBe(false);
      expect(result.error).toContain('リエントリー不可');
    });

    it('eliminated状態でないとリエントリーできない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        allowReentry: true,
        maxReentries: 1,
      }));
      startAndEnterNPlayers(tournament, 3);

      const socket = createMockSocket();
      const result = tournament.enterPlayer('player_0', 'Player 0', socket);
      expect(result.success).toBe(false);
      expect(result.error).toContain('プレイ中');
    });

    it('リエントリー上限を超えると失敗する', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        allowReentry: true,
        maxReentries: 1,
      }));
      startAndEnterNPlayers(tournament, 3);

      // コールバック経由でeliminated状態にする
      simulateBust(tournament, 'player_0', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_1', seatIndex: 1, chips: 2500 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
      ]);

      // 1回目リエントリー
      const socket1 = createMockSocket();
      tournament.enterPlayer('player_0', 'Player 0', socket1);

      // 再度バスト → リエントリー2回目
      simulateBust(tournament, 'player_0', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_1', seatIndex: 1, chips: 3500 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
      ]);

      const socket2 = createMockSocket();
      const result = tournament.enterPlayer('player_0', 'Player 0', socket2);
      expect(result.success).toBe(false);
      expect(result.error).toContain('上限');
    });

// バグ候補再現: onHandSettled 内の checkAndExecuteBalance が
    // busted player（まだ status='playing', tablePlayerMap に存在, seat.chips=0）を
    // 0チップで別テーブルに移動してしまう
    it('バスト直後のバランス調整で busted player が0チップで他テーブルに移動しない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        allowReentry: true,
        maxReentries: 2,
        startingChips: 1500,
        playersPerTable: 4,
        maxPlayers: 20,
      }));

      tournament.start();

      // 9人参加（バランサーが発動する人数構成を狙う）
      const odIds: string[] = [];
      for (let i = 0; i < 9; i++) {
        const odId = `player_${i}`;
        odIds.push(odId);
        tournament.enterPlayer(odId, `P${i}`, createMockSocket());
      }

      const tables = (tournament as any).tables as Map<string, any>;
      const tableIds = Array.from(tables.keys());
      expect(tableIds.length).toBeGreaterThanOrEqual(2);

      // オーバーウェイトなテーブル（プレイヤー多い方）を特定
      const tableInfos = tableIds.map(tid => ({
        tid,
        count: tables.get(tid).getPlayerCount(),
      })).sort((a, b) => b.count - a.count);
      const overweightTableId = tableInfos[0].tid;
      const overweightTable = tables.get(overweightTableId);

      // tablePlayerMap の最後のプレイヤー = バランサーが移動対象に選ぶプレイヤー
      const tablePlayerMap = (tournament as any).tablePlayerMap as Map<string, Set<string>>;
      const playerIds = Array.from(tablePlayerMap.get(overweightTableId)!);
      const victimOdId = playerIds[playerIds.length - 1];

      // victim がバスト直前の状態を作る:
      // 1. TableInstance 側 seat.chips = 0（finalizeHand L1077 が行う処理）
      const pm = (overweightTable as any).playerManager;
      const victimSeatIndex = pm.findSeatByOdId(victimOdId);
      pm.updateChips(victimSeatIndex, 0);

      // 2. gameState.isHandComplete=true（getPlayerChips が seat.chips を返すように）
      (overweightTable as any).gameState = {
        isHandComplete: true,
        players: Array(6).fill(null).map((_, i) => ({
          chips: i === victimSeatIndex ? 0 : 1500,
        })),
      };
      (overweightTable as any)._isHandInProgress = false;

      // 3. onHandSettled を発火（seatChips に victim の chips=0 を含める）
      const settledChips = playerIds.map(odId => {
        const si = pm.findSeatByOdId(odId);
        const chips = odId === victimOdId ? 0 : 1500;
        return { odId, seatIndex: si, chips };
      });
      (tournament as any).onHandSettled(settledChips);

      // ---- 検証: victim が別テーブルに 0チップで着席していないか ----
      const victimLocations: Array<{ tableId: string; seatChips: number }> = [];
      for (const [tid, t] of tables.entries()) {
        const tpm = (t as any).playerManager;
        const seats = tpm.getSeats();
        for (const s of seats) {
          if (s?.odId === victimOdId) {
            victimLocations.push({ tableId: tid, seatChips: s.chips });
          }
        }
      }

      const movedToOtherTableAtZero = victimLocations.filter(
        v => v.tableId !== overweightTableId && v.seatChips === 0
      );
      expect(movedToOtherTableAtZero).toHaveLength(0);
    });

it('リエントリー成功でチップがリセットされプライズプールが増える', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        allowReentry: true,
        maxReentries: 2,
      }));
      startAndEnterNPlayers(tournament, 3);

      const poolBefore = tournament.getPrizePool();

      // コールバック経由でeliminated状態にする
      simulateBust(tournament, 'player_0', 500);
      simulateHandSettled(tournament, [
        { odId: 'player_1', seatIndex: 1, chips: 2500 },
        { odId: 'player_2', seatIndex: 2, chips: 2000 },
      ]);

      const socket = createMockSocket();
      const result = tournament.enterPlayer('player_0', 'Player 0', socket);

      expect(result.success).toBe(true);
      expect(tournament.getPrizePool()).toBe(poolBefore + 100);
      const updated = tournament.getPlayer('player_0');
      expect(updated?.chips).toBe(1500);
      expect(updated?.status).toBe('playing');
      expect(updated?.reentryCount).toBe(1);
    });
  });

  // ============================================
  // I. 登録期間テスト
  // ============================================

  describe('登録期間', () => {
    it('running状態で登録レベル内なら参加できる', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        registrationLevels: 2,
      }));
      startAndEnterNPlayers(tournament, 3);

      expect(tournament.isRegistrationOpen()).toBe(true);

      const socket = createMockSocket();
      const result = tournament.enterPlayer('late_player', 'Late Player', socket);
      expect(result.success).toBe(true);
      expect(tournament.getPlayerCount()).toBe(4);
    });

    it('登録期間を過ぎると参加できない', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        registrationLevels: 1,
      }));
      startAndEnterNPlayers(tournament, 3);

      // レベル2へ進める（遅刻登録レベル=1を超える）
      vi.advanceTimersByTime(5 * 60 * 1000);

      expect(tournament.isRegistrationOpen()).toBe(false);

      const socket = createMockSocket();
      const result = tournament.enterPlayer('late_player', 'Late Player', socket);
      expect(result.success).toBe(false);
    });
  });

  // ============================================
  // J. クライアント状態テスト
  // ============================================

  describe('getClientState', () => {
    it('正しいクライアント状態を返す', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      const state = tournament.getClientState();

      expect(state.tournamentId).toBe('test-tournament');
      expect(state.name).toBe('Test Tournament');
      expect(state.prizePool).toBe(300);
      expect(state.totalPlayers).toBe(3);
      expect(state.playersRemaining).toBe(3);
      expect(state.averageStack).toBe(1500);
    });

    it('スタックが変わらない連続呼び出しでは bubbleFactors を再計算しない', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      const first = tournament.getClientState().bubbleFactors;
      const second = tournament.getClientState().bubbleFactors;

      expect(first).toBeDefined();
      // 同じスタック状態ならキャッシュヒットで同一オブジェクト参照を返す
      expect(second).toBe(first);
    });

    it('スタックが変わると bubbleFactors を再計算する', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      const first = tournament.getClientState().bubbleFactors;
      // 1 人のチップを書き換える（バスト直前のスタック変動を模す）
      const players = (tournament as any).players as Map<string, { chips: number }>;
      const firstPlayer = players.values().next().value!;
      firstPlayer.chips = firstPlayer.chips + 100;

      const second = tournament.getClientState().bubbleFactors;

      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
    });
  });

  // ============================================
  // K. キャンセルテスト
  // ============================================

  describe('キャンセル', () => {
    it('キャンセルで全プレイヤーが離席しテーブルがクリアされる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.cancel();

      expect(tournament.getStatus()).toBe('cancelled');
      expect(tournament.getTableCount()).toBe(0);
    });

    it('キャンセルでtournament:cancelledイベントが送信される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      tournament.cancel();

      const roomEmit = (io.to as ReturnType<typeof vi.fn>).mock.results[0]?.value?.emit;
      if (roomEmit) {
        const cancelledCalls = roomEmit.mock.calls.filter(
          (args: unknown[]) => args[0] === 'tournament:cancelled'
        );
        expect(cancelledCalls.length).toBeGreaterThan(0);
      }
    });
  });

  // ============================================
  // L. getLobbyInfo テスト
  // ============================================

  describe('getLobbyInfo', () => {
    it('ロビー表示用情報を返す', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      startAndEnterNPlayers(tournament, 3);

      const info = tournament.getLobbyInfo();
      expect(info.id).toBe('test-tournament');
      expect(info.name).toBe('Test Tournament');
      expect(info.status).toBe('running');
      expect(info.registeredPlayers).toBe(3);
      expect(info.maxPlayers).toBe(18);
      expect(info.prizePool).toBe(300);
    });
  });

  // ============================================
  // リエントリー
  // ============================================

  describe('リエントリー', () => {
    function createReentryTournament(overrides?: Partial<TournamentConfig>) {
      return new TournamentInstance(io, createTestConfig({
        allowReentry: true,
        maxReentries: 1,
        reentryDeadlineLevel: 3,
        ...overrides,
      }));
    }

    it('canReenter: eliminatedプレイヤーがリエントリー可能', () => {
      const tournament = createReentryTournament();
      const { odIds } = startAndEnterNPlayers(tournament, 3);
      simulateBust(tournament, odIds[0], 100);

      expect(tournament.getPlayer(odIds[0])?.status).toBe('eliminated');
      expect(tournament.canReenter(odIds[0])).toBe(true);
    });

    it('canReenter: リエントリー上限に達したら不可', () => {
      const tournament = createReentryTournament({ maxReentries: 1 });
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // 1回目のバスト → リエントリー
      simulateBust(tournament, odIds[0], 100);
      expect(tournament.canReenter(odIds[0])).toBe(true);
      const socket = createMockSocket();
      const result = tournament.enterPlayer(odIds[0], 'Player 0', socket);
      expect(result.success).toBe(true);
      expect(tournament.getPlayer(odIds[0])?.reentryCount).toBe(1);

      // 2回目のバスト → リエントリー不可
      simulateBust(tournament, odIds[0], 100);
      expect(tournament.canReenter(odIds[0])).toBe(false);
    });

    it('canReenter: allowReentry=false なら不可', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        allowReentry: false,
      }));
      const { odIds } = startAndEnterNPlayers(tournament, 3);
      simulateBust(tournament, odIds[0], 100);

      expect(tournament.canReenter(odIds[0])).toBe(false);
    });

    it('canReenter: reentryDeadlineLevel を超えたら不可', () => {
      const tournament = createReentryTournament({ reentryDeadlineLevel: 1 });
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // レベル2に進める
      vi.advanceTimersByTime(5 * 60 * 1000);

      simulateBust(tournament, odIds[0], 100);
      expect(tournament.canReenter(odIds[0])).toBe(false);
    });

    it('resumePaidReentry: 課金後に期限を越えても卓に戻す', () => {
      const tournament = createReentryTournament({ reentryDeadlineLevel: 1 });
      const { odIds } = startAndEnterNPlayers(tournament, 3);
      simulateBust(tournament, odIds[0], 100);
      expect(tournament.canReenter(odIds[0])).toBe(true);

      // REST で課金した後、着席前にレベル2へ進む
      vi.advanceTimersByTime(5 * 60 * 1000);

      const result = tournament.resumePaidReentry(odIds[0], createMockSocket());
      expect(result.success).toBe(true);
      const player = tournament.getPlayer(odIds[0]);
      expect(player?.status).toBe('playing');
      expect(player?.reentryCount).toBe(1);
      expect(player?.tableId).not.toBeNull();
    });

    it('resumePaidReentry: playingプレイヤーは不可', () => {
      const tournament = createReentryTournament();
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      const result = tournament.resumePaidReentry(odIds[0], createMockSocket());
      expect(result.success).toBe(false);
      expect(tournament.getPlayer(odIds[0])?.reentryCount).toBe(0);
    });

    it('canReenter: playingプレイヤーは不可', () => {
      const tournament = createReentryTournament();
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      expect(tournament.getPlayer(odIds[0])?.status).toBe('playing');
      expect(tournament.canReenter(odIds[0])).toBe(false);
    });

    it('enterPlayer: eliminatedプレイヤーがリエントリーでチップ復活・テーブル着席', () => {
      const tournament = createReentryTournament();
      const { odIds } = startAndEnterNPlayers(tournament, 3);
      simulateBust(tournament, odIds[0], 100);

      const socket = createMockSocket();
      const result = tournament.enterPlayer(odIds[0], 'Player 0', socket);
      expect(result.success).toBe(true);

      const player = tournament.getPlayer(odIds[0])!;
      expect(player.status).toBe('playing');
      expect(player.chips).toBe(1500); // startingChips
      expect(player.reentryCount).toBe(1);
      expect(player.tableId).not.toBeNull();
    });

    it('enterPlayer: リエントリー込み総エントリー数でプライズを再計算する', () => {
      const tournament = createReentryTournament();
      // 13 人で開始すると 1 入賞、14 人目で 2 入賞に切り替わる（floor(n*15%)）。
      const { odIds } = startAndEnterNPlayers(tournament, 13);

      expect(tournament.getClientState().payoutStructure).toEqual([
        { position: 1, amount: 1300 },
      ]);

      simulateBust(tournament, odIds[0], 100);
      const result = tournament.enterPlayer(odIds[0], 'Player 0', createMockSocket());
      expect(result.success).toBe(true);
      expect(tournament.getTotalEntries()).toBe(14);
      // 14 entries → 2 paid → [70, 30] of 1400
      expect(tournament.getClientState().payoutStructure).toEqual([
        { position: 1, amount: 980 },
        { position: 2, amount: 420 },
      ]);
    });

    it('enterPlayer: リエントリー上限に達したプレイヤーは拒否', () => {
      const tournament = createReentryTournament({ maxReentries: 1 });
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // 1回目: バスト → リエントリー成功
      simulateBust(tournament, odIds[0], 100);
      tournament.enterPlayer(odIds[0], 'Player 0', createMockSocket());

      // 2回目: バスト → リエントリー拒否
      simulateBust(tournament, odIds[0], 100);
      const result = tournament.enterPlayer(odIds[0], 'Player 0', createMockSocket());
      expect(result.success).toBe(false);
      expect(result.error).toContain('上限');
    });

    it('GUEST role はリエントリー上限を超えても許可される', () => {
      const tournament = createReentryTournament({ maxReentries: 1 });
      tournament.start();
      // 比較対象として PLAYER role の参加者を入れて卓を成立させる
      tournament.enterPlayer('player_1', 'Player 1', createMockSocket());
      tournament.enterPlayer('player_2', 'Player 2', createMockSocket());
      // GUEST 参加
      tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket(), { role: 'GUEST' });

      // 1回目バスト → リエントリー成功
      simulateBust(tournament, 'guest_0', 100);
      expect(tournament.canReenter('guest_0')).toBe(true);
      const r1 = tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket());
      expect(r1.success).toBe(true);

      // maxReentries=1 を超えた2回目もリエントリー可能
      simulateBust(tournament, 'guest_0', 100);
      expect(tournament.canReenter('guest_0')).toBe(true);
      const r2 = tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket());
      expect(r2.success).toBe(true);
      expect(tournament.getPlayer('guest_0')?.reentryCount).toBe(2);
    });

    it('GUEST role でも allowReentry=false なら拒否される', () => {
      const tournament = new TournamentInstance(io, createTestConfig({
        allowReentry: false,
      }));
      tournament.start();
      tournament.enterPlayer('player_1', 'Player 1', createMockSocket());
      tournament.enterPlayer('player_2', 'Player 2', createMockSocket());
      tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket(), { role: 'GUEST' });

      simulateBust(tournament, 'guest_0', 100);
      expect(tournament.canReenter('guest_0')).toBe(false);
      const result = tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket());
      expect(result.success).toBe(false);
      expect(result.error).toContain('リエントリー不可');
    });

    it('GUEST role でも reentryDeadlineLevel を超えたら拒否される', () => {
      const tournament = createReentryTournament({
        reentryDeadlineLevel: 1,
        maxReentries: 1,
      });
      tournament.start();
      tournament.enterPlayer('player_1', 'Player 1', createMockSocket());
      tournament.enterPlayer('player_2', 'Player 2', createMockSocket());
      tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket(), { role: 'GUEST' });

      // レベル2に進める（締切超過）
      vi.advanceTimersByTime(5 * 60 * 1000);

      simulateBust(tournament, 'guest_0', 100);
      expect(tournament.canReenter('guest_0')).toBe(false);
      const result = tournament.enterPlayer('guest_0', 'Guest 0', createMockSocket());
      expect(result.success).toBe(false);
      expect(result.error).toContain('期限');
    });

    it('role 未指定の enterPlayer は PLAYER として扱われ上限が適用される', () => {
      const tournament = createReentryTournament({ maxReentries: 1 });
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // ヘルパー経由は role 未指定 → PLAYER が既定
      expect(tournament.getPlayer(odIds[0])?.role).toBe('PLAYER');

      // 1回目はリエントリー成功
      simulateBust(tournament, odIds[0], 100);
      const r1 = tournament.enterPlayer(odIds[0], 'Player 0', createMockSocket());
      expect(r1.success).toBe(true);

      // 2回目は上限により拒否（PLAYER として扱われている証拠）
      simulateBust(tournament, odIds[0], 100);
      expect(tournament.canReenter(odIds[0])).toBe(false);
      const r2 = tournament.enterPlayer(odIds[0], 'Player 0', createMockSocket());
      expect(r2.success).toBe(false);
      expect(r2.error).toContain('上限');
    });
  });

  // ============================================
  // チップ総量の保存則
  // ============================================

  describe('チップ総量の保存則', () => {
    it('優勝者のチップが参加人数×スターティングチップと一致する', () => {
      const startingChips = 1500;
      const numPlayers = 6;
      const tournament = new TournamentInstance(io, createTestConfig({
        startingChips,
        maxPlayers: 18,
      }));

      const { odIds } = startAndEnterNPlayers(tournament, numPlayers);
      const totalChips = numPlayers * startingChips; // 9000

      // プレイヤーを1人ずつ脱落させる（player_5 → player_1 の順）
      // 脱落者のチップは勝者 player_0 に集まる
      let winnerChips = startingChips;
      for (let i = numPlayers - 1; i >= 1; i--) {
        const loserChips = startingChips; // 各プレイヤーの初期チップ
        simulateBust(tournament, odIds[i], loserChips);
        winnerChips += loserChips;

        // 残りプレイヤーのチップ配分を構築
        const remainingSeatChips = [];
        for (let j = 0; j < i; j++) {
          if (j === 0) {
            remainingSeatChips.push({ odId: odIds[j], seatIndex: j, chips: winnerChips });
          } else {
            remainingSeatChips.push({ odId: odIds[j], seatIndex: j, chips: startingChips });
          }
        }
        simulateHandSettled(tournament, remainingSeatChips);
      }

      // 検証: トーナメントが完了していること
      expect(tournament.getStatus()).toBe('completed');

      // 検証: 優勝者のチップが参加人数×スターティングチップと一致
      const winner = tournament.getPlayer(odIds[0]);
      expect(winner).toBeDefined();
      expect(winner!.finishPosition).toBe(1);
      expect(winner!.chips).toBe(totalChips);
    });

    it('リエントリー込みでも優勝者のチップが総エントリー数×スターティングチップと一致する', () => {
      const startingChips = 1500;
      const tournament = new TournamentInstance(io, createTestConfig({
        startingChips,
        maxPlayers: 18,
        allowReentry: true,
        maxReentries: 2,
        reentryDeadlineLevel: 4,
      }));

      // 3人参加
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // player_2 がバスト → リエントリー（合計エントリー4回分）
      simulateBust(tournament, odIds[2], startingChips);
      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: startingChips * 2 },
        { odId: odIds[1], seatIndex: 1, chips: startingChips },
      ]);
      tournament.enterPlayer(odIds[2], 'Player 2', createMockSocket());

      const totalEntries = tournament.getTotalEntries(); // 4
      const totalChips = totalEntries * startingChips;   // 6000

      // player_2 再びバスト
      simulateBust(tournament, odIds[2], startingChips);
      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: startingChips * 3 },
        { odId: odIds[1], seatIndex: 1, chips: startingChips },
      ]);

      // player_1 バスト → player_0 が優勝
      simulateBust(tournament, odIds[1], startingChips);
      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: totalChips },
      ]);

      expect(tournament.getStatus()).toBe('completed');

      const winner = tournament.getPlayer(odIds[0]);
      expect(winner!.finishPosition).toBe(1);
      expect(winner!.chips).toBe(totalChips);
    });
  });

  // ============================================
  // クライアント状態: 締切情報
  // ============================================

  describe('getClientState の締切フィールド', () => {
    it('未開始なら締切時刻は両方 null', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ allowReentry: true }));
      const state = tournament.getClientState();

      expect(state.registrationDeadlineAt).toBeNull();
      expect(state.reentryDeadlineAt).toBeNull();
    });

    it('registrationDeadlineAt はレイト登録レベルぶんの経過時刻', () => {
      // registrationLevels: 2, durationMinutes: 5 → 開始から10分後に締切
      const tournament = new TournamentInstance(io, createTestConfig({ registrationLevels: 2 }));
      const startedAt = Date.now();
      startAndEnterNPlayers(tournament, 3);

      const state = tournament.getClientState();
      expect(state.registrationDeadlineAt).toBe(startedAt + 10 * 60 * 1000);
      expect(state.isRegistrationOpen).toBe(true);
    });

    it('isRegistrationOpen が false になる瞬間と registrationDeadlineAt が一致する', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ registrationLevels: 2 }));
      startAndEnterNPlayers(tournament, 3);
      const deadline = tournament.getClientState().registrationDeadlineAt!;

      // 締切の1秒前はまだ登録可
      vi.advanceTimersByTime(deadline - Date.now() - 1000);
      expect(tournament.getClientState().isRegistrationOpen).toBe(true);

      // 締切時刻に到達したら締切済み。deadline 自体は動かない
      vi.advanceTimersByTime(1000);
      const closed = tournament.getClientState();
      expect(closed.isRegistrationOpen).toBe(false);
      expect(closed.registrationDeadlineAt).toBe(deadline);
    });

    it('allowReentry=false なら reentryDeadlineAt は null', () => {
      const tournament = new TournamentInstance(io, createTestConfig({ allowReentry: false }));
      startAndEnterNPlayers(tournament, 3);

      const state = tournament.getClientState();
      expect(state.allowReentry).toBe(false);
      expect(state.reentryDeadlineAt).toBeNull();
    });

    it('allowReentry=true なら reentryDeadlineLevel ぶんの経過時刻', () => {
      const tournament = new TournamentInstance(
        io,
        createTestConfig({ allowReentry: true, maxReentries: 1, reentryDeadlineLevel: 2 })
      );
      const startedAt = Date.now();
      startAndEnterNPlayers(tournament, 3);

      const state = tournament.getClientState();
      expect(state.allowReentry).toBe(true);
      expect(state.reentryDeadlineAt).toBe(startedAt + 10 * 60 * 1000);
    });
  });

  // ============================================
  // チップスタンディング
  // ============================================

  describe('getStandings', () => {
    it('chips 降順に並べて順位を付ける', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      setLiveChips(tournament, {
        [odIds[0]]: 1000,
        [odIds[1]]: 3000,
        [odIds[2]]: 500,
      });

      const standings = tournament.getStandings();
      expect(standings.entries.map(e => e.odId)).toEqual([odIds[1], odIds[0], odIds[2]]);
      expect(standings.entries.map(e => e.rank)).toEqual([1, 2, 3]);
      expect(standings.tournamentId).toBe('test-tournament');
    });

    it('eliminated は除外し、entries は playersRemaining と一致する', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      simulateBust(tournament, odIds[2], 300);
      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: 2500 },
        { odId: odIds[1], seatIndex: 1, chips: 2000 },
      ]);

      const standings = tournament.getStandings();
      expect(standings.entries.map(e => e.odId)).not.toContain(odIds[2]);
      expect(standings.entries).toHaveLength(standings.playersRemaining);
      expect(standings.playersRemaining).toBe(2);
    });

    it('disconnected は残存者として含む', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);
      tournament.getPlayer(odIds[1])!.status = 'disconnected';

      const standings = tournament.getStandings();
      const entry = standings.entries.find(e => e.odId === odIds[1]);
      expect(entry?.status).toBe('disconnected');
      expect(standings.playersRemaining).toBe(3);
    });

    it('averageStack は getStackSummary と一致する', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: 1000 },
        { odId: odIds[1], seatIndex: 1, chips: 3000 },
        { odId: odIds[2], seatIndex: 2, chips: 500 },
      ]);

      expect(tournament.getStandings().averageStack).toBe(
        tournament.getClientState().averageStack
      );
    });

    it('name はマスク済み表示名で、生の username を漏らさない', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      tournament.start();
      tournament.enterPlayer('player_x', 'secret_username', createMockSocket());

      const entry = tournament.getStandings().entries[0];
      expect(entry.name).toBe(tournament.getPlayer('player_x')!.profile.name);
      expect(entry.name).not.toBe('secret_username');
    });

    it('TTL 内は同じスナップショットを返し、チップ更新で無効化される', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      const first = tournament.getStandings();
      expect(tournament.getStandings()).toBe(first); // TTL 内は同一オブジェクト

      setLiveChips(tournament, {
        [odIds[0]]: 4000,
        [odIds[1]]: 250,
        [odIds[2]]: 250,
      });
      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: 4000 },
        { odId: odIds[1], seatIndex: 1, chips: 250 },
        { odId: odIds[2], seatIndex: 2, chips: 250 },
      ]);

      const second = tournament.getStandings();
      expect(second).not.toBe(first);
      expect(second.entries[0].odId).toBe(odIds[0]);
      expect(second.entries[0].chips).toBe(4000);
    });

    it('バスト確定後はキャッシュを跨がず最新の残存者を返す', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      tournament.getStandings(); // キャッシュを作る

      simulateBust(tournament, odIds[2], 300);
      setLiveChips(tournament, { [odIds[0]]: 2500, [odIds[1]]: 2000 });
      simulateHandSettled(tournament, [
        { odId: odIds[0], seatIndex: 0, chips: 2500 },
        { odId: odIds[1], seatIndex: 1, chips: 2000 },
      ]);

      expect(tournament.getStandings().entries.map(e => e.odId)).toEqual([odIds[0], odIds[1]]);
    });

    it('着席中はテーブル側のライブチップを優先する', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // TournamentPlayer.chips は onHandSettled まで更新されないが、
      // テーブル側は既に動いている状況を作る
      const player = tournament.getPlayer(odIds[0])!;
      const table = tournament.getTable(player.tableId!)!;
      vi.spyOn(table, 'getPlayerTournamentChips').mockImplementation((odId: string) =>
        odId === odIds[0] ? 9999 : null
      );

      const entry = tournament.getStandings().entries.find(e => e.odId === odIds[0]);
      expect(entry?.chips).toBe(9999);
      expect(player.chips).not.toBe(9999);
    });

    it('オールイン中でもポットに出したチップを含めた総額で順位が付く', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      // odIds[0] が全チップをポットに投じた状態。
      // getPlayerChips は手元 0 を返すが、getPlayerTournamentChips は総額を返す。
      const player = tournament.getPlayer(odIds[0])!;
      const table = tournament.getTable(player.tableId!)!;
      const allInStack = player.chips;
      vi.spyOn(table, 'getPlayerChips').mockImplementation((odId: string) =>
        odId === odIds[0] ? 0 : null
      );
      vi.spyOn(table, 'getPlayerTournamentChips').mockImplementation((odId: string) =>
        odId === odIds[0] ? allInStack : null
      );

      const entries = tournament.getStandings().entries;
      const entry = entries.find(e => e.odId === odIds[0]);
      expect(entry?.chips).toBe(allInStack);
      // 0 チップ扱いで最下位に落ちていないこと
      expect(entry?.rank).not.toBe(entries.length);
    });

    it('averageStack は entries と同じチップを平均したものになる', () => {
      const tournament = new TournamentInstance(io, createTestConfig());
      const { odIds } = startAndEnterNPlayers(tournament, 3);

      setLiveChips(tournament, { [odIds[0]]: 6000, [odIds[1]]: 3000, [odIds[2]]: 0 });

      const standings = tournament.getStandings();
      const sum = standings.entries.reduce((acc, e) => acc + e.chips, 0);
      expect(standings.averageStack).toBe(Math.round(sum / standings.entries.length));
      expect(standings.averageStack).toBe(3000);
    });
  });
});
