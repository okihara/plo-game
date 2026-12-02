// 収支推移グラフ用に、キャッシュゲーム（トナメ外）のハンドごとの収支を古い順に読む

import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import type { ProfitHistoryRow } from './profitHistory.js';

export function loadCashProfitHistoryRows(userId: string): Promise<ProfitHistoryRow[]> {
  // カバリングインデックス (userId, tournamentId, createdAt, profit, finalHand, allInEVProfit)
  // の index-only scan に乗せるため raw SQL を使う。Prisma の findMany は select 指定でも
  // 暗黙に id を SELECT に含めるため index-only にならず、数万ハンド級ユーザーで
  // ヒープランダム読みが50秒超かかる。
  return prisma.$queryRaw<ProfitHistoryRow[]>(
    Prisma.sql`
      SELECT "profit", "finalHand", "allInEVProfit"
      FROM "HandHistoryPlayer"
      WHERE "userId" = ${userId} AND "tournamentId" IS NULL
      ORDER BY "createdAt" ASC
    `,
  );
}
