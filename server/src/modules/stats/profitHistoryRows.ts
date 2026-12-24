// 収支推移グラフ用に、ハンドごとの収支を古い順に読む
// - キャッシュ: トナメ外で、プライベート卓（練習卓を含む）以外
// - プライベート: プライベート卓（練習卓を含む、トナメ外）

import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database.js';
import type { ProfitHistoryRow } from './profitHistory.js';

type PrivateRow = ProfitHistoryRow & { createdAt: Date };

// userId が座ったプライベート卓のハンド（古い順）。
// プライベート卓のハンドは全体でも少ないので、先に isPrivate 側から id を取り、
// その id 群と userId で HandHistoryPlayer を1回だけ引く。
// （JOIN で書くとプランナーが userId 側から引いてユーザーの全ハンドのヒープを読み、数秒〜数十秒かかる）
async function loadPrivateRows(userId: string): Promise<PrivateRow[]> {
  const hands = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "HandHistory" WHERE "isPrivate" AND "tournamentId" IS NULL
  `);
  if (hands.length === 0) return [];
  return prisma.$queryRaw<PrivateRow[]>(Prisma.sql`
    SELECT "createdAt", "profit", "finalHand", "allInEVProfit"
    FROM "HandHistoryPlayer"
    WHERE "userId" = ${userId} AND "handHistoryId" = ANY(${hands.map(h => h.id)})
    ORDER BY "createdAt" ASC
  `);
}

export async function loadCashProfitHistoryRows(userId: string): Promise<ProfitHistoryRow[]> {
  // カバリングインデックス (userId, tournamentId, createdAt, profit, finalHand, allInEVProfit)
  // の index-only scan に乗せるため raw SQL を使う。Prisma の findMany は select 指定でも
  // 暗黙に id を SELECT に含めるため index-only にならず、数万ハンド級ユーザーで
  // ヒープランダム読みが50秒超かかる。
  // プライベート卓のハンドは handHistoryId がインデックスに無いため、createdAt（親と同値の非正規化コピー）で除く
  const privateTimes = (await loadPrivateRows(userId)).map(r => r.createdAt.getTime());
  const rows = await prisma.$queryRaw<PrivateRow[]>(Prisma.sql`
    SELECT "createdAt", "profit", "finalHand", "allInEVProfit"
    FROM "HandHistoryPlayer"
    WHERE "userId" = ${userId} AND "tournamentId" IS NULL
    ORDER BY "createdAt" ASC
  `);
  const exclude = new Set(privateTimes);
  return rows.filter(r => !exclude.has(r.createdAt.getTime())).map(toHistoryRow);
}

export async function loadPrivateProfitHistoryRows(userId: string): Promise<ProfitHistoryRow[]> {
  return (await loadPrivateRows(userId)).map(toHistoryRow);
}

function toHistoryRow({ profit, finalHand, allInEVProfit }: PrivateRow): ProfitHistoryRow {
  return { profit, finalHand, allInEVProfit };
}
