import { Server } from 'socket.io';
import { TournamentInstance } from './TournamentInstance.js';
import { TournamentConfig, TournamentLobbyInfo, TournamentResult } from './types.js';
import { prisma } from '../../config/database.js';
import type { TableInstance } from '../table/TableInstance.js';
import { awardTournamentBadge } from '../badges/badgeService.js';

/**
 * 全トーナメントのレジストリ
 * トーナメントの作成・取得・一覧・クリーンアップを管理する
 */
export class TournamentManager {
  private tournaments: Map<string, TournamentInstance> = new Map();
  private playerTournaments: Map<string, string> = new Map(); // odId → tournamentId
  private readonly io: Server;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(io: Server) {
    this.io = io;

    // 定期的に完了済みトーナメントをクリーンアップ（10分ごと）
    this.cleanupTimer = setInterval(() => this.cleanupCompleted(), 10 * 60 * 1000);
  }

  /**
   * トーナメントを作成
   */
  createTournament(config: TournamentConfig): TournamentInstance {
    const tournament = new TournamentInstance(this.io, config);

    tournament.onTournamentComplete = (tournamentId, results) => {
      // プレイヤートラッキングをクリア
      for (const [odId, tId] of this.playerTournaments) {
        if (tId === tournamentId) {
          this.playerTournaments.delete(odId);
        }
      }

      // 賞金支払い・結果DB保存（fire-and-forget）
      const prizePool = tournament.getPrizePool();
      this.persistTournamentResults(tournamentId, results, prizePool).catch(err => {
        console.error(`[TournamentManager] Failed to persist results for ${tournamentId}:`, err);
      });
    };

    this.tournaments.set(config.id, tournament);
    return tournament;
  }

  /**
   * トーナメント完了時のDB操作: 賞金支払い + 結果保存 + ステータス更新
   */
  private async persistTournamentResults(tournamentId: string, results: TournamentResult[], prizePool: number): Promise<void> {
    await prisma.$transaction(async (tx) => {
      // 1. 結果レコード保存
      // 二重実行時は (tournamentId, userId) のユニーク制約違反で全体がロールバックされ、賞金は二重に払われない
      await tx.tournamentResult.createMany({
        data: results.map(r => ({
          tournamentId,
          userId: r.odId,
          position: r.position,
          prize: r.prize,
          reentries: r.reentries,
        })),
      });

      // 2. 入賞者への賞金支払い
      const paid = results.filter(r => r.prize > 0);
      for (const r of paid) {
        await tx.bankroll.update({
          where: { userId: r.odId },
          data: { balance: { increment: r.prize } },
        });
      }
      await tx.transaction.createMany({
        data: paid.map(r => ({
          userId: r.odId,
          type: 'TOURNAMENT_PRIZE' as const,
          amount: r.prize,
        })),
      });

      // 3. トーナメントステータス更新
      await tx.tournament.update({
        where: { id: tournamentId },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          prizePool,
        },
      });
    }, { timeout: 30_000 }); // 既定の5秒では大人数のときに P2028 で失敗し得る

    console.log(`[TournamentManager] Results persisted for tournament ${tournamentId}: ${results.length} entries`);

    // 4. 優勝バッジ付与（fire-and-forget、トランザクション外）
    const winner = results.find(r => r.position === 1);
    if (winner) {
      try {
        await awardTournamentBadge(winner.odId, 'tournament_no1');
        console.log(`[TournamentManager] Awarded tournament_no1 to ${winner.odId} (tournament ${tournamentId})`);
      } catch (err) {
        console.error(`[TournamentManager] Failed to award tournament_no1 to ${winner.odId}:`, err);
      }
    }
  }

  /**
   * トーナメントを取得
   */
  getTournament(tournamentId: string): TournamentInstance | undefined {
    return this.tournaments.get(tournamentId);
  }

  /**
   * キャッシュ用 TableManager に無い卓ID（トーナメント卓）を解決する
   */
  findTableInstanceByTableId(tableId: string): TableInstance | undefined {
    for (const tournament of this.tournaments.values()) {
      const table = tournament.getTable(tableId);
      if (table) return table;
    }
    return undefined;
  }

  /**
   * プレイヤーが参加中のトーナメントIDを取得
   */
  getPlayerTournament(odId: string): string | undefined {
    return this.playerTournaments.get(odId);
  }

  /**
   * プレイヤーがトーナメント卓に「着席中」か（リング戦参加可否の判定用）。
   *
   * playerTournaments のトラッキングはトーナメント完了時にしかクリアされないため、
   * 単に getPlayerTournament の有無で判定すると、バスト（eliminated）後もトーナメント
   * 終了までリング戦に参加できなくなる。eliminated はテーブルから外れているので false を
   * 返し、リング戦への参加を許可する。
   *
   * リエントリーでトーナメント卓に戻る際は tournament:request_state 側でリング戦から
   * 強制離席されるため、リング戦に着席したままトーナメント卓へ二重着席することはない。
   */
  isPlayerSeatedInTournament(odId: string): boolean {
    const tournamentId = this.playerTournaments.get(odId);
    if (!tournamentId) return false;
    const player = this.tournaments.get(tournamentId)?.getPlayer(odId);
    if (!player) return false;
    return player.status !== 'eliminated';
  }

  /**
   * プレイヤーをトーナメントに関連付け
   */
  setPlayerTournament(odId: string, tournamentId: string): void {
    this.playerTournaments.set(odId, tournamentId);
  }

  /**
   * プレイヤーのトーナメント関連付けを解除
   */
  removePlayerFromTracking(odId: string): void {
    this.playerTournaments.delete(odId);
  }

  /**
   * ロビー用のトーナメント一覧を取得
   */
  getActiveTournaments(): TournamentLobbyInfo[] {
    const list: TournamentLobbyInfo[] = [];
    for (const tournament of this.tournaments.values()) {
      const status = tournament.getStatus();
      if (status !== 'completed' && status !== 'cancelled') {
        list.push(tournament.getLobbyInfo());
      }
    }
    return list;
  }

  /**
   * 全トーナメント一覧（完了済み含む）
   */
  getAllTournaments(): TournamentLobbyInfo[] {
    return Array.from(this.tournaments.values()).map(t => t.getLobbyInfo());
  }

  /**
   * 完了済みトーナメントのクリーンアップ（メモリ解放）
   */
  cleanupCompleted(): void {
    for (const [id, tournament] of this.tournaments) {
      const status = tournament.getStatus();
      if (status === 'completed' || status === 'cancelled') {
        this.tournaments.delete(id);
      }
    }
  }

  /**
   * マネージャーの停止（サーバーシャットダウン時）
   */
  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}
