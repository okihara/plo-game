import type { NameplateDecoration } from './profile';

export type Suit = 'h' | 'd' | 'c' | 's'; // hearts, diamonds, clubs, spades
export type Rank = '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'T' | 'J' | 'Q' | 'K' | 'A';

export interface Card {
  rank: Rank;
  suit: Suit;
  isUp?: boolean;  // Stud: true=表向き, false=裏向き（PLO: undefined）
}

/** Stud: holeCardsから表向きカードのみ抽出（配布順維持） */
export function getUpCards(cards: Card[]): Card[] {
  return cards.filter(c => c.isUp === true);
}

export type GameVariant = 'plo' | 'plo5' | 'plo6' | 'stud' | 'razz' | 'limit_2-7_triple_draw' | 'no_limit_2-7_single_draw' | 'limit_holdem' | 'omaha_hilo' | 'plo_hilo' | 'stud_hilo' | 'plo_double_board_bomb' | 'big_o';

// --- Variant Config ---

export type VariantFamily = 'omaha' | 'holdem' | 'stud' | 'draw';
export type BettingStructure = 'pot_limit' | 'fixed_limit' | 'no_limit';

export interface VariantConfig {
  family: VariantFamily;
  betting: BettingStructure;
  usesCommunityCards: boolean;
  holeCardCount: number;
  maxDraws: number;
  usesBringIn: boolean;
}

export const VARIANT_CONFIGS: Record<GameVariant, VariantConfig> = {
  plo:                          { family: 'omaha',  betting: 'pot_limit',   usesCommunityCards: true,  holeCardCount: 4, maxDraws: 0, usesBringIn: false },
  plo5:                         { family: 'omaha',  betting: 'pot_limit',   usesCommunityCards: true,  holeCardCount: 5, maxDraws: 0, usesBringIn: false },
  plo6:                         { family: 'omaha',  betting: 'pot_limit',   usesCommunityCards: true,  holeCardCount: 6, maxDraws: 0, usesBringIn: false },
  limit_holdem:                 { family: 'holdem', betting: 'fixed_limit', usesCommunityCards: true,  holeCardCount: 2, maxDraws: 0, usesBringIn: false },
  stud:                         { family: 'stud',   betting: 'fixed_limit', usesCommunityCards: false, holeCardCount: 7, maxDraws: 0, usesBringIn: true },
  razz:                         { family: 'stud',   betting: 'fixed_limit', usesCommunityCards: false, holeCardCount: 7, maxDraws: 0, usesBringIn: true },
  'limit_2-7_triple_draw':     { family: 'draw',   betting: 'fixed_limit', usesCommunityCards: false, holeCardCount: 5, maxDraws: 3, usesBringIn: false },
  'no_limit_2-7_single_draw':  { family: 'draw',   betting: 'no_limit',   usesCommunityCards: false, holeCardCount: 5, maxDraws: 1, usesBringIn: false },
  omaha_hilo:                   { family: 'omaha',  betting: 'fixed_limit', usesCommunityCards: true,  holeCardCount: 4, maxDraws: 0, usesBringIn: false },
  plo_hilo:                     { family: 'omaha',  betting: 'pot_limit',   usesCommunityCards: true,  holeCardCount: 4, maxDraws: 0, usesBringIn: false },
  stud_hilo:                    { family: 'stud',   betting: 'fixed_limit', usesCommunityCards: false, holeCardCount: 7, maxDraws: 0, usesBringIn: true },
  plo_double_board_bomb:        { family: 'omaha',  betting: 'pot_limit',   usesCommunityCards: true,  holeCardCount: 4, maxDraws: 0, usesBringIn: false },
  big_o:                        { family: 'omaha',  betting: 'pot_limit',   usesCommunityCards: true,  holeCardCount: 5, maxDraws: 0, usesBringIn: false },
};

export function getVariantConfig(variant: GameVariant): VariantConfig {
  return VARIANT_CONFIGS[variant];
}

/** UI 表示用の variant 略称（テーブル中央通知・タイトルバー等で共通利用） */
export const VARIANT_DISPLAY_NAMES: Record<GameVariant, string> = {
  plo: 'PLO',
  plo5: 'PLO5',
  plo6: 'PLO6',
  limit_holdem: 'FLH',
  stud: 'Stud',
  razz: 'Razz',
  'limit_2-7_triple_draw': '2-7 TD',
  'no_limit_2-7_single_draw': 'NL 2-7 SD',
  omaha_hilo: 'FLO8',
  plo_hilo: 'PLO8',
  stud_hilo: 'Stud Hi-Lo',
  plo_double_board_bomb: 'DBBP',
  big_o: 'Big-O',
};

/** トーナメントロビー / HUD で variant を区別表示するためのバッジ背景色。
 *  デフォルトの 'plo' はバッジ非表示（エントリ無し）。エントリのある variant のみ
 *  TournamentHUD / TournamentList などでカラーバッジが描画される。
 *  バッジに表示する文字列は `VARIANT_DISPLAY_NAMES` を参照する。
 *  値は Tailwind のクラス名。 */
export const VARIANT_BADGE_BG: Partial<Record<GameVariant, string>> = {
  plo5:                  'bg-violet-700',
  plo6:                  'bg-indigo-700',
  plo_hilo:              'bg-amber-700',
  plo_double_board_bomb: 'bg-rose-700',
  big_o:                 'bg-emerald-700',
};

/** PokerStars Hand History のヘッダーで使う variant 名。
 *  公式表記に準拠（"Omaha Pot Limit" / "5 Card Omaha Pot Limit" など）。 */
export const VARIANT_POKERSTARS_LABEL: Record<GameVariant, string> = {
  plo: 'Omaha Pot Limit',
  plo5: '5 Card Omaha Pot Limit',
  plo6: '6 Card Omaha Pot Limit',
  limit_holdem: "Hold'em Limit",
  stud: '7 Card Stud',
  razz: 'Razz',
  'limit_2-7_triple_draw': '2-7 Triple Draw Limit',
  'no_limit_2-7_single_draw': '2-7 Single Draw No Limit',
  omaha_hilo: 'Omaha Hi/Lo Limit',
  plo_hilo: 'Omaha Hi/Lo Pot Limit',
  stud_hilo: '7 Card Stud Hi/Lo',
  plo_double_board_bomb: 'Omaha Pot Limit Double Board Bomb Pot',
  big_o: '5 Card Omaha Hi/Lo Pot Limit',
};

/** @deprecated Use getVariantConfig(variant).family === 'stud' */
export function isStudFamily(variant: GameVariant): boolean {
  return getVariantConfig(variant).family === 'stud';
}

/** @deprecated Use getVariantConfig(variant).family === 'draw' */
export function isDrawFamily(variant: GameVariant): boolean {
  return getVariantConfig(variant).family === 'draw';
}

/** @deprecated Use getVariantConfig(variant).family === 'holdem' */
export function isHoldemFamily(variant: GameVariant): boolean {
  return getVariantConfig(variant).family === 'holdem';
}

/** ドローフェーズのストリートかどうか（カードを捨てて引き直す） */
export function isDrawStreet(street: Street): boolean {
  return street === 'draw1' || street === 'draw2' || street === 'draw3';
}

/** ベッティングフェーズのストリートかどうか（Draw系） */
export function isDrawBettingStreet(street: Street): boolean {
  return street === 'predraw' || street === 'postdraw1' || street === 'postdraw2' || street === 'final';
}

export type Position = 'BTN' | 'SB' | 'BB' | 'UTG' | 'UTG1' | 'UTG2' | 'LJ' | 'HJ' | 'CO';

/**
 * プレイ人数 → BTN 起点・ブラインド順のポジションラベル列。
 *
 * ゲームエンジンのポジション割り当て（assignBlindPostingPositions）と、
 * ハンド履歴・OGP・PokerStars 形式などの表示系が共有する **唯一の定義**。
 * 片方だけ書き換えると同じハンドの卓上表示と履歴表示が食い違うため、必ずここを直す。
 *
 * 2人時の表記（'BTN/SB' か 'SB' か）は利用箇所で差があるため、この表は 3 人以上のみを持つ。
 */
export const POSITION_LABELS_BY_PLAYER_COUNT: Record<number, readonly Position[]> = {
  3: ['BTN', 'SB', 'BB'],
  // 4人時の中間席はエンジンの卓上表示に合わせて UTG（CO ではない）
  4: ['BTN', 'SB', 'BB', 'UTG'],
  5: ['BTN', 'SB', 'BB', 'UTG', 'CO'],
  6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
  7: ['BTN', 'SB', 'BB', 'UTG', 'UTG1', 'HJ', 'CO'],
  8: ['BTN', 'SB', 'BB', 'UTG', 'UTG1', 'LJ', 'HJ', 'CO'],
  9: ['BTN', 'SB', 'BB', 'UTG', 'UTG1', 'UTG2', 'LJ', 'HJ', 'CO'],
};

/**
 * 卓の最大席数（9-max）。席番号は 0 〜 MAX_TABLE_SEAT_COUNT - 1 の範囲に収まる。
 * ハンド共有トークンの席番号チェックなど、席番号の妥当性判定はここを基準にする。
 */
export const MAX_TABLE_SEAT_COUNT = 9;

/** 席順のポジション配列（6-max）。POSITIONS[(seatIndex - dealerPosition + 6) % 6] でポジションが求まる */
export const POSITIONS: Position[] = [...POSITION_LABELS_BY_PLAYER_COUNT[6]!];

/** 席順のポジション配列（9-max） */
export const POSITIONS_9: Position[] = [...POSITION_LABELS_BY_PLAYER_COUNT[9]!];

/** 席数に応じたリング配列。getRingPositions(n)[(seatIndex - dealerPosition + n) % n] でポジションが求まる */
export function getRingPositions(seatCount: number): Position[] {
  const labels = POSITION_LABELS_BY_PLAYER_COUNT[seatCount];
  return labels ? [...labels] : POSITIONS;
}

/**
 * ハンド履歴表示用: 席番号を BTN 起点で並べるときの法（modulo）。
 * 席数が保存されていない旧データのために、登場する席番号とディーラー位置から推定する。
 * 法が「最大 seatIndex + 1」以上であれば循環順序は法の値によらず同一なので、
 * 6-max の過去データの表示は変わらず、9-max（seat 6-8 を含む）も正しく並ぶ。
 */
export function getSeatRingModulo(dealerPosition: number, allSeats: readonly number[]): number {
  return Math.max(6, dealerPosition + 1, ...allSeats.map(s => s + 1));
}

/**
 * 席番号をディーラー起点のリング順で比較する比較関数を作る。
 * ハンド履歴・OGP・PokerStars 形式の並び替えはすべてこれを使う。
 *
 * @param shift 起点のずらし幅。0 = BTN 起点、1 = SB 起点
 */
export function createSeatRingComparator(
  dealerPosition: number,
  allSeats: readonly number[],
  shift: number = 0,
): (a: number, b: number) => number {
  const mod = getSeatRingModulo(dealerPosition, allSeats);
  const offset = (seat: number) => (((seat - dealerPosition - shift) % mod) + mod) % mod;
  return (a, b) => offset(a) - offset(b);
}

/** 席番号をディーラー起点のリング順に並べる。@see createSeatRingComparator */
export function sortSeatsFromDealer(
  allSeats: readonly number[],
  dealerPosition: number,
  shift: number = 0,
): number[] {
  return [...allSeats].sort(createSeatRingComparator(dealerPosition, allSeats, shift));
}

export interface PositionLabelOptions {
  /** 2人時のラベル（index 0 = ディーラー側）。既定は ['SB', 'BB'] */
  headsUp?: readonly [string, string];
  /** 人数が表にないとき 6-max の表へフォールバックするか。既定 true */
  fallbackTo6Max?: boolean;
}

/**
 * 席番号 → ポジションラベルの対応表を作る。1ハンド分をまとめて引くときはこちらを使う。
 * ディーラー不明（負値）や1人以下のときは空の Map を返す。
 */
export function getPositionLabelsBySeat(
  dealerPosition: number,
  allSeats: readonly number[],
  options?: PositionLabelOptions,
): Map<number, string> {
  const result = new Map<number, string>();
  if (dealerPosition < 0) return result;

  const uniqueSeats = [...new Set(allSeats)];
  const count = uniqueSeats.length;
  if (count <= 1) return result;

  const labels: readonly string[] | undefined = count === 2
    ? (options?.headsUp ?? ['SB', 'BB'])
    : POSITION_LABELS_BY_PLAYER_COUNT[count]
      ?? (options?.fallbackTo6Max === false ? undefined : POSITION_LABELS_BY_PLAYER_COUNT[6]);
  if (!labels) return result;

  sortSeatsFromDealer(uniqueSeats, dealerPosition).forEach((seat, index) => {
    const label = labels[index];
    if (label) result.set(seat, label);
  });
  return result;
}

/** 1席分のポジションラベル。見つからないときは空文字。@see getPositionLabelsBySeat */
export function getPositionLabel(
  seatPosition: number,
  dealerPosition: number,
  allSeats: readonly number[],
  options?: PositionLabelOptions,
): string {
  return getPositionLabelsBySeat(dealerPosition, allSeats, options).get(seatPosition) ?? '';
}

/** プライベート卓 HUD の各スタッツ。並び順は詳細表示の順 */
export const HUD_STAT_KEYS = [
  'vpip', 'pfr', 'threeBet', 'donk', 'checkRaise', 'bmcb',
  'foldTo3Bet', 'fourBet', 'foldTo4Bet',
  'cbet', 'threeBetCbet', 'foldToCbet',
  'raiseVsBet', 'foldToRaise',
  'bbFoldVsOpen', 'bb3BetVsOpen', 'steal',
] as const;
export type HudStatKey = typeof HUD_STAT_KEYS[number];

/** 回数（n）と機会数（d）。% はクライアントで n / d から出す */
export interface HudRatio {
  n: number;
  d: number;
}

/** プライベート卓 HUD（トナメ・ファストフォールド以外の卓で遊んだハンドの累計） */
export type PlayerHudStats = { hands: number } & Record<HudStatKey, HudRatio>;

export interface Player {
  id: number;
  name: string;
  position: Position;
  chips: number;
  holeCards: Card[];   // PLO: 4枚 / PLO5: 5枚 / Stud: 全カード配布順(isUpで表裏区別)
  currentBet: number;
  totalBetThisRound: number;
  folded: boolean;
  isAllIn: boolean;
  hasActed: boolean;
  isSittingOut: boolean;
  avatarId?: number;
  avatarUrl?: string | null;  // Twitter/OAuth profile image URL
  odId?: string;  // Online user ID (for stats lookup)
  isShowdown?: boolean;  // ショウダウン時にカードを表示
  nameplate?: NameplateDecoration;  // ネームプレート装飾（オンラインのみ、profile から転写）
  hud?: PlayerHudStats;  // プライベート卓 HUD（プライベート卓のみ）
}

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown'
  | 'third' | 'fourth' | 'fifth' | 'sixth' | 'seventh'
  | 'predraw' | 'draw1' | 'postdraw1' | 'draw2' | 'postdraw2' | 'draw3' | 'final';
export type Action = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin' | 'draw';

export interface GameAction {
  playerId: number;
  action: Action;
  amount: number;
  street?: Street;
  discardIndices?: number[];  // Triple Draw: ドロー時に捨てたカードのインデックス
  /** オンライン: 手番が来てから本人が操作するまでの時間（ms）。本人の操作のときだけ付く */
  thinkMs?: number;
  /** オンライン: 持ち時間切れによる自動アクション */
  timedOut?: boolean;
}

export interface HandRank {
  rank: number; // 1=ハイカード, 2=ワンペア, ... 9=ストレートフラッシュ
  name: string;
  highCards: number[];
}

export interface GameState {
  tableId?: string;       // オンライン: テーブルID（FF移動検知用）
  players: Player[];
  deck: Card[];
  communityCards: Card[];
  /** ダブルボード bomb pot 用。[board1, board2] が入る。
   *  bomb pot 進行中は boards[0] と communityCards を同期する（後方互換）。
   *  通常 variant では undefined。 */
  boards?: Card[][];
  pot: number;
  sidePots: { amount: number; eligiblePlayers: number[] }[];
  currentStreet: Street;
  dealerPosition: number;
  currentPlayerIndex: number;
  currentBet: number;
  minRaise: number;
  smallBlind: number;
  bigBlind: number;
  lastRaiserIndex: number;
  lastFullRaiseBet: number;  // フルレイズが発生した時の currentBet（リオープン判定用）
  handHistory: GameAction[];
  isHandComplete: boolean;
  winners: { playerId: number; amount: number; handName: string; hiLoType?: 'high' | 'low' | 'scoop' }[];
  rake: number;
  // Variant support
  variant: GameVariant;
  ante: number;              // Stud: アンテ額（PLO: 0）
  bringIn: number;           // Stud: ブリングイン額（PLO: 0）
  betCount: number;          // Fixed Limit: 現ストリートのベット回数
  maxBetsPerRound: number;   // Fixed Limit: 最大ベット回数/ストリート（通常4）
  discardPile?: Card[];      // Draw: 捨て札の山（ドロー時のデッキ補充用）
  maxDraws?: number;         // Draw: ドロー回数（1=Single Draw, 3=Triple Draw, デフォルト3）
  validActions?: { action: string; minAmount: number; maxAmount: number }[] | null; // クライアント側でサーバーから受信した有効アクション
  /** 最小チップ単位。
   *  - ポット分配時に各勝者の取り分をこの倍数に切り下げ、端数は最初の勝者へ寄せる
   *  - クライアントの bet スライダーが指定できる最小単位
   *  トーナメント=100、キャッシュ=undefined(1相当)。 */
  chipUnit?: number;
}
