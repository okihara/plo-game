import { Server, Socket } from 'socket.io';
import { Role } from '@prisma/client';
import { TableInstance } from '../table/TableInstance.js';
import { TableLifecycleCallbacks } from '../table/types.js';
import { BlindScheduler } from './BlindScheduler.js';
import { PrizeCalculator, PrizeEntry } from './PrizeCalculator.js';
import { TableBalancer } from './TableBalancer.js';
import {
  TournamentConfig,
  TournamentPlayer,
  TournamentStatus,
  ClientTournamentState,
  BlindLevel,
  PendingMove,
  TournamentResult,
  TournamentStandings,
  TournamentEliminationInfo,
} from './types.js';
import { computeBubbleFactors, rankStandings, type PlayerProfile } from '@plo/shared';
import { maskName } from '../../shared/utils.js';
import {
  BUBBLE_FACTOR_PLAYER_THRESHOLD,
  FINAL_TABLE_MAX_PLAYERS,
  FINAL_TABLE_SEAT_COUNT,
  PLAYERS_PER_TABLE,
  STANDINGS_CACHE_MS,
  TOURNAMENT_DISCONNECT_GRACE_MS,
} from './constants.js';
import { TABLE_CONSTANTS } from '../table/constants.js';
import { TableHudTracker } from '../table/helpers/TableHudTracker.js';
import { supportsVariableSeatCount } from '../table/helpers/VariantAdapter.js';
import { loadTournamentHud } from '../stats/hudLoader.js';

/**
 * BlindLevel から TableInstance に渡す blinds 文字列を生成。
 * ante > 0 のときだけ "sb/bb/ante" 形式、それ以外は "sb/bb"。
 */
function formatBlindsStr(level: BlindLevel): string {
  return level.ante > 0
    ? `${level.smallBlind}/${level.bigBlind}/${level.ante}`
    : `${level.smallBlind}/${level.bigBlind}`;
}

/**
 * 1つのトーナメントのライフサイクルを管理する
 * 内部に複数の TableInstance を保持し、コールバックで連携する
 */
export class TournamentInstance {
  public readonly id: string;
  public readonly config: TournamentConfig;
  private status: TournamentStatus = 'waiting';
  private players: Map<string, TournamentPlayer> = new Map();
  private tables: Map<string, TableInstance> = new Map();
  private tablePlayerMap: Map<string, Set<string>> = new Map(); // tableId → Set<odId>
  private blindScheduler: BlindScheduler;
  private prizePool: number = 0;
  private prizes: PrizeEntry[] = [];
  private pendingMoves: PendingMove[] = [];
  private pendingBusts: { odId: string; socket: Socket | null; chipsAtHandStart: number }[] = [];
  private disconnectTimers: Map<string, NodeJS.Timeout> = new Map();
  private bfCache: { key: string; value: Record<string, number> | undefined } | null = null;
  private standingsCache: { at: number; value: TournamentStandings } | null = null;
  private readonly io: Server;
  private readonly roomName: string;
  /**
   * 卓内 HUD（過去トナメの直近ハンドの累計）。全卓で共有し、卓移動しても DB を読み直さない。
   * 読み込み完了時は本人が今いる卓にだけ配信する
   */
  private readonly hudTracker = new TableHudTracker(
    loadTournamentHud,
    (odId) => {
      const tableId = this.players.get(odId)?.tableId;
      if (tableId) this.tables.get(tableId)?.broadcastGameState();
    },
    true,
  );

  // 外部通知用コールバック（結果データ付き）
  public onTournamentComplete?: (tournamentId: string, results: TournamentResult[]) => void;

  constructor(io: Server, config: TournamentConfig) {
    this.io = io;
    this.id = config.id;
    this.config = config;
    this.roomName = `tournament:${this.id}`;
    this.blindScheduler = new BlindScheduler(config.blindSchedule);
  }

  // ============================================
  // Public Getters
  // ============================================

  public getStatus(): TournamentStatus {
    // completed/cancelled は確定済み
    if (this.status === 'completed' || this.status === 'cancelled') return this.status;
    // final_table, heads_up はゲーム中に設定される
    if (this.status === 'final_table' || this.status === 'heads_up') return this.status;
    // waiting/running は開始時刻から動的判定
    if (!this.blindScheduler.isStarted() && !this.isScheduledTimePassed()) {
      return 'waiting';
    }
    return 'running';
  }

  public getPlayerCount(): number {
    return this.players.size;
  }

  public getPlayersRemaining(): number {
    let count = 0;
    for (const p of this.players.values()) {
      if (p.status === 'playing' || p.status === 'disconnected') count++;
    }
    return count;
  }

  public getTable(tableId: string): TableInstance | undefined {
    return this.tables.get(tableId);
  }

  public getTableCount(): number {
    return this.tables.size;
  }

  /** 全テーブルをイテレート（管理ダッシュボード用） */
  public getTables(): IterableIterator<TableInstance> {
    return this.tables.values();
  }

  /** 観戦の前後テーブル移動用（安定した順序） */
  public getTableIdsSorted(): string[] {
    return Array.from(this.tables.keys()).sort();
  }

  public getPlayer(odId: string): TournamentPlayer | undefined {
    return this.players.get(odId);
  }

  public getPrizePool(): number {
    return this.prizePool;
  }

  public getResults(): TournamentResult[] {
    return Array.from(this.players.values())
      .filter(p => p.finishPosition !== null)
      .sort((a, b) => a.finishPosition! - b.finishPosition!)
      .map(p => ({
        odId: p.odId,
        name: p.profile.name,
        position: p.finishPosition!,
        prize: this.getPrizeForPosition(p.finishPosition!),
        reentries: p.reentryCount,
        avatarUrl: p.profile.avatarUrl,
      }));
  }

  /**
   * 脱落済みプレイヤーに送る結果情報。
   * `tournament:eliminated` を送る箇所（バスト確定時／脱落後の再入室時）で
   * 同じ計算を繰り返さないよう、ここを唯一の生成元にする。
   * 未脱落なら null。
   */
  public getEliminationInfo(odId: string): TournamentEliminationInfo | null {
    const player = this.players.get(odId);
    if (!player || player.finishPosition === null) return null;
    return {
      // レイト登録中は順位未確定
      position: this.isRegistrationOpen() ? null : player.finishPosition,
      totalPlayers: this.getTotalEntries(),
      prizeAmount: this.getPrizeForPosition(player.finishPosition),
    };
  }

  // ============================================
  // Registration
  // ============================================

  /**
   * トーナメントに参加（新規参加・リエントリーを統合）
   *
   * - 新規: running中（登録期間内） → 即テーブル着席
   * - リエントリー: eliminated状態 → チップリセット＋テーブル着席
   */
  public enterPlayer(
    odId: string,
    odName: string,
    socket: Socket,
    options?: {
      /** 新規参加時の公開プロフィール。リエントリーでは既存プレイヤーのものを使うため不要 */
      profile?: PlayerProfile;
      role?: Role;
    }
  ): { success: boolean; error?: string } {
    const existingPlayer = this.players.get(odId);

    // --- リエントリー ---
    if (existingPlayer) {
      return this.handleReentry(existingPlayer, socket);
    }

    // --- 新規参加 ---
    const status = this.getStatus();
    if (status === 'waiting') {
      return { success: false, error: 'トーナメントはまだ開始されていません' };
    }
    // 完了/中止後は BlindScheduler が止まっているため、下の自動開始で running に蘇生させない
    if (status === 'completed' || status === 'cancelled') {
      return { success: false, error: 'トーナメントは終了しています' };
    }

    // BlindScheduler 未開始なら開始（予定時刻を過ぎて最初のプレイヤーが来た時）
    if (!this.blindScheduler.isStarted()) {
      console.log(`[Tournament ${this.id}] Auto-starting (first player entered after scheduled time)`);
      this.start();
    }

    if (!this.isRegistrationOpen()) {
      return { success: false, error: 'トーナメントの登録受付は終了しています' };
    }

    if (this.players.size >= this.config.maxPlayers) {
      return { success: false, error: '定員に達しています' };
    }

    const player: TournamentPlayer = {
      odId,
      odName,
      // profile 未指定の防御的フォールバック（通常は socket.ts が必ず渡す）
      profile: options?.profile ?? {
        name: maskName(odName),
        avatarId: 0,
        avatarUrl: null,
      },
      socket,
      chips: this.config.startingChips,
      tableId: null,
      seatIndex: null,
      status: 'playing',
      finishPosition: null,
      reentryCount: 0,
      registeredAt: new Date(),
      eliminatedAt: null,
      role: options?.role ?? Role.PLAYER,
    };

    this.players.set(odId, player);
    this.prizePool += this.config.buyIn;

    // トーナメントルームに参加
    socket.join(this.roomName);

    // 賞金構造を再計算
    this.refreshPrizes();

    // テーブルに着席
    this.seatPlayerAtAvailableTable(player);

    // レイト登録直後に人数差が開いている場合は、その場で再調整する。
    this.checkAndExecuteBalance();

    this.broadcastTournamentState();
    return { success: true };
  }

  /**
   * リエントリー処理（enterPlayerから呼ばれる内部メソッド）
   */
  private handleReentry(
    player: TournamentPlayer,
    socket: Socket
  ): { success: boolean; error?: string } {
    if (player.status !== 'eliminated') {
      return { success: false, error: 'プレイ中のためリエントリーできません' };
    }

    if (!this.config.allowReentry) {
      return { success: false, error: 'リエントリー不可のトーナメントです' };
    }

    if (player.role !== Role.GUEST && player.reentryCount >= this.config.maxReentries) {
      return { success: false, error: 'リエントリー上限に達しています' };
    }

    const currentLevel = this.blindScheduler.getCurrentLevelIndex() + 1;
    if (currentLevel > this.config.reentryDeadlineLevel) {
      return { success: false, error: 'リエントリー期限を過ぎています' };
    }

    this.applyReentry(player, socket);
    return { success: true };
  }

  /**
   * 課金済みリエントリーの復帰処理。
   *
   * REST でリエントリーを課金した時点で期限・上限は検証済みなので、ここでは再検証しない。
   * 課金後に着席する前に期限を越えても、払った分は必ず卓に戻す。
   */
  public resumePaidReentry(odId: string, socket: Socket): { success: boolean; error?: string } {
    const player = this.players.get(odId);
    if (!player) {
      return { success: false, error: 'トーナメントに参加していません' };
    }
    if (player.status !== 'eliminated') {
      return { success: false, error: 'プレイ中のためリエントリーできません' };
    }
    const status = this.getStatus();
    if (status === 'completed' || status === 'cancelled') {
      return { success: false, error: 'トーナメントは終了しています' };
    }
    this.applyReentry(player, socket);
    return { success: true };
  }

  private applyReentry(player: TournamentPlayer, socket: Socket): void {
    player.reentryCount++;
    player.chips = this.config.startingChips;
    player.status = 'playing';
    player.socket = socket;
    player.finishPosition = null;
    player.eliminatedAt = null;
    this.prizePool += this.config.buyIn;
    this.refreshPrizes();

    socket.join(this.roomName);

    // 空きのあるテーブルに着席
    this.seatPlayerAtAvailableTable(player);

    // リエントリーで短卓が発生した場合、次のハンド完了まで待たせない。
    this.checkAndExecuteBalance();

    this.broadcastTournamentState();
  }

  // ============================================
  // Tournament Lifecycle
  // ============================================

  /**
   * トーナメント開始
   */
  public start(): { success: boolean; error?: string } {
    if (this.status === 'completed' || this.status === 'cancelled') {
      return { success: false, error: 'トーナメントは終了しています' };
    }
    if (this.blindScheduler.isStarted()) {
      return { success: false, error: 'トーナメントは既に開始しています' };
    }

    // 予定開始時刻があればそこを基準に、なければ現在時刻で開始
    const startTime = this.config.scheduledStartTime
      ? (this.config.scheduledStartTime instanceof Date
        ? this.config.scheduledStartTime
        : new Date(this.config.scheduledStartTime as unknown as string))
      : new Date();

    this.blindScheduler.startFrom(startTime, (newLevel, nextLevel) => {
      this.onBlindLevelUp(newLevel, nextLevel);
    });

    this.status = 'running';

    this.broadcastTournamentState();
    return { success: true };
  }

  /**
   * トーナメントをキャンセル
   */
  public cancel(): void {
    this.status = 'cancelled';
    this.blindScheduler.stop();

    this.cleanupTablesAndTimers();

    this.io.to(this.roomName).emit('tournament:cancelled', { tournamentId: this.id });
    this.broadcastTournamentState();
  }

  // ============================================
  // Player Events
  // ============================================

  /**
   * プレイヤーの切断を処理
   */
  public handleDisconnect(odId: string): void {
    const player = this.players.get(odId);
    if (!player || player.status !== 'playing') return;

    player.status = 'disconnected';
    player.socket = null;

    // 猶予タイマー設定（2分）
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(odId);
      // 復帰しなかった場合: アクションタイムアウトで自動フォールドされ、
      // チップがなくなったらバスト処理される
      console.log(`[Tournament ${this.id}] Player ${odId} disconnect grace period expired`);
    }, TOURNAMENT_DISCONNECT_GRACE_MS);

    this.disconnectTimers.set(odId, timer);
  }

  /**
   * プレイヤーの再接続を処理
   */
  public handleReconnect(odId: string, socket: Socket): boolean {
    const player = this.players.get(odId);
    if (!player) return false;

    // eliminated は再接続不可
    if (player.status === 'eliminated') return false;

    // ソケット更新
    player.socket = socket;

    // 切断タイマーをクリア
    const timer = this.disconnectTimers.get(odId);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(odId);
    }

    // disconnected → playing に復帰（registered はそのまま）
    if (player.status === 'disconnected') {
      player.status = 'playing';
    }

    // トーナメントルームに再参加
    socket.join(this.roomName);

    // テーブルに再接続
    if (player.tableId) {
      const table = this.tables.get(player.tableId);
      if (table) {
        table.reconnectPlayer(odId, socket);
      }
    }

    // トーナメント状態を送信
    socket.emit('tournament:state', this.getClientState());

    return true;
  }

  public isRegistrationOpen(): boolean {
    const status = this.getStatus();
    if (status !== 'running') return false;
    const currentLevel = this.blindScheduler.getCurrentLevelIndex() + 1;
    return currentLevel <= this.config.registrationLevels;
  }

  /**
   * 予定開始時刻を過ぎているか
   */
  public isScheduledTimePassed(): boolean {
    if (!this.config.scheduledStartTime) return true; // 時刻未指定は即開始可能
    const scheduled = this.config.scheduledStartTime instanceof Date
      ? this.config.scheduledStartTime.getTime()
      : new Date(this.config.scheduledStartTime as unknown as string).getTime();
    return Date.now() >= scheduled;
  }

  // ============================================
  // Client State
  // ============================================

  public getClientState(): ClientTournamentState {
    const currentLevel = this.blindScheduler.getCurrentLevel();
    const nextLevel = this.blindScheduler.getNextLevel();
    const stackSummary = this.getStackSummary();

    return {
      tournamentId: this.id,
      name: this.config.name,
      prizePool: this.prizePool,
      totalPlayers: this.getTotalEntries(),
      playersRemaining: stackSummary.playersRemaining,
      currentBlindLevel: currentLevel,
      nextBlindLevel: nextLevel,
      nextLevelAt: this.blindScheduler.getNextLevelAt(),
      averageStack: stackSummary.averageStack,
      payoutStructure: this.prizes.map(p => ({ position: p.position, amount: p.amount })),
      gameVariant: this.config.gameVariant,
      bubbleFactors: this.computeBubbleFactorsForClient(),
      registrationDeadlineAt: this.getRegistrationDeadlineAt(),
      reentryDeadlineAt: this.getReentryDeadlineAt(),
      isRegistrationOpen: this.isRegistrationOpen(),
      allowReentry: this.config.allowReentry,
    };
  }

  /**
   * 残り人数が BUBBLE_FACTOR_PLAYER_THRESHOLD 以下まで絞られたら ICM ベースの
   * バブルファクターを計算して各プレイヤー (odId) に対する数値の Map を返す。
   * それ以前は計算コスト・情報過多の観点から undefined。
   *
   * broadcastTournamentState() はバスト/フェーズ遷移/FT 形成/ブラインドアップ等で
   * チップが動かなくても連続して呼ばれる。スタック＋ペイアウトを fingerprint にして
   * メモ化し、同一状態の再計算を避ける。
   */
  private computeBubbleFactorsForClient(): Record<string, number> | undefined {
    if (this.prizes.length === 0) return undefined;

    const active = this.getActivePlayers();
    const odIds = active.map(p => p.odId);
    const stacks = active.map(p => p.chips);
    if (odIds.length === 0 || odIds.length > BUBBLE_FACTOR_PLAYER_THRESHOLD) return undefined;

    const payouts = this.prizes.map(p => p.amount);

    const pairs = odIds.map((id, i) => `${id}:${stacks[i]}`).sort();
    const key = `${pairs.join('|')}#${payouts.join(',')}`;
    if (this.bfCache && this.bfCache.key === key) return this.bfCache.value;

    const bfs = computeBubbleFactors(stacks, payouts);
    const out: Record<string, number> = {};
    for (let i = 0; i < odIds.length; i++) {
      const bf = bfs[i];
      if (Number.isFinite(bf)) out[odIds[i]] = bf;
    }
    this.bfCache = { key, value: out };
    return out;
  }

  public getLobbyInfo() {
    const isFt = this.status === 'final_table' || this.status === 'heads_up';
    const isStarted = this.blindScheduler.isStarted();
    const currentBlind = this.blindScheduler.getCurrentLevel();
    const stackSummary = this.getStackSummary();
    const registrationDeadlineAt = this.getRegistrationDeadlineAt();
    return {
      id: this.id,
      name: this.config.name,
      status: this.status,
      buyIn: this.config.buyIn,
      startingChips: this.config.startingChips,
      minPlayers: this.config.minPlayers,
      registeredPlayers: this.players.size,
      maxPlayers: this.config.maxPlayers,
      totalEntries: this.getTotalEntries(),
      playersRemaining: stackSummary.playersRemaining,
      tableCount: this.tables.size,
      currentBlindLevel: currentBlind.level,
      currentBlind,
      nextBlindLevel: isStarted ? this.blindScheduler.getNextLevel() : null,
      nextLevelAt: isStarted ? this.blindScheduler.getNextLevelAt() : undefined,
      averageStack: stackSummary.averageStack,
      prizePool: this.prizePool,
      scheduledStartTime: this.config.scheduledStartTime
        ? (this.config.scheduledStartTime instanceof Date
          ? this.config.scheduledStartTime.toISOString()
          : String(this.config.scheduledStartTime))
        : undefined,
      startedAt: isStarted ? new Date(this.blindScheduler.getStartedAt()).toISOString() : undefined,
      isRegistrationOpen: this.isRegistrationOpen(),
      allowReentry: this.config.allowReentry,
      maxReentries: this.config.maxReentries,
      totalReentries: this.getTotalReentries(),
      reentryDeadlineLevel: this.config.reentryDeadlineLevel,
      registrationDeadlineAt: registrationDeadlineAt != null
        ? new Date(registrationDeadlineAt).toISOString()
        : undefined,
      finalTableId: isFt ? Array.from(this.tables.keys())[0] : undefined,
      gameVariant: this.config.gameVariant,
    };
  }

  /**
   * getClientState() / getLobbyInfo() の両方から毎回呼ばれるホットパス
   * （ロビー一覧 API は全トーナメント分をまとめて呼ぶ）。
   * 配列を確保しないループのまま保つ。一覧が必要な用途は getActivePlayers() を使う。
   */
  private getStackSummary(): { playersRemaining: number; averageStack: number } {
    let stackSum = 0;
    let playersRemaining = 0;
    for (const p of this.players.values()) {
      if (p.status === 'playing' || p.status === 'disconnected') {
        stackSum += p.chips;
        playersRemaining++;
      }
    }
    return {
      playersRemaining,
      averageStack: playersRemaining > 0 ? Math.round(stackSum / playersRemaining) : 0,
    };
  }

  /** まだ生き残っているプレイヤー（playing / disconnected）の一覧 */
  private getActivePlayers(): TournamentPlayer[] {
    const out: TournamentPlayer[] = [];
    for (const p of this.players.values()) {
      if (p.status === 'playing' || p.status === 'disconnected') out.push(p);
    }
    return out;
  }

  /** レイト登録が閉じる時刻 (ms)。未開始なら null。isRegistrationOpen() と同じ境界。 */
  private getRegistrationDeadlineAt(): number | null {
    if (!this.blindScheduler.isStarted()) return null;
    return this.blindScheduler.getLevelStartTimestamp(this.config.registrationLevels);
  }

  /** リエントリーが閉じる時刻 (ms)。未開始 or リエントリー不可なら null。 */
  private getReentryDeadlineAt(): number | null {
    if (!this.blindScheduler.isStarted() || !this.config.allowReentry) return null;
    return this.blindScheduler.getLevelStartTimestamp(this.config.reentryDeadlineLevel);
  }

  /**
   * チップスタンディングのスナップショット。
   *
   * broadcastTournamentState() はチップ変動では飛ばないので、これは
   * `tournament:request_standings` からのオンデマンド取得専用。
   * bubbleFactors のような fingerprint メモ化は不要（毎 broadcast では呼ばれない）で、
   * 同時に多数が開いたときだけ効けばよいので単純な TTL にしてある。
   */
  public getStandings(): TournamentStandings {
    const now = Date.now();
    if (this.standingsCache && now - this.standingsCache.at < STANDINGS_CACHE_MS) {
      return this.standingsCache.value;
    }

    const rows = this.getActivePlayers().map(p => ({
      odId: p.odId,
      // profile.name はマスク済み表示名。生の odName (username) は出さない
      name: p.profile.name,
      avatarUrl: p.profile.avatarUrl,
      avatarId: p.profile.avatarId,
      // ハンド進行中はテーブル側のライブチップを優先する。
      // getPlayerChips() ではなく getPlayerTournamentChips() を使うこと:
      // 前者はポットに出した分を引いた手元の残りなので、オールインが 0 として
      // 最下位に並んでしまう。順位表で見たいのはポット内も含めた保有総額。
      chips:
        (p.tableId ? this.tables.get(p.tableId)?.getPlayerTournamentChips(p.odId) : null) ??
        p.chips,
      status: p.status === 'disconnected' ? ('disconnected' as const) : ('playing' as const),
      reentries: p.reentryCount,
    }));

    // 平均は entries と同じソースから出す。getStackSummary() は同期済みの
    // TournamentPlayer.chips を見るため、ハンド中は一覧と食い違う。
    const chipSum = rows.reduce((sum, r) => sum + r.chips, 0);

    const value: TournamentStandings = {
      tournamentId: this.id,
      updatedAt: now,
      playersRemaining: rows.length,
      averageStack: rows.length > 0 ? Math.round(chipSum / rows.length) : 0,
      entries: rankStandings(rows),
    };
    this.standingsCache = { at: now, value };
    return value;
  }

  // ============================================
  // Private: Table Management
  // ============================================

  private createTournamentTable(maxPlayers?: number): TableInstance {
    const currentLevel = this.blindScheduler.getCurrentLevel();
    const blindsStr = formatBlindsStr(currentLevel);

    const callbacks: TableLifecycleCallbacks = {
      onPlayerBusted: (odId, seatIndex, socket, chipsAtHandStart) => {
        this.onPlayerBusted(odId, seatIndex, socket, chipsAtHandStart);
        return true; // TableInstanceにunseatを任せる
      },
      onHandSettled: (seatChips) => {
        this.onHandSettled(seatChips);
      },
      onBustsProcessed: () => {
        if (this.pendingBusts.length > 0) {
          this.finalizeBustedPlayers();
        }
      },
      onHandPresentationComplete: () => {
        this.onHandPresentationComplete();
      },
      // FT 形成待ちの間は次のハンドを始めない。卓ごとに次のハンドへ進むと、
      // 全卓が同時にハンド外になる瞬間が来ず FT 形成が延期され続けるため。
      canStartNextHand: () => !this.pendingFinalTable,
    };

    const table = new TableInstance(this.io, blindsStr, false, {
      gameMode: 'tournament',
      lifecycleCallbacks: callbacks,
      tournamentId: this.id,
      variant: this.config.gameVariant,
      hudTracker: this.hudTracker,
      maxPlayers,
    });

    this.tables.set(table.id, table);
    this.tablePlayerMap.set(table.id, new Set());

    return table;
  }

  /**
   * プレイヤーをテーブルに着席させる共通ヘルパー。
   * 成功時は tableId/seatIndex/tracking を更新し seatIndex を返す。
   * 失敗時は null を返し、player の状態は変更しない。
   */
  private seatPlayerAtTable(
    player: TournamentPlayer,
    table: TableInstance,
    chips: number,
    options?: { skipJoinedEmit?: boolean; handsSinceBlind?: number }
  ): number | null {
    const seatIndex = table.seatPlayer({
      odId: player.odId,
      odName: player.odName,
      profile: player.profile,
      socket: player.socket,
      buyIn: chips,
      skipJoinedEmit: options?.skipJoinedEmit,
      handsSinceBlind: options?.handsSinceBlind,
    });

    if (seatIndex === null) {
      console.warn(`[Tournament ${this.id}] Failed to seat player ${player.odId} at table ${table.id}`);
      return null;
    }

    player.tableId = table.id;
    player.seatIndex = seatIndex;
    player.chips = chips;
    this.trackPlayerAtTable(player.odId, table.id);
    return seatIndex;
  }

  private trackPlayerAtTable(odId: string, tableId: string): void {
    this.tablePlayerMap.get(tableId)?.add(odId);
  }

  private untrackPlayerFromTable(odId: string, tableId: string): void {
    this.tablePlayerMap.get(tableId)?.delete(odId);
  }

  private getTablePlayerIds(tableId: string): string[] {
    return Array.from(this.tablePlayerMap.get(tableId) ?? []);
  }

  private seatPlayerAtAvailableTable(player: TournamentPlayer): void {
    // 空きのあるテーブルを探す（人数が少ないテーブル優先）
    let bestTable: TableInstance | null = null;
    let minPlayers = Infinity;

    for (const table of this.tables.values()) {
      if (table.hasAvailableSeat()) {
        const count = table.getPlayerCount();
        if (count < minPlayers) {
          minPlayers = count;
          bestTable = table;
        }
      }
    }

    // 空きテーブルがなければ新規作成
    if (!bestTable) {
      bestTable = this.createTournamentTable();
    }

    const seatIndex = this.seatPlayerAtTable(player, bestTable, player.chips);

    if (seatIndex !== null) {
      player.socket?.emit('tournament:table_assigned', {
        tableId: bestTable.id,
        tournamentId: this.id,
      });

      // テーブルにプレイヤーが揃ったらハンド開始
      bestTable.triggerMaybeStartHand();
    }
  }

  // ============================================
  // Private: Callbacks from TableInstance
  // ============================================

  /**
   * TableInstance からのバスト通知。
   * ハンド中に複数人がバストする可能性があるため、ここでは蓄積のみ。
   * 実際の順位確定・フェーズ遷移は onBustsProcessed で一括処理する。
   */
  private onPlayerBusted(
    odId: string,
    _seatIndex: number,
    socket: Socket | null,
    chipsAtHandStart: number
  ): void {
    const player = this.players.get(odId);
    if (!player) return;

    // ステータスを即座に eliminated に変更（getPlayersRemaining に反映）
    player.status = 'eliminated';
    player.chips = 0;
    player.eliminatedAt = new Date();

    // テーブルトラッキングから削除
    for (const [tableId, playerSet] of this.tablePlayerMap) {
      if (playerSet.has(odId)) {
        this.untrackPlayerFromTable(odId, tableId);
        break;
      }
    }
    player.tableId = null;
    player.seatIndex = null;

    // バスト情報を蓄積（onBustsProcessed で一括順位計算）
    this.pendingBusts.push({ odId, socket, chipsAtHandStart });
  }

  /**
   * ハンド完了時: チップ同期のみを行う
   */
  private onHandSettled(seatChips: { odId: string; seatIndex: number; chips: number }[]): void {
    // ハンド間でブラインドレベル変更を検知
    this.blindScheduler.tick();

    // トーナメントプレイヤーのチップを同期
    for (const { odId, chips } of seatChips) {
      const player = this.players.get(odId);
      if (player) {
        player.chips = chips;
      }
    }

    this.standingsCache = null;
  }

  /**
   * ハンド結果の表示待ち完了後: テーブル移動やファイナルテーブル形成を実行
   */
  private onHandPresentationComplete(): void {
    // ペンディングのファイナルテーブル形成
    if (this.pendingFinalTable) {
      this.scheduleFormFinalTable();
    }

    // バランスを再チェック
    this.checkAndExecuteBalance();

    // ペンディング移動の実行 → バランスチェック（executePendingMoves 内で実行）
    this.executePendingMoves();
  }

  /**
   * 蓄積されたバストプレイヤーの順位を一括確定する。
   * 同一ハンドでバストした場合、ハンド開始時チップの多い方が上位。
   */
  private finalizeBustedPlayers(): void {
    const busts = [...this.pendingBusts];
    this.pendingBusts = [];

    if (busts.length === 0) return;

    this.standingsCache = null;
    const remaining = this.getPlayersRemaining();

    // 同時バストはチップ降順ソート（チップが多い方が上位 = 小さいposition）
    busts.sort((a, b) => b.chipsAtHandStart - a.chipsAtHandStart);

    // 全員同じ順位ベース: remaining + 1
    // 例: 4人残り中2人バスト → 順位は 3位(チップ多), 4位(チップ少)
    // ただしチップ同額なら同順位
    for (let i = 0; i < busts.length; i++) {
      const bust = busts[i];
      const player = this.players.get(bust.odId);
      if (!player) continue;

      // 同チップの前のプレイヤーと同順位にする
      if (i > 0 && bust.chipsAtHandStart === busts[i - 1].chipsAtHandStart) {
        const prevPlayer = this.players.get(busts[i - 1].odId);
        player.finishPosition = prevPlayer?.finishPosition ?? remaining + 1 + i;
      } else {
        player.finishPosition = remaining + 1 + i;
      }

      // 個人通知（レイト登録中は順位未確定のため position は null）。
      // bust.socket はバストした席が持っていたソケット。ハンド中に再接続して
      // ソケットが差し替わっているとそちらは死んでいるため、トーナメント側が持つ
      // 最新ソケットにも送る（同一ならSetで重複排除される）。
      // ここを取りこぼすとクライアントは結果画面へ遷移できず、卓を離れたまま
      // 「テーブルに接続中...」で止まってしまう。
      const eliminationInfo = this.getEliminationInfo(bust.odId);
      if (eliminationInfo) {
        const notifyTargets = new Set<Socket>(
          [bust.socket, player.socket].filter((s): s is Socket => s != null)
        );
        for (const target of notifyTargets) {
          target.emit('tournament:eliminated', eliminationInfo);
        }
      }

      // 全体通知（生の username は流さない）
      this.io.to(this.roomName).emit('tournament:player_eliminated', {
        odId: bust.odId,
        name: player.profile.name,
        position: this.isRegistrationOpen() ? null : player.finishPosition,
        playersRemaining: remaining,
      });

      console.log(`[Tournament ${this.id}] Player ${bust.odId} eliminated at position ${player.finishPosition}, ${remaining} remaining`);
    }

    // 脱落によるプレイヤー数変動を即座に反映
    this.broadcastTournamentState();

    // フェーズ遷移（onHandSettled から呼ばれるので finalizeHand 完了後）
    this.handlePhaseTransition(remaining);
  }

  /**
   * 残りプレイヤー数に応じたフェーズ遷移
   * onHandSettled 経由で呼ばれるため、TableInstance の finalizeHand 完了後に実行される
   */
  private handlePhaseTransition(remaining: number): void {
    if (remaining <= 1) {
      this.completeTournament();
    } else if (remaining === 2) {
      this.status = 'heads_up';
      if (this.tables.size > 1) {
        this.scheduleFormFinalTable();
      } else {
        // 既に1テーブル: ヘッズアップ開始を許可
        const table = this.tables.values().next().value;
        if (table) table.setMinPlayersToStart(2);
        this.broadcastTournamentState();
      }
    } else if (remaining <= this.getFinalTableMaxPlayers() && this.tables.size > 1) {
      // レイト登録中はFT形成を保留し、空き席を維持するためバランス調整のみ走らせる
      // （checkAndExecuteBalance 側で maxTotalForBreak=5 が指定され、5人以下のときだけ統合される）。
      // 締切後は onBlindLevelUp で改めてFT形成判定が走る。
      if (this.isRegistrationOpen()) {
        this.checkAndExecuteBalance();
        return;
      }
      this.scheduleFormFinalTable();
    } else {
      this.checkAndExecuteBalance();
    }
  }

  // ============================================
  // Private: Blind Level
  // ============================================

  private onBlindLevelUp(newLevel: BlindLevel, nextLevel: BlindLevel | null): void {
    const blindsStr = formatBlindsStr(newLevel);

    // 全テーブルのブラインドを更新
    for (const table of this.tables.values()) {
      table.updateBlinds(blindsStr);
    }

    // 全プレイヤーに通知
    this.io.to(this.roomName).emit('tournament:blind_change', {
      level: newLevel,
      nextLevel,
      nextLevelAt: this.blindScheduler.getNextLevelAt(),
    });

    console.log(`[Tournament ${this.id}] Blind level up: ${blindsStr}`);

    // レイト登録締切後、既にFT形成条件を満たしていれば形成する
    // (バスト等で残り <= FT人数 になっても登録中は handlePhaseTransition で
    //  スキップされるため、ここで catch-up する)
    if (!this.isRegistrationOpen()) {
      const remaining = this.getPlayersRemaining();
      if (remaining <= this.getFinalTableMaxPlayers() && this.tables.size > 1) {
        this.scheduleFormFinalTable();
      }
    }

    this.broadcastTournamentState();
  }

  // ============================================
  // Public: Admin Operations
  // ============================================

  /** 管理者が手動でテーブルバランシングを実行する */
  forceRebalance(): void {
    console.log(`[Tournament ${this.id}] Force rebalance triggered by admin`);
    this.checkAndExecuteBalance();
  }

  // ============================================
  // Private: Table Balancing
  // ============================================

  private checkAndExecuteBalance(): void {
    const tableInfos = Array.from(this.tables.entries()).map(([tableId, table]) => ({
      tableId,
      playerCount: table.getPlayerCount(),
      isHandInProgress: table.isHandInProgress,
    }));

    // レイト登録中は空き席を維持したいので、テーブル破壊は残り5人以下に限定する。
    // move-balance（diff ≥ 2）は通常通り走らせる。
    // ただし、minPlayersToStart 未満の卓があると次ハンドが始まらず詰むため、
    // その場合は制約を外して通常通り統合する（例: 5卓×2人=10人で全卓 stuck するケース）。
    const minPlayers = TABLE_CONSTANTS.MIN_PLAYERS_TO_START;
    const hasStuckTable = tableInfos.some(
      t => t.playerCount > 0 && t.playerCount < minPlayers
    );

    // ハンド中でも安全に移動できるか（フォールド済み等）の判定は TableInstance に委譲
    const canMoveNow = (tableId: string, odId: string): boolean =>
      this.tables.get(tableId)?.canRemoveSafelyDuringHand(odId) ?? false;

    const options = {
      canMoveNow,
      ...((this.isRegistrationOpen() && !hasStuckTable) ? { maxTotalForBreak: 5 } : {}),
    };

    const actions = TableBalancer.checkBalance(
      tableInfos,
      (tableId) => this.getTablePlayerIds(tableId),
      this.config.playersPerTable,
      options
    );

    for (const action of actions) {
      const table = this.tables.get(action.fromTableId);
      if (table?.isHandInProgress && !table.canRemoveSafelyDuringHand(action.odId)) {
        // ハンド中で今は安全に外せない → 結果表示完了後に実行
        this.pendingMoves.push({
          odId: action.odId,
          fromTableId: action.fromTableId,
          toTableId: action.toTableId,
        });
      } else {
        // ハンド外、またはハンド中でもフォールド済み等で安全に外せる → 即移動
        this.movePlayer(action.odId, action.fromTableId, action.toTableId);
      }
    }

    // 空テーブルの削除
    for (const [tableId, table] of this.tables) {
      if (table.getPlayerCount() === 0) {
        table.disconnectAllSpectators('トーナメントテーブルが閉じられました');
        this.tables.delete(tableId);
        this.tablePlayerMap.delete(tableId);
      }
    }
  }

  private executePendingMoves(): void {
    const moves = [...this.pendingMoves];
    this.pendingMoves = [];

    for (const move of moves) {
      // 移動先テーブルがまだ存在し、プレイヤーがまだ移動元にいるか確認
      const fromTable = this.tables.get(move.fromTableId);
      if (this.tables.has(move.toTableId) && fromTable?.getPlayerChips(move.odId) !== null) {
        this.movePlayer(move.odId, move.fromTableId, move.toTableId);
      }
    }
  }

  private movePlayer(odId: string, fromTableId: string, toTableId: string): void {
    const player = this.players.get(odId);
    if (!player) return;

    const fromTable = this.tables.get(fromTableId);
    const toTable = this.tables.get(toTableId);
    if (!fromTable || !toTable) return;

    // 0チップのプレイヤーは bust 確定（onPlayerBusted が遅延実行される前の状態）なので移動しない。
    // onHandSettled → checkAndExecuteBalance の時点では status はまだ 'playing' だが、
    // seat.chips と player.chips は既に 0 に同期されている。ここで移動すると別テーブルに
    // 0チップ着席してしまうため早期リターンする。
    const fromChips = fromTable.getPlayerChips(odId);
    if (fromChips === 0 || player.chips === 0) {
      return;
    }

    // テーブル移動通知（切断中は通知スキップ）
    player.socket?.emit('tournament:table_move', {
      fromTableId,
      toTableId,
      reason: 'テーブルバランス調整',
    });

    // チップとブラインド履歴を記録して離席
    const chips = fromTable.getPlayerChips(odId) ?? player.chips;
    const handsSinceBlind = fromTable.getHandsSinceBlind(odId);
    fromTable.unseatPlayer(odId);
    this.untrackPlayerFromTable(odId, fromTableId);

    // 新テーブルに着席（直近ブラインドを払っていれば、すぐ SB/BB にならない席を選ぶ）
    const seatIndex = this.seatPlayerAtTable(player, toTable, chips, { handsSinceBlind });

    if (seatIndex !== null) {
      player.socket?.emit('tournament:table_assigned', {
        tableId: toTableId,
        tournamentId: this.id,
      });

      toTable.triggerMaybeStartHand();
    } else {
      // 着席失敗: 元テーブルに戻す
      console.error(`[Tournament ${this.id}] Failed to move ${odId} to ${toTableId}, seating back at ${fromTableId}`);
      this.seatPlayerAtTable(player, fromTable, chips);
    }

    console.log(`[Tournament ${this.id}] Moved player ${odId} from ${fromTableId} to ${toTableId}`);
  }

  // ============================================
  // Private: Final Table & Completion
  // ============================================

  private pendingFinalTable = false;

  /** 残りがこの人数以下で FT にまとめる。席数可変でないバリアント（DBBP 等）は 6 人のまま */
  private getFinalTableMaxPlayers(): number {
    return supportsVariableSeatCount(this.config.gameVariant) ? FINAL_TABLE_MAX_PLAYERS : PLAYERS_PER_TABLE;
  }

  /** FT 卓の席数。undefined なら通常の卓と同じ（6 席） */
  private getFinalTableSeatCount(): number | undefined {
    return supportsVariableSeatCount(this.config.gameVariant) ? FINAL_TABLE_SEAT_COUNT : undefined;
  }

  /**
   * ファイナルテーブル形成をスケジュール。
   * ハンド中のテーブルがあれば結果表示完了後に再試行する。
   */
  private scheduleFormFinalTable(): void {
    const anyHandInProgress = Array.from(this.tables.values()).some(t => t.isHandInProgress);
    if (anyHandInProgress) {
      this.pendingFinalTable = true;
      console.log(`[Tournament ${this.id}] Final table formation deferred (hands in progress)`);
      return;
    }
    this.formFinalTable();
  }

  private formFinalTable(): void {
    this.pendingFinalTable = false;
    this.status = 'final_table';

    const remaining = this.getPlayersRemaining();
    if (remaining <= this.getFinalTableMaxPlayers() && this.tables.size <= 1) {
      // 既に1テーブルなら何もしない
      this.io.to(this.roomName).emit('tournament:final_table', {
        tableId: Array.from(this.tables.keys())[0],
      });
      this.broadcastTournamentState();
      return;
    }

    // 新しいファイナルテーブルを作成
    const finalTable = this.createTournamentTable(this.getFinalTableSeatCount());

    // 全プレイヤーを移動
    const playingPlayers = Array.from(this.players.values())
      .filter(p => p.status === 'playing' || p.status === 'disconnected');

    for (const player of playingPlayers) {
      if (player.tableId) {
        const oldTable = this.tables.get(player.tableId);
        if (oldTable && oldTable.id !== finalTable.id) {
          const chips = oldTable.getPlayerChips(player.odId) ?? player.chips;
          // チップ 0 は元の卓のバスト処理待ち（ハンド終了から結果表示が終わるまでの間）。
          // 移すと元の卓の席が空いてバスト処理から漏れ、FT のハンドに配られてしまうため、
          // 元の卓に残して元の卓のバスト処理に任せる（movePlayer と同じ扱い）。
          if (chips === 0) continue;
          const handsSinceBlind = oldTable.getHandsSinceBlind(player.odId);
          oldTable.unseatPlayer(player.odId);
          this.untrackPlayerFromTable(player.odId, player.tableId);

          this.seatPlayerAtTable(player, finalTable, chips, { handsSinceBlind });
        }
      }
    }

    // 古いテーブルを削除
    for (const [tableId] of this.tables) {
      if (tableId !== finalTable.id) {
        this.tables.get(tableId)?.disconnectAllSpectators('ファイナルテーブルに統合されました');
        this.tables.delete(tableId);
        this.tablePlayerMap.delete(tableId);
      }
    }

    // ヘッズアップなら2人でハンド開始を許可
    if (remaining <= 2) {
      finalTable.setMinPlayersToStart(2);
    }

    this.io.to(this.roomName).emit('tournament:final_table', {
      tableId: finalTable.id,
    });

    finalTable.triggerMaybeStartHand();
    this.broadcastTournamentState();

    console.log(`[Tournament ${this.id}] Final table formed with ${playingPlayers.length} players`);
  }

  private completeTournament(): void {
    this.status = 'completed';
    this.blindScheduler.stop();

    // 優勝者の確定
    const winner = Array.from(this.players.values()).find(
      p => p.status === 'playing' || p.status === 'disconnected'
    );

    if (winner) {
      winner.finishPosition = 1;
      winner.status = 'eliminated'; // 全員が最終的にeliminated
    }

    // 結果を構築（既に計算済みの this.prizes を参照）
    const results = this.getResults();

    // 全プレイヤーに結果通知
    this.io.to(this.roomName).emit('tournament:completed', {
      results,
      totalPlayers: this.getTotalEntries(),
      prizePool: this.prizePool,
    });

    this.cleanupTablesAndTimers();

    this.onTournamentComplete?.(this.id, results);

    console.log(`[Tournament ${this.id}] Tournament completed! Winner: ${winner?.odName}`);
  }

  // ============================================
  // Private: Helpers
  // ============================================

  /** テーブルの全プレイヤーを離席させ、テーブルと切断タイマーをクリアする */
  private cleanupTablesAndTimers(): void {
    for (const table of this.tables.values()) {
      for (const player of this.players.values()) {
        if (player.tableId === table.id) {
          table.unseatPlayer(player.odId);
        }
      }
    }
    this.tables.clear();
    this.tablePlayerMap.clear();

    for (const timer of this.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectTimers.clear();
  }

  /**
   * 指定プレイヤーがリエントリー可能かどうかを判定する
   */
  public canReenter(odId: string): boolean {
    const player = this.players.get(odId);
    if (!player || player.status !== 'eliminated') return false;
    if (!this.config.allowReentry) return false;
    if (player.role !== Role.GUEST && player.reentryCount >= this.config.maxReentries) return false;
    const currentLevel = this.blindScheduler.getCurrentLevelIndex() + 1;
    if (currentLevel > this.config.reentryDeadlineLevel) return false;
    return true;
  }

  private getTotalReentries(): number {
    let total = 0;
    for (const p of this.players.values()) {
      total += p.reentryCount;
    }
    return total;
  }

  public getTotalEntries(): number {
    // リエントリー分も含めた総エントリー数
    let total = 0;
    for (const p of this.players.values()) {
      total += 1 + p.reentryCount;
    }
    return total;
  }

  /** this.prizes から順位に対応する賞金額を取得（1-indexed position） */
  public getPrizeForPosition(position: number): number {
    const entry = this.prizes.find(p => p.position === position);
    return entry?.amount ?? 0;
  }

  private refreshPrizes(): void {
    this.prizes = PrizeCalculator.calculate(
      this.getTotalEntries(),
      this.prizePool,
      this.config.payoutPercentage
    );
  }

  private broadcastTournamentState(): void {
    // 全プレイヤー共通のペイロードなのでルーム全体に1回 emit。
    // 個別のチップ・卓IDは game:state / tournament:table_assigned 系で配信済み。
    this.io.to(this.roomName).emit('tournament:state', this.getClientState());
  }
}
