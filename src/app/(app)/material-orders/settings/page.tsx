import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import type { MaterialOrderCategory } from "@/lib/db/types";
import { canEditStockList, canManageOrderRules, canViewMaterialOrders, canViewSuppliers } from "@/lib/auth/permissions";
import { deleteOrderMemoryEntry, deleteSupplierDefault, saveCurtainSewingSupplier, importSupplierDefaults, saveDeliveryRules, saveOrderMemoryEntry, saveStockList, saveSupplierDefault, saveSupplierSendMethods } from "@/lib/actions/order-rules";
import { PO_SEND_VIAS, PO_SEND_VIA_LABEL, inferSendVia, readSendMethods, sendMethodProblems } from "@/lib/po-send-method";
import { poLineTargets } from "@/lib/po-line";
import { fmtFax } from "@/lib/fax/numbers";
import Link from "@/components/ui/Link";
import { readSupplierDefaults } from "@/lib/material-orders/supplier-defaults";
import { readCurtainSewing, sewingSupplierId } from "@/lib/curtain-sewing";
import { MATERIAL_CATEGORIES, MATERIAL_CATEGORY } from "@/lib/material-orders/plan";
import { ALL_STORES_STOCK, readStockLists, stockListOf } from "@/lib/material-orders/stock-list";
import { readDeliveryRules } from "@/lib/purchase-delivery";
import { readOrderMemory } from "@/lib/material-orders/order-memory";
import { fmtDateTime } from "@/lib/format";
import { StockListEditor } from "@/components/material-orders/StockListEditor";
import { DeliveryRulesEditor } from "@/components/material-orders/DeliveryRulesEditor";
import { PendingButton } from "@/components/ui/PendingButton";
import { Card, CardHeader, Field, Input, LinkTabs, Note, PageHeader, Select, buttonClass } from "@/components/ui";

export const metadata: Metadata = { title: "在庫品一覧・発注先・納品先・発注単位" };
export const dynamic = "force-dynamic";

const TABS = ["stock", "suppliers", "send", "delivery", "units"] as const;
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
  // 全店共通在庫 (お客様のご要望 2026-12-09「■2」) + 店舗ごとの在庫 (店舗独自在庫)
  const shops = db.stores.filter((s) => s.kind !== "hq" || canEditStockList(user, s.id));
  const stores = [{ id: ALL_STORES_STOCK, name: "全店共通在庫" }, ...shops.map((s) => ({ id: s.id, name: s.name }))];
  const storeId = stores.some((s) => s.id === sp.store) ? sp.store! : shops.some((s) => s.id === user.storeId) ? user.storeId : ALL_STORES_STOCK;
  const store = stores.find((s) => s.id === storeId);
  const isAll = storeId === ALL_STORES_STOCK;
  const canEditList = (id: string) => (id === ALL_STORES_STOCK ? canManageOrderRules(user) : canEditStockList(user, id));
  const categories: [MaterialOrderCategory, string][] = MATERIAL_CATEGORIES.filter((c) => c !== "reform").map((c) => [c, MATERIAL_CATEGORY[c]]);
  const href = (patch: Record<string, string>) => `/material-orders/settings?${new URLSearchParams({ tab, ...(tab === "stock" ? { store: storeId } : {}), ...patch }).toString()}`;
  const rulesManager = canManageOrderRules(user);
  return (
    <div>
      <PageHeader title="在庫品一覧・発注先・納品先・発注単位" description="材料発注と発注書で使う決まりです。在庫品一覧にある材料は未発注に出ません。材料ごとの発注先・納品先・発注単位は発注書を作るときに自動で入ります (発注書の画面でいつでも変えられます)" back={{ href: "/material-orders", label: "材料発注" }} />
      <LinkTabs
        current={href({})}
        items={[
          { href: href({ tab: "stock" }), label: "在庫品一覧 (全店・店舗)" },
          { href: `/material-orders/settings?tab=suppliers`, label: "材料ごとの発注先" },
          { href: `/material-orders/settings?tab=send`, label: "発注書の送り方" },
          { href: `/material-orders/settings?tab=delivery`, label: "納品先のきまり" },
          { href: `/material-orders/settings?tab=units`, label: "発注単位・発注先" },
        ]}
      />
      {tab === "stock" && store && (
        <Card>
          <CardHeader
            title={isAll ? "全店共通在庫の一覧" : `${store.name} の在庫品一覧 (店舗独自在庫)`}
            description={
              isAll
                ? "畳表・畳縁・襖紙・障子紙・網戸の網など、全店で在庫している材料です。ここにある材料は、どの店舗の受注でも「在庫使用」になり、未発注に出ません。全店共通在庫にない材料で店舗が独自に在庫しているものは、店舗を選んでその店舗の一覧に入れてください。化学表は「化学表 …」の名前で出るため、い草の「畳表」には当たりません (常時在庫の銀白 100A は既定で一覧にあります)。発注が要る縁などは「除く言葉」に名前を入れると、その材料だけ発注の対象になります"
                : "全店共通在庫にない材料で、この店舗が独自に在庫しているものです。全店共通在庫かこの一覧にある材料は「在庫使用」になり、未発注に出ません。在庫がなくなったときは、材料発注の行の「在庫がないので発注する」で発注の対象にします。品目名の言葉がすべて材料名・品番にあれば当たります (「引手」= すべての引手、「引手 S-186」= その引手だけ)"
            }
          />
          <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
            <input type="hidden" name="tab" value="stock" />
            <Field label="店舗">
              <Select name="store" defaultValue={storeId}>
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id === ALL_STORES_STOCK ? "全店 (全店共通在庫)" : s.name}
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
                {!canEditList(storeId) && <Note tone="neutral">{isAll ? "全店共通在庫の一覧は、店長・本部・管理者が変えられます。" : "この店舗の一覧は、その店舗の社員・店長・本部・管理者が変えられます。"}</Note>}
                <StockListEditor
                  key={storeId}
                  action={saveStockList}
                  storeId={storeId}
                  storeName={store.name}
                  items={list.items}
                  saved={list.saved}
                  others={stores.filter((s) => s.id !== storeId).map((s) => ({ id: s.id, name: s.name, items: stockListOf(db, s.id).items }))}
                  categories={categories}
                  canEdit={canEditList(storeId)}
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
      {tab === "suppliers" && <SuppliersTab db={db} q={sp.q ?? ""} canEdit={rulesManager} />}
      {tab === "send" && <SendTab db={db} q={sp.q ?? ""} canEdit={rulesManager} canOpenSupplier={canViewSuppliers(user)} />}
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

/** 材料ごとの既定の発注先 (お客様のご要望 2026-12-09「■2」) */
function SuppliersTab({ db, q, canEdit }: { db: ReturnType<typeof getDb>; q: string; canEdit: boolean }) {
  const list = readSupplierDefaults(db);
  const t = q.trim().normalize("NFKC");
  const items = list.items.filter((x) => !t || `${x.name} ${x.code ?? ""} ${x.supplierName}`.normalize("NFKC").includes(t));
  const shown = items.slice(0, 300);
  const suppliers = db.suppliers.filter((s) => s.active !== false);
  const by = list.updatedBy ? db.users.find((u) => u.id === list.updatedBy)?.name : undefined;
  const returnTo = `/material-orders/settings?tab=suppliers${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  const sewSet = readCurtainSewing(db).supplierId;
  const sewAuto = sewingSupplierId(db);
  return (
    <>
    <Card className="mb-4" id="curtain-sewing">
      <CardHeader
        title="カーテンの縫製の発注先"
        description="カーテンの生地の発注書から「続けて縫製を発注」を押したときに、縫製原票の発注先として初めから入ります (発注のときに変えられます)。空欄のときは、前回カーテン縫製原票を送った発注先を使います。生地だけの発注先は上の「材料ごとの発注先」・前回の発注先のまま、発注書を作るときにいつでも変えられます"
      />
      <form action={saveCurtainSewingSupplier} className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="returnTo" value={returnTo} />
        <Field label="縫製の発注先">
          <Select name="supplierId" defaultValue={sewSet ?? ""} disabled={!canEdit} data-testid="curtain-sewing-supplier">
            <option value="">決めない (前回の発注先)</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.kind === "partner" ? "[協力業者] " : ""}
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        {canEdit && (
          <PendingButton type="submit" className={buttonClass("secondary", "md")}>
            保存する
          </PendingButton>
        )}
        <span className="text-xs text-ink-3">今の発注先: {db.suppliers.find((s) => s.id === sewAuto)?.name ?? "未定 (発注書で選んでください)"}</span>
      </form>
    </Card>
    <Card>
      <CardHeader
        title="材料ごとの発注先"
        description="材料発注から発注書を作るとき、ここで決めた発注先が初めから入ります (発注のときにいつでも変えられます)。品番が同じ材料、または品名の言葉がすべて材料名・品番にある材料に当たります (一番くわしい品目)。ここにない材料は、前回の発注先を使います"
      />
      {canEdit ? (
        <div className="mb-4 grid grid-cols-1 gap-3 @3xl:grid-cols-2">
          <form action={importSupplierDefaults} className="rounded-xl border border-line p-3" data-testid="supplier-defaults-import">
            <input type="hidden" name="returnTo" value={returnTo} />
            <div className="mb-1 text-sm font-semibold text-ink">Excel で取り込む</div>
            <p className="mb-2 text-[11px] text-ink-3">
              見出しの行に「品名」(または品番) と「発注先」(または仕入先) を入れた一覧です。区分・メモの列があれば一緒に読みます。発注先は仕入先マスタの名前か取引先コードで書いてください。同じ品目は新しい発注先に置き換えます
            </p>
            <input type="file" name="file" accept=".xlsx,.xlsm,.csv,.tsv,.txt" required className="mb-2 block w-full text-sm" />
            <PendingButton type="submit" className={buttonClass("primary", "sm")}>
              取り込む
            </PendingButton>
          </form>
          <form action={saveSupplierDefault} className="rounded-xl border border-line p-3" data-testid="supplier-default-add">
            <input type="hidden" name="returnTo" value={returnTo} />
            <div className="mb-1 text-sm font-semibold text-ink">1 品目ずつ足す・直す</div>
            <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
              <Field label="品名">
                <Input name="name" placeholder="例: のぞみ" maxLength={80} />
              </Field>
              <Field label="品番 (任意)">
                <Input name="code" placeholder="例: 177" maxLength={40} />
              </Field>
              <Field label="発注先">
                <Select name="supplierId" defaultValue="" required>
                  <option value="">選んでください</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <PendingButton type="submit" className={`${buttonClass("secondary", "sm")} mt-2`}>
              保存
            </PendingButton>
          </form>
        </div>
      ) : (
        <Note tone="neutral">材料ごとの発注先は、店長・本部・管理者が変えられます。</Note>
      )}
      <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="suppliers" />
        <Field label="品名・発注先で探す">
          <Input name="q" defaultValue={q} placeholder="例: カーテン" />
        </Field>
        <button type="submit" className={buttonClass("secondary", "md")}>
          探す
        </button>
        <span className="text-xs text-ink-2">
          {items.length} 品目{items.length > shown.length ? ` (${shown.length} 品目を表示)` : ""}
          {list.updatedAt ? ` · 最後の保存: ${fmtDateTime(list.updatedAt)}${by ? ` (${by})` : ""}` : ""}
        </span>
      </form>
      {!shown.length ? (
        <p className="text-sm text-ink-3">{list.items.length ? "当てはまる品目はありません。" : "まだ登録はありません。Excel で取り込むか、1 品目ずつ足してください。"}</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {shown.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="supplier-default-row">
              <div className="min-w-[10rem] flex-1">
                <span className="font-semibold text-ink">{x.name || x.code}</span>
                {x.code && x.name && <span className="ml-1 text-xs text-ink-2">品番 {x.code}</span>}
                {x.category && <span className="ml-1 text-[11px] text-ink-3">({MATERIAL_CATEGORY[x.category]})</span>}
                {x.note && <div className="text-[11px] text-ink-3">{x.note}</div>}
              </div>
              <div className="text-sm text-ink">→ {db.suppliers.find((s) => s.id === x.supplierId)?.name ?? x.supplierName}</div>
              {canEdit && (
                <form action={deleteSupplierDefault}>
                  <input type="hidden" name="id" value={x.id} />
                  <input type="hidden" name="returnTo" value={returnTo} />
                  <button type="submit" className="text-[11px] text-critical hover:underline">
                    消す
                  </button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
    </>
  );
}

/** 仕入先ごとの発注書の送り方 (FAX 連携の第 1 段階。発注書の画面で、この送り方の欄を先に出す) */
function SendTab({ db, q, canEdit, canOpenSupplier }: { db: ReturnType<typeof getDb>; q: string; canEdit: boolean; canOpenSupplier: boolean }) {
  const methods = readSendMethods(db);
  const t = q.trim().normalize("NFKC");
  const rows = db.suppliers
    .filter((s) => s.active !== false && (!t || `${s.name} ${s.kana ?? ""} ${s.category ?? ""}`.normalize("NFKC").includes(t)))
    .sort((a, b) => (a.kana || a.name).localeCompare(b.kana || b.name, "ja"))
    .map((s) => {
      const hasLine = poLineTargets(db, { supplierId: s.id }).length > 0;
      const setVia = methods[s.id]?.via;
      const autoVia = inferSendVia(s, hasLine);
      return { s, hasLine, setVia, autoVia, problems: sendMethodProblems(setVia ?? autoVia, s, hasLine) };
    });
  const unset = rows.filter((r) => !r.setVia && !r.autoVia).length;
  const returnTo = `/material-orders/settings?tab=send${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  return (
    <Card>
      <CardHeader
        title="発注書の送り方 (仕入先ごと)"
        description="発注書の画面で、ここで決めた送り方の欄を先に出します (ほかの送り方でも送れます)。「自動」は仕入先の登録から決めます: FAX 番号があれば FAX、メールアドレスだけならメール、LINE だけなら LINE。FAX 番号・メールアドレスは仕入先の画面で登録します"
      />
      <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="send" />
        <Field label="仕入先の名前で探す">
          <Input name="q" defaultValue={q} placeholder="例: ナスク" />
        </Field>
        <button type="submit" className={buttonClass("secondary", "md")}>
          探す
        </button>
        <span className="text-xs text-ink-2">
          {rows.length} 社{unset ? ` · 送り方の決まらない仕入先 ${unset} 社 (FAX・メール・LINE が未登録)` : ""}
        </span>
      </form>
      {!rows.length ? (
        <p className="text-sm text-ink-3">当てはまる仕入先はありません。</p>
      ) : (
        <form action={saveSupplierSendMethods} data-testid="send-methods-form">
          <input type="hidden" name="returnTo" value={returnTo} />
          <input type="hidden" name="ids" value={rows.map((r) => r.s.id).join(",")} />
          <ul className="divide-y divide-line rounded-xl border border-line">
            {rows.map(({ s, hasLine, setVia, autoVia, problems }) => (
              <li key={s.id} className="grid grid-cols-1 items-center gap-2 px-3 py-2 @3xl:grid-cols-[minmax(10rem,1fr)_minmax(12rem,1.4fr)_13rem]" data-testid="send-method-row">
                <div className="min-w-0">
                  {canOpenSupplier ? (
                    <Link href={`/suppliers/${s.id}#send-method`} className="font-semibold text-accent hover:underline">
                      {s.name}
                    </Link>
                  ) : (
                    <span className="font-semibold text-ink">{s.name}</span>
                  )}
                  {s.category && <div className="text-[11px] text-ink-3">{s.category}</div>}
                </div>
                <div className="text-xs text-ink-2">
                  FAX {s.fax ? fmtFax(s.fax) : "-"} · メール {s.email ?? "-"} · LINE {hasLine ? "あり" : "-"}
                  {problems.map((p) => (
                    <div key={p} className="text-critical-ink">
                      {p}
                    </div>
                  ))}
                </div>
                <div>
                  {canEdit ? (
                    <select name={`via:${s.id}`} defaultValue={setVia ?? ""} className="field" aria-label={`${s.name} の送り方`}>
                      <option value="">自動{autoVia ? ` (${PO_SEND_VIA_LABEL[autoVia]})` : " (未設定)"}</option>
                      {PO_SEND_VIAS.map((v) => (
                        <option key={v} value={v}>
                          {PO_SEND_VIA_LABEL[v]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-sm">{setVia ? PO_SEND_VIA_LABEL[setVia] : autoVia ? `${PO_SEND_VIA_LABEL[autoVia]} (自動)` : "未設定"}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {canEdit ? (
            <PendingButton type="submit" className={`${buttonClass("primary", "sm")} mt-3`}>
              送り方を保存
            </PendingButton>
          ) : (
            <div className="mt-3">
              <Note tone="neutral">送り方は、店長・本部・管理者が変えられます。</Note>
            </div>
          )}
        </form>
      )}
    </Card>
  );
}
