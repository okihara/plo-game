import { describe, it, expect } from 'vitest';
import { BotClient } from '../BotClient.js';

function onlinePlayer(seat: number) {
  return {
    odId: `p${seat}`,
    profile: { name: `p${seat}` },
    seatNumber: seat,
    chips: 1000,
    currentBet: 0,
    folded: false,
    isAllIn: false,
    hasActed: false,
    isConnected: true,
    cards: [],
  };
}

describe('BotClient - 9 席卓（トナメの FT）', () => {
  it('AI に渡す状態に 9 席すべてが入り、席番号 8 の自席にホールカードが入る', () => {
    const bot = new BotClient({ serverUrl: 'http://localhost', name: 'bot', avatarUrl: null }) as any;
    const holeCards = [
      { rank: 'A', suit: 's' }, { rank: 'K', suit: 's' },
      { rank: 'Q', suit: 'h' }, { rank: 'J', suit: 'h' },
    ];
    bot.seatNumber = 8;
    bot.holeCards = holeCards;
    bot.gameState = {
      players: [0, 1, 2, null, 4, 5, 6, null, 8].map(s => (s === null ? null : onlinePlayer(s))),
      communityCards: [],
      pot: 0,
      currentStreet: 'preflop',
      dealerSeat: 6,
      currentBet: 0,
      minRaise: 0,
      smallBlind: 1,
      bigBlind: 2,
      variant: 'plo',
      ante: 0,
      bringIn: 0,
      chipUnit: 1,
    };

    const state = bot.buildGameStateForAI();

    expect(state.players).toHaveLength(9);
    expect(state.players[8].holeCards).toEqual(holeCards);
    // 席番号 6〜8 の相手も見えている
    expect(state.players[6].chips).toBe(1000);
  });
});
