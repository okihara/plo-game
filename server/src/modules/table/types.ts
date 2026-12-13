// TableInstance用型定義

import { Socket } from 'socket.io';
import type { PlayerProfile } from '@plo/shared';

// ゲームモード（キャッシュゲーム / トーナメント）
export type GameMode = 'cash' | 'tournament';

/**
 * テーブルライフサイクルコールバック
 * キャッシュゲームとトーナメントで異なる振る舞いを外部から注入する
 */
export interface TableLifecycleCallbacks {
  /**
   * プレイヤーがバスト（チップ0）した時の処理
   * - キャッシュゲーム: table:busted通知 → unseat → cashOut
   * - トーナメント: 順位記録 → リバイ提示 or 脱落処理
   * @param chipsAtHandStart 当該ハンド開始時のチップ（同時バスト時の順位決定に使用）
   * @returns true: TableInstanceがunseatPlayerを呼ぶ, false: 呼び出し側が管理
   */
  onPlayerBusted: (
    odId: string,
    seatIndex: number,
    socket: Socket | null,
    chipsAtHandStart: number
  ) => boolean;

  /**
   * ハンド完了後のチップ精算処理
   * - キャッシュゲーム: 何もしない（離席時にcashOut）
   * - トーナメント: チップをトーナメントエントリに同期
   */
  onHandSettled?: (seatChips: { odId: string; seatIndex: number; chips: number }[]) => void;

  /**
   * バスト処理完了後のコールバック（onPlayerBusted ループ完了後に1回呼ばれる）
   * - トーナメント: pendingBusts の一括順位確定・フェーズ遷移を実行
   */
  onBustsProcessed?: () => void;

  /**
   * ハンド結果の表示待ちが終わった後のコールバック
   * - トーナメント: テーブルバランス調整やファイナルテーブル形成を実行
   */
  onHandPresentationComplete?: () => void;

  /**
   * 次のハンドを始めてよいか。false の間は卓を止めて待つ（ハンド中のハンドは止めない）
   * - トーナメント: FT 形成待ちの間は false（全卓のハンドが終わるのを待つため）
   */
  canStartNextHand?: () => boolean;
}

export interface SeatInfo {
  odId: string;
  odName: string; // username（内部用: ログ・履歴・管理画面。他プレイヤーへの表示は profile.name）
  profile: PlayerProfile; // 着席時に確定した公開プロフィール（中身はテーブル層では解釈しない）
  socket: Socket | null;
  chips: number;
  buyIn: number;
  waitingForNextHand: boolean; // ハンド中に着席した場合、次のハンドから参加
  leftForFastFold?: boolean; // FastFold移動済み（表示用に席情報を残す）
  /**
   * 直前の手動アクションから連続でタイムアウトした回数。
   * 手番が回ってきたときの持ち時間短縮（牛歩対策）に使う。
   * 手動アクション成功で 0 にリセットされる。
   */
  consecutiveTimeouts: number;
  /**
   * 最後に SB/BB を払ってから何ハンド経ったか（0=直前ハンドで払った）。
   * トーナメントのテーブル移動で引き継ぎ、移動先の席選びに使う。未定義=記録なし（新規着席）。
   */
  handsSinceBlind?: number;
}

// ダッシュボード用：送信メッセージログ
export interface MessageLog {
  timestamp: number;
  event: string;
  target: 'all' | string; // 'all' = broadcast, string = playerId
  data: unknown;
}

// ダッシュボード用：待機中のアクションリクエスト
export interface PendingAction {
  playerId: string;
  playerName: string;
  seatNumber: number;
  validActions: { action: string; minAmount: number; maxAmount: number }[];
  requestedAt: number;
  /** requestedAt からの持ち時間。ポーズ再開時は残り時間に置き換わる */
  timeoutMs: number;
  /** この手番に最初に与えた持ち時間。ポーズ再開後も変えず、クライアントのタイマーリングの分母に使う */
  totalTimeoutMs: number;
}

/**
 * コーチング機能（ポーズ・ハンドオープン）の状態。
 * プライベートキャッシュ卓のみで意味を持つ。
 * ClientGameState への反映は StateTransformer が行う。
 */
export interface CoachingInfo {
  isPaused: boolean;
  /** コーチング機能を操作できるプレイヤー（プライベート卓の作成者）。いない卓では null */
  ownerOdId: string | null;
  /** 練習卓（毎ハンド全員のスタックが同額に戻る）か */
  isPractice: boolean;
  /** 自動解除の時刻（UNIXタイムスタンプ、ミリ秒）。ポーズ中のみ */
  pausedUntil: number | null;
  /** ハンド完了時に全員のホールカードを公開する */
  revealAllHands: boolean;
}

// ダッシュボード用：ゲーム状態デバッグ情報
export interface DebugState {
  messageLog: MessageLog[];
  pendingAction: PendingAction | null;
  gamePhase: string;
}

// 管理ダッシュボード用：シート詳細情報
export interface AdminSeat {
  seatNumber: number;
  odId: string;
  odName: string;
  chips: number;
  isConnected: boolean;
  folded: boolean;
  isAllIn: boolean;
  position: string;
  currentBet: number;
  totalBetThisRound: number;
  hasActed: boolean;
  isSittingOut: boolean;
  buyIn: number;
  waitingForNextHand: boolean;
}
