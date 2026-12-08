import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import type { MaterialOrderCategory } from "@/lib/db/types";
import { canEditStockList, canManageOrderRules, canViewMaterialOrders } from "@/lib/auth/permissions";
import { deleteOrderMemoryEntry, saveDeliveryRules, saveOrderMemoryEntry, saveStockList } from "@/lib/actions/order-rules";
import { MATERIAL_CATEGORIES, MATERIAL_CATEGORY } from "@/lib/material-orders/plan";
import { readStockLists, stockListOf } from "@/lib/material-orders/stock-list";
import { readDeliveryRules } from "@/lib/purchase-delivery";
import { readOrderMemory } from "@/lib/material-orders/order-memory";
import { fmtDateTime } from "@/lib/format";
import { StockListEditor } from "@/components/material-orders/StockListEditor";
import { DeliveryRulesEditor } from "@/components/material-orders/DeliveryRulesEditor";
import { PendingButton } from "@/components/ui/PendingButton";
import { Card, CardHeader, Field, Input, LinkTabs, Note, PageHeader, Select, buttonClass } from "@/components/ui";

export const metadata: Metadata = { title: "在庫品一覧・納品先・発注単位" };
export const dynamic = "force-dynamic";

const TABS = ["stock", "delivery", "units"] as const;
type Tab = (typeof TABS)[number];

/**
 * 材料発注・発注書の設定 (お客様のご回答 2026-12-08「■3 ③⑤⑥」):
 * 店舗ごとの在庫品一覧 (一覧にある材料は在庫使用) / 発注書の納品先のきまり / 商品ごとの発注単位と発注先 (発注から覚えた内容)
 */
export default async function MaterialOrderSettingsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canViewMaterialOrders(user)) redirect("/");
  const db = getDb();
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as Tab) : "stock";
  const stores = db.stores.filter((s) => s.kind !== "hq" || canEditStockList(user, s.id));
  const storeId = stores.some((s) => s.id === sp.store) ? sp.store! : stores.some((s) => s.id === user.storeId) ? user.storeId : (stores[0]?.id ?? "");
  const store = db.stores.find((s) => s.id === storeId);
  const categories: [MaterialOrderCategory, string][] = MATERIAL_CATEGORIES.filter((c) => c !== "reform").map((c) => [c, MATERIAL_CATEGORY[c]]);
  const href = (patch: Record<string, string>) => `/material-orders/settings?${new URLSearchParams({ tab, ...(tab === "stock" ? { store: storeId } : {}), ...patch }).toString()}`;
  const rulesManager = canManageOrderRules(user);
  return (
    <div>
      <PageHeader title="在庫品一覧・納品先・発注単位" description="材料発注と発注書で使う決まりです。在庫品一覧にある材料は未発注に出ません。納品先と発注単位は発注書を作るときに自動で入ります (発注書の画面でいつでも変えられます)" back={{ href: "/material-orders", label: "材料発注" }} />
      <LinkTabs
        current={href({})}
        items={[
          { href: href({ tab: "stock" }), label: "店舗の在庫品一覧" },
          { href: `/material-orders/settings?tab=delivery`, label: "納品先のきまり" },
          { href: `/material-orders/settings?tab=units`, label: "発注単位・発注先" },
        ]}
      />
      {tab === "stock" && store && (
        <Card>
          <CardHeader title={`${store.name} の在庫品一覧`} description="一覧にある品目に当たる材料 (見積の明細から自動で出す材料) は「在庫使用」になり、未発注に出ません。在庫がなくなったときは、材料発注の行の「在庫がないので発注する」で発注の対象にします。品目名の言葉がすべて材料名・品番にあれば当たります (「引手」= すべての引手、「引手 S-186」= その引手だけ)。畳表は合志工場の在庫から使うため、もともと材料発注に出ません" />
          <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
            <input type="hidden" name="tab" value="stock" />
            <Field label="店舗">
              <Select name="store" defaultValue={storeId}>
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {readStockLists(db)[s.id] ? "" : " (既定の一覧)"}
                  </option>
                ))}
              </Select>
            </Field>
            <button type="submit" className={buttonClass("secondary", "md")}>
              表示
            </button>
          </form>
          {(() => {
            const list = stockListOf(db, storeId);
            const by = list.updatedBy ? db.users.find((u) => u.id === list.updatedBy)?.name : undefined;
            return (
              <>
                {list.saved && list.updatedAt && (
                  <p className="mb-2 text-[11px] text-ink-3">
                    最後の保存: {fmtDateTime(list.updatedAt)}
                    {by ? ` (${by})` : ""}
                  </p>
                )}
                {!canEditStockList(user, storeId) && <Note tone="neutral">この店舗の一覧は、その店舗の社員・店長・本部・管理者が変えられます。</Note>}
                <StockListEditor
                  key={storeId}
                  action={saveStockList}
                  storeId={storeId}
                  storeName={store.name}
                  items={list.items}
                  saved={list.saved}
                  others={stores.filter((s) => s.id !== storeId).map((s) => ({ id: s.id, name: s.name, items: stockListOf(db, s.id).items }))}
                  categories={categories}
                  canEdit={canEditStockList(user, storeId)}
                  returnTo={`/material-orders/settings?tab=stock&store=${encodeURIComponent(storeId)}`}
                />
              </>
            );
          })()}
        </Card>
      )}
      {tab === "delivery" && (
        <Card>
          <CardHeader title="発注書の納品先のきまり" description="発注書を作るとき、明細の品名・品番と仕入先から納品先を自動で入れます。上から順に、最初に当たったきまりを使います (仕入先を選んだきまりが先)。どれにも当たらなければ発注した店舗です。田中材木店の木材・内窓など現場直送もある材料は、発注書の画面の「現場へ直送」で切り替えます" />
          {!rulesManager && <Note tone="neutral">きまりは店長・本部・管理者が変えられます。</Note>}
          <DeliveryRulesEditor action={saveDeliveryRules} rules={readDeliveryRules(db).rules} suppliers={db.suppliers.filter((s) => s.active !== false).map((s) => ({ id: s.id, name: s.name }))} canEdit={rulesManager} returnTo="/material-orders/settings?tab=delivery" />
        </Card>
      )}
      {tab === "units" && <UnitsTab db={db} q={sp.q ?? ""} canEdit={rulesManager} />}
    </div>
  );
}

function UnitsTab({ db, q, canEdit }: { db: ReturnType<typeof getDb>; q: string; canEdit: boolean }) {
  const memory = readOrderMemory(db);
  const t = q.trim().normalize("NFKC");
  const entries = Object.entries(memory)
    .filter(([, m]) => !t || `${m.label} ${m.supplierName ?? ""}`.normalize("NFKC").includes(t))
    .sort((a, b) => b[1].lastAt.localeCompare(a[1].lastAt));
  const shown = entries.slice(0, 200);
  const suppliers = db.suppliers.filter((s) => s.active !== false);
  const returnTo = `/material-orders/settings?tab=units${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  return (
    <Card>
      <CardHeader title="商品ごとの発注単位・発注先" description="発注書を発行・送信すると、商品 (品番、なければ商品名) ごとの単位 (本・枚・巻・ケースなど) と発注先を覚え、次に同じ商品を発注書に入れるときに自動で入れます。ここで単位を直すと、そのあとの発注では直した単位のままにします" />
      <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="units" />
        <Field label="商品・発注先で探す">
          <Input name="q" defaultValue={q} placeholder="例: のぞみ177" />
        </Field>
        <button type="submit" className={buttonClass("secondary", "md")}>
          探す
        </button>
        <span className="text-xs text-ink-2">{entries.length} 件{entries.length > shown.length ? ` (新しい ${shown.length} 件を表示)` : ""}</span>
      </form>
      {!shown.length ? (
        <p className="text-sm text-ink-3">まだ覚えた商品はありません。発注書を発行・送信すると覚えます。</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {shown.map(([key, m]) => (
            <li key={key} className="flex flex-wrap items-end gap-2 px-3 py-2" data-testid="unit-row">
              <div className="min-w-[10rem] flex-1">
                <div className="font-semibold text-ink">{m.label}</div>
                <div className="text-[11px] text-ink-3">
                  {m.fixed ? "決めた単位" : "前回の発注"}: {m.lastQty !== undefined ? `${m.lastQty} ` : ""}
                  {m.unit} · {m.supplierName ?? "発注先なし"} · {m.count} 回 · {m.lastAt ? fmtDateTime(m.lastAt) : ""}
                </div>
              </div>
              {canEdit && (
                <>
                  <form action={saveOrderMemoryEntry} className="flex flex-wrap items-end gap-2">
                    <input type="hidden" name="key" value={key} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <label className="block">
                      <span className="text-[11px] text-ink-3">単位</span>
                      <input name="unit" defaultValue={m.unit} className="field h-9 w-24 py-1 text-sm" maxLength={10} />
                    </label>
                    <label className="block">
                      <span className="text-[11px] text-ink-3">発注先</span>
                      <select name="supplierId" defaultValue={m.supplierId ?? ""} className="field h-9 py-1 text-sm">
                        <option value="">(変えない)</option>
                        {suppliers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <PendingButton type="submit" className={buttonClass("secondary", "sm")}>
                      保存
                    </PendingButton>
                  </form>
                  <form action={deleteOrderMemoryEntry}>
                    <input type="hidden" name="key" value={key} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <button type="submit" className="text-[11px] text-critical hover:underline">
                      消す
                    </button>
                  </form>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
