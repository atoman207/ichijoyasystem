import type { Metadata } from "next";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageMaps, canReadStoreRecords, canSeeAllStores } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toDateKey } from "@/lib/format";
import { missingMapRows } from "@/lib/maps/missing";
import { ZENRIN_GIS } from "@/lib/maps/purpose";
import { MAP_TABLES } from "@/lib/maps/store";
import { missingTables } from "@/lib/db/supabase";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { MapBulkRegister, type BulkMapRow } from "@/components/maps/MapBulkRegister";
import { Card, LinkButton, Note, PageHeader, Pager, Select, paginate } from "@/components/ui";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const metadata: Metadata = { title: "住宅地図のまとめて登録" };

const PRIORITY_LABEL = { 1: "今後の予定あり", 2: "進行中の案件あり", 3: "最近の取引" } as const;
const PAGE_SIZE = 40;

/**
 * 住宅地図のまとめて登録 (src/lib/maps/missing.ts の未登録の一覧 + src/components/maps/MapBulkRegister.tsx)。
 * 住宅地図のない お客様の住所・施工場所 を 今後の予定 → 進行中の案件 → 最近の取引 の順に並べ、
 * 1 行ずつ ゼンリン GIS で出力した PDF・画像をその行に登録する (ファイル名を付け直したり、ファイルを預けたりしなくてよい)。
 * 見られる行は顧客情報の閲覧の範囲 (canReadStoreRecords)。登録の権限はサーバー (/api/maps/documents の canEditRecordMap)
 */
export default async function MapRegisterPage({ searchParams }: { searchParams: Promise<{ store?: string; scope?: string; page?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const reader = policyReader(db, user);
  const today = toDateKey(new Date());
  const storeIds = new Set(db.stores.map((s) => s.id));
  const store = sp.store === "all" ? "" : sp.store && storeIds.has(sp.store) ? sp.store : canSeeAllStores(user) ? "" : user.storeId;
  const scope = sp.scope === "all" ? "all" : "priority";
  const stores = new Map(db.stores.map((s) => [s.id, s.shortName || s.name]));
  const tablesMissing = missingTables().filter((t) => MAP_TABLES.includes(t));
  const all = missingMapRows(db, today, { scope }).filter((r) => (!store || r.storeId === store) && canReadStoreRecords(reader, r.storeId));
  const paged = paginate(all, sp.page, PAGE_SIZE);
  const rows: BulkMapRow[] = paged.items.map((r) => ({
    key: `${r.kind}:${r.targetId}`,
    targetType: r.kind,
    targetId: r.targetId,
    customerCode: r.customerCode,
    customerName: r.customerName,
    customerHref: r.kind === "order" ? `/orders/${r.targetId}` : `/customers/${r.targetId}`,
    address: r.address,
    searchText: r.searchText || r.address,
    store: stores.get(r.storeId) ?? r.storeId,
    priorityLabel: PRIORITY_LABEL[r.priority],
    detail: [r.nextDate ? `次の予定 ${Number(r.nextDate.slice(5, 7))}/${Number(r.nextDate.slice(8, 10))} ${r.nextTitle ?? ""}`.trim() : "", r.openCase ? `進行中 ${r.openCase}` : "", !r.nextDate && !r.openCase && r.lastTrade ? `最後の取引 ${r.lastTrade}` : ""].filter(Boolean).join(" ・ "),
  }));
  const spRecord = { store: sp.store, scope: sp.scope };

  return (
    <div>
      <PageHeader
        title="住宅地図のまとめて登録"
        description="住宅地図のないお客様の住所 (施工場所) を、予定の近い順に並べています。1 行ずつ、ゼンリン GIS で出力した地図をその行に登録します。"
        back={canManageMaps(user) ? { href: "/maps", label: "地図・住宅地図" } : undefined}
      />
      {tablesMissing.length > 0 && <div className="mb-4"><Note tone="warn">地図の表がまだデータベースにないため、登録できません。システムの更新のあとに使えます。</Note></div>}
      <div className="mb-4 space-y-2">
        <Note tone="accent">
          <span className="font-semibold">1 件の流れ</span>: ① 行の「住所をコピー」を押す → ② ゼンリン GIS の地点検索の欄に貼り付けて検索し、結果を押して地図を出す → 「印刷」で用紙 (A4・ヨコなど)・縮尺・用途 (社内の資料なら「内部利用」) を選び「プレビュー」→「同意して出力する」で PDF を保存 → ③ 保存した PDF をこの画面のその行に落とす (または「ファイルを選ぶ」)。
          「画像出力」を使うときは、地図を右クリック →「画像をコピー」して、この画面に戻って Ctrl+V で貼り付けます。登録した行は緑になり、次の行が選ばれます。
        </Note>
        <p className="text-xs text-ink-3">同じ番地のご家族・同じ現場は 1 行にまとめています (1 枚の地図が、同じ番地のお客様・案件・予定のすべてに表示されます)。取引停止のお客様と、番地のない住所は一覧に入れていません。</p>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <AutoApplyForm action="/maps/register" className="flex flex-wrap items-center gap-2" label="住宅地図の未登録の絞り込み" testId="map-register-filter">
          <Select name="store" defaultValue={store || "all"} aria-label="店舗" className="field w-auto">
            <option value="all">全店舗</option>
            {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
          <Select name="scope" defaultValue={scope} aria-label="対象" className="field w-auto">
            <option value="priority">今後の予定・進行中の案件があるお客様</option>
            <option value="all">すべてのお客様 (最近の取引の順)</option>
          </Select>
        </AutoApplyForm>
        {canManageMaps(user) && (
          <LinkButton href={`/api/maps/missing?scope=${scope}`} variant="ghost" size="sm">
            この一覧を CSV で書き出す
          </LinkButton>
        )}
      </div>
      {rows.length === 0 ? (
        <Card>
          <p className="text-sm text-ink-2">住宅地図の登録が必要なお客様はありません{scope === "priority" ? " (今後の予定・進行中の案件があるお客様)" : ""}。</p>
        </Card>
      ) : (
        <>
          <MapBulkRegister rows={rows} zenrinUrl={ZENRIN_GIS.url} />
          <Pager paged={paged} path="/maps/register" sp={spRecord} />
        </>
      )}
    </div>
  );
}
