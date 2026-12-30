/// <reference types="node" />
/**
 * HandHistoryPlayer を VACUUM (ANALYZE) し、ランキング・収支グラフ・ハンド履歴の件数を
 * index-only scan だけで読める状態に戻す
 *
 * index-only scan は「全行が可視」と記録されたページしか本体の読み取りを省けない。この記録を付けるのは
 * VACUUM だけで、追記が中心のこのテーブルでは自動 VACUUM が（既定では行数の約20%が増えるまで）始まらず、
 * 新しい行ほど本体もディスクから読むことになる。
 *
 * 読み書きはブロックしないが、実行中はディスク負荷が上がるため、人の少ない時間に実行する。
 * スキーマと設定は変更しない。Ctrl-C で止められる。途中で止めてもデータは壊れず、もう一度実行すればよい。
 * 本番で --apply する前に、Railway で Postgres のバックアップを取る。
 *
 * 実行:
 *   cd server && npx tsx scripts/vacuum-hand-history-player.ts --prod            # 状態の表示のみ
 *   cd server && npx tsx scripts/vacuum-hand-history-player.ts --prod --apply    # 実行
 */
import { config } from 'dotenv';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { PrismaClient } from '@prisma/client';

config({ path: join(dirname(fileURLToPath(import.meta.url)), '..', '.env') });

const TABLE = 'HandHistoryPlayer';

const isProd = process.argv.includes('--prod');
const apply = process.argv.includes('--apply');

if (isProd && !process.env.DATABASE_PROD_PUBLIC_URL) {
  console.error('ERROR: DATABASE_PROD_PUBLIC_URL が .env に設定されていません');
  process.exit(1);
}

// SET をセッションに効かせるため接続を1本に固定する
function singleConnectionUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}connection_limit=1`;
}
const baseUrl = isProd ? process.env.DATABASE_PROD_PUBLIC_URL! : process.env.DATABASE_URL!;
const prisma = new PrismaClient({ datasources: { db: { url: singleConnectionUrl(baseUrl) } } });

type TableState = {
  pages: number;
  visiblePages: number;
  liveRows: bigint;
  deadRows: bigint;
  insertedSinceVacuum: bigint;
  lastVacuum: Date | null;
  lastAutovacuum: Date | null;
};

// カタログと統計情報だけを読むので、テーブル本体は走査しない。
// relallvisible は前回の VACUUM / ANALYZE 時点の値で、以降に空きページへ書かれた行を反映しない
async function readState(): Promise<TableState> {
  const [state] = await prisma.$queryRaw<TableState[]>`
    SELECT (pg_relation_size(c.oid) / current_setting('block_size')::int)::int AS pages,
      c.relallvisible AS "visiblePages",
      s.n_live_tup AS "liveRows", s.n_dead_tup AS "deadRows", s.n_ins_since_vacuum AS "insertedSinceVacuum",
      s.last_vacuum AS "lastVacuum", s.last_autovacuum AS "lastAutovacuum"
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_stat_user_tables s ON s.relid = c.oid
    WHERE n.nspname = 'public' AND c.relname = ${TABLE}`;
  if (!state) throw new Error(`テーブル ${TABLE} が見つかりません`);
  return state;
}

function printState(label: string, s: TableState): void {
  const rest = Math.max(0, s.pages - s.visiblePages);
  const pct = s.pages > 0 ? ((rest / s.pages) * 100).toFixed(1) : '0.0';
  console.log(`=== ${label} ===`);
  console.log(`  本体の読み取りを省けないページ: 約 ${rest} / ${s.pages} (${pct}%)`);
  console.log('    ※ 前回の VACUUM / ANALYZE 時点の記録との差なので、実際はこれより多いことがある');
  console.log(`  行数: ${s.liveRows}（不要になった行 ${s.deadRows}、前回の VACUUM 以降の追加 ${s.insertedSinceVacuum}）`);
  console.log(`  最後の VACUUM: 手動 ${s.lastVacuum?.toISOString() ?? '-'} / 自動 ${s.lastAutovacuum?.toISOString() ?? '-'}`);
}

async function main() {
  console.log(
    `${isProd ? '🔗 本番DB' : '💻 ローカルDB'} / ` +
      `${apply ? '🔧 実行モード' : '👀 状態の表示のみ（変更しません。実行は --apply）'}\n`,
  );

  printState('現在の状態', await readState());

  if (!apply) {
    if (isProd) console.log('\n⚠️  --apply の前に、Railway で Postgres のバックアップを取ってください');
    return;
  }

  await prisma.$executeRawUnsafe('SET statement_timeout = 0');
  // 自動 VACUUM と同じ間隔で休みを入れ、プレイ中のクエリへの影響を抑える
  await prisma.$executeRawUnsafe('SET vacuum_cost_delay = 2');
  // 既定ではスクリプトを止めてもサーバー側の VACUUM が続くため、接続が切れたら10秒以内に中止させる
  await prisma.$executeRawUnsafe("SET client_connection_check_interval = '10s'");

  const started = Date.now();
  console.log(`\n▶ VACUUM (ANALYZE) ${TABLE} を実行中...`);
  // TRUNCATE false: 末尾の空きページを返す処理だけは短い排他ロックを取るため行わない
  // PARALLEL 0: 並列処理は共有メモリ（/dev/shm）を使い、本番では不足のエラー（53100）が出ているため行わない
  await prisma.$executeRawUnsafe(`VACUUM (ANALYZE, TRUNCATE false, PARALLEL 0) "${TABLE}"`);
  console.log(`  完了 (${Math.round((Date.now() - started) / 1000)}s)\n`);

  printState('実行後の状態', await readState());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
