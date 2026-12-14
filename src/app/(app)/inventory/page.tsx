import Link from "@/components/ui/Link";
import { Boxes, Download, FileSpreadsheet, Printer } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canLookupPurchasePrice, canManageStocktake, canViewPurchase, canViewStocktake } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import {
  compareItems,
  defaultStocktakeDate,
  listStocktakes,
  nameKey,
  readStocktakeItems,
  STOCKTAKE_CATEGORIES,
  STOCKTAKE_STATUS_LABEL,
  storeLabel,
  type StocktakeStatus,
} from "@/lib/inventory/model";
import { dateSummary } from "@/lib/inventory/report";
import { buildPriceIndex, searchPurchaseLines, searchStocktakePrices } from "@/lib/inventory/price";
import { planStocktakeImport } from "@/lib/inventory/import";
import { readImportFile } from "@/lib/inventory/import-file";
import { applyStocktakeImportAction, cancelStocktakeImport, forgetStocktakePrice, saveStocktakeItem, startStocktakeAction, uploadStocktakeImport } from "@/lib/actions/inventory";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, LinkButton, LinkTabs, Note, PageHeader, Select, Stat, Table, Td, Textarea, Th, Tr } from "@/components/ui";

export const dynamic = "force-dynamic";

/**
 * 棚卸 (年 2 回の在庫の数量・金額)。一覧と開始・品目マスター・以前の棚卸表の取込。
 * 1 回の棚卸 × 店舗の記入・読み取り・確認は /inventory/sheet
 */

type Sp = Record<string, string | undefined>;
const ymd = (d: string) => d.replaceAll("-", "/");
const yen = (n: number) => `${Math.round(n).toLocaleString("ja-JP")} 円`;
const STATUS_TONE: Record<StocktakeStatus, "warn" | "info" | "good"> = { counting: "warn", reviewing: "info", confirmed: "good" };

export default async function InventoryPage({ searchParams }: { searchParams: Promise<Sp> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const manage = canManageStocktake(user);
  const lookup = canLookupPurchasePrice(user);
  const tabs = ["list", ...(lookup ? ["prices"] : []), ...(manage ? ["items", "import"] : [])];
  const tab = tabs.includes(sp.tab ?? "") ? sp.tab! : "list";
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="棚卸"
        icon={<Boxes />}
        description="年 2 回 (6 月末・12 月末) の在庫の数量と金額をまとめます。印刷した棚卸表に数を書いて撮影すると、数量が自動で入ります (画面でも入れられます)。単価は仕入請求書・原価表・前回の棚卸から自動で入り、本部で確かめて確定します"
      />
      <LinkTabs
        current={`/inventory?tab=${tab}`}
        items={[{ href: "/inventory?tab=list", label: "棚卸" }, ...(lookup ? [{ href: "/inventory?tab=prices", label: "仕入単価を調べる" }] : []), ...(manage ? [{ href: "/inventory?tab=items", label: "品目" }, { href: "/inventory?tab=import", label: "以前の棚卸表の取込" }] : [])]}
      />
      {tab === "list" && <ListTab sp={sp} manage={manage} userStore={user.storeId} canView={(s) => canViewStocktake(user, s)} />}
      {tab === "prices" && lookup && <PricesTab sp={sp} manage={manage} canOpen={(storeId) => canViewPurchase(user, { storeId })} />}
      {tab === "items" && manage && <ItemsTab sp={sp} />}
      {tab === "import" && manage && <ImportTab sp={sp} userId={user.id} />}
    </div>
  );
}

/* ================================================================== */
/* 棚卸の一覧と開始                                                       */
/* ================================================================== */

function ListTab({ sp, manage, userStore, canView }: { sp: Sp; manage: boolean; userStore: string; canView: (storeId: string) => boolean }) {
  const db = getDb();
  const today = toDateKey(new Date());
  const all = listStocktakes(db).filter((s) => canView(s.storeId));
  const dates = [...new Set(all.map((s) => s.date))];
  const startDate = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : defaultStocktakeDate(today);
  const started = new Set(all.filter((s) => s.date === startDate).map((s) => s.storeId));
  return (
    <div className="space-y-4">
      {manage && (
        <Card>
          <CardHeader title="棚卸を始める" description="品目の一覧から店舗ごとの棚卸を作り、前回の確定した数量を「前回数量」に入れます。始めたら棚卸表を印刷して各店で数を書いてもらいます" />
          <form action={startStocktakeAction} className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <Field label="棚卸日" required>
                <Input type="date" name="date" defaultValue={startDate} required />
              </Field>
              <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-2 pb-2">
                <legend className="mb-1 text-xs font-medium text-ink-2">店舗</legend>
                {db.stores.map((s) => (
                  <label key={s.id} className="flex items-center gap-1.5 text-sm">
                    <input type="checkbox" name="store" value={s.id} defaultChecked={!started.has(s.id)} disabled={started.has(s.id)} className="h-4 w-4" />
                    {storeLabel(db.stores, s.id)}
                    {started.has(s.id) && <span className="text-xs text-ink-3">(開始済み)</span>}
                  </label>
                ))}
              </fieldset>
              <Button type="submit">棚卸を始める</Button>
            </div>
          </form>
        </Card>
      )}
      {!dates.length && (
        <Card>
          <p className="text-sm text-ink-2">{manage ? "まだ棚卸はありません。以前の棚卸表 (Excel) を取り込むと、その数量が次の棚卸の前回数量になります。" : `まだ${storeLabel(db.stores, userStore)}の棚卸は始まっていません。本部が棚卸を始めると、ここに出ます。`}</p>
        </Card>
      )}
      {dates.map((date) => {
        const sum = dateSummary(db, date, all.filter((s) => s.date === date).map((s) => s.storeId));
        return (
          <Card key={date} padded={false} className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
              <div>
                <h2 className="text-[15px] font-semibold">{ymd(date)} の棚卸</h2>
                <p className="text-xs text-ink-3">合計 {yen(sum.total)} (税抜{sum.stores.some((s) => s.status !== "confirmed") ? "・確定していない店舗は目安" : ""})</p>
              </div>
              {manage && (
                <div className="flex flex-wrap gap-2">
                  <LinkButton href={`/print/stocktake-summary?date=${date}`} variant="secondary" size="sm" target="_blank">
                    <Printer /> 表紙と明細を印刷
                  </LinkButton>
                  <LinkButton href={`/api/inventory/xlsx?date=${date}`} variant="secondary" size="sm" download>
                    <FileSpreadsheet /> Excel
                  </LinkButton>
                </div>
              )}
            </div>
            <Table minWidth="min-w-[640px]">
              <thead>
                <tr>
                  <Th>店舗</Th>
                  <Th>状態</Th>
                  <Th align="right">行</Th>
                  <Th align="right">記入済み</Th>
                  <Th align="right">未記入</Th>
                  <Th align="right">金額 (税抜)</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {sum.views.map((v) => (
                  <Tr key={v.st.storeId}>
                    <Td className="font-medium">{v.storeName}</Td>
                    <Td>
                      <Badge tone={STATUS_TONE[v.st.status]}>{STOCKTAKE_STATUS_LABEL[v.st.status]}</Badge>
                      {v.st.source === "import" && <span className="ml-1 text-xs text-ink-3">以前の棚卸表</span>}
                    </Td>
                    <Td align="right">{v.lines.length}</Td>
                    <Td align="right">{v.counted}</Td>
                    <Td align="right">{v.missing ? <span className="font-semibold text-warn-ink">{v.missing}</span> : 0}</Td>
                    <Td align="right" className="tnum">{yen(v.total)}</Td>
                    <Td align="right">
                      <Link href={`/inventory/sheet?date=${date}&store=${encodeURIComponent(v.st.storeId)}`} className="text-sm font-medium text-accent-ink hover:underline">
                        開く
                      </Link>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </Card>
        );
      })}
    </div>
  );
}

/* ================================================================== */
/* 仕入単価を調べる                                                       */
/* ================================================================== */

function PricesTab({ sp, manage, canOpen }: { sp: Sp; manage: boolean; canOpen: (storeId: string) => boolean }) {
  const db = getDb();
  const today = toDateKey(new Date());
  const idx = buildPriceIndex(db, today);
  const q = (sp.q ?? "").trim().slice(0, 80);
  const sup = sp.supplier ?? "";
  const asked = Boolean(q || sup);
  const found = asked ? searchPurchaseLines(idx, q, { supplierId: sup || undefined, limit: 200 }) : { total: 0, rows: [] };
  const past = q ? searchStocktakePrices(idx, q) : [];
  const withLines = new Set(idx.lines.map((l) => l.supplierId).filter(Boolean));
  const suppliers = [...(db.suppliers ?? [])].filter((s) => withLines.has(s.id)).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const dates = idx.lines.map((l) => l.date).sort();
  const storeOf = new Map((db.purchases ?? []).map((p) => [p.id, p.storeId]));
  const yen2 = (n: number) => `${n.toLocaleString("ja-JP", { maximumFractionDigits: 2 })} 円`;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="仕入単価を調べる" description="仕入先の請求書の明細 (登録した仕入請求書と、請求書の受信箱で読み取ってまだ登録していない請求書) と、これまでの棚卸の単価を、商品名・品番・仕入先・農家の名前で探します。単価は税抜です" />
        <form method="get" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="tab" value="prices" />
          <Field label="商品名・品番・農家の名前" hint="空白で区切ると、すべての言葉を含む明細"><Input name="q" defaultValue={q} placeholder="例: 本間綿々 / S-686 / アラベスク" className="@3xl:!w-80" /></Field>
          <Field label="仕入先">
            <Select name="supplier" defaultValue={sup}>
              <option value="">すべて</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Button type="submit">調べる</Button>
        </form>
        <p className="mt-2 text-xs text-ink-3">
          {idx.lines.length ? `請求書の明細 ${idx.lines.length.toLocaleString("ja-JP")} 行 (${ymd(dates[0])}〜${ymd(dates[dates.length - 1])})。請求書を受信箱に入れるほど、調べられる単価が増えます。` : "まだ請求書の明細がありません。支払の管理の「請求書の受信箱」に請求書を入れると、ここで調べられます。"}
        </p>
      </Card>
      {asked && (
        <Card padded={false} className="overflow-hidden">
          <div className="border-b border-line px-4 py-3">
            <h2 className="text-[15px] font-semibold">請求書の明細 ({found.total} 行{found.total > found.rows.length ? `・新しい ${found.rows.length} 行を表示` : ""})</h2>
          </div>
          <Table minWidth="min-w-[760px]">
            <thead>
              <tr>
                <Th>請求日</Th>
                <Th>仕入先</Th>
                <Th>商品名・仕様</Th>
                <Th align="right">数量</Th>
                <Th align="right">単価 (税抜)</Th>
                <Th>請求書</Th>
              </tr>
            </thead>
            <tbody>
              {found.rows.length === 0 && <EmptyRow colSpan={6}>当てはまる明細がありません</EmptyRow>}
              {found.rows.map((h, i) => {
                const href = h.via === "purchase" ? (canOpen(storeOf.get(h.purchaseId) ?? "") ? `/purchases/${h.purchaseId}` : undefined) : manage ? `/payables/inbox?doc=${h.purchaseId}` : undefined;
                return (
                  <Tr key={`${h.purchaseId}-${i}`}>
                    <Td className="whitespace-nowrap">{ymd(h.date)}{h.dateUnsure && <div className="text-[11px] text-ink-3">受け取った日</div>}</Td>
                    <Td>{h.supplierName || "−"}</Td>
                    <Td className="font-medium">{h.name}{h.spec && <span className="ml-1 font-normal text-ink-2">{h.spec}</span>}</Td>
                    <Td align="right" className="whitespace-nowrap tnum">{h.qty ? h.qty.toLocaleString("ja-JP") : "−"}{h.unit}</Td>
                    <Td align="right" className="whitespace-nowrap font-semibold tnum">
                      {yen2(h.unitPrice)}
                      {h.taxIncluded && <div className="text-[11px] font-normal text-ink-3">税込 {yen2(h.unitPriceIncl)}</div>}
                      {h.basisUnsure && <div className="text-[11px] font-normal text-warn-ink">税込か税抜か要確認</div>}
                    </Td>
                    <Td className="text-xs">
                      {href ? <Link href={href} className="font-medium text-accent-ink hover:underline">{h.number}</Link> : h.number}
                      {h.via === "inbox" && <div className="text-ink-3">読み取り (未登録)</div>}
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}
      {q && (
        <Card padded={false} className="overflow-hidden">
          <div className="border-b border-line px-4 py-3"><h2 className="text-[15px] font-semibold">これまでの棚卸の単価 ({past.length} 件)</h2></div>
          <Table minWidth="min-w-[560px]">
            <thead>
              <tr>
                <Th>棚卸日</Th>
                <Th>店舗</Th>
                <Th>分類</Th>
                <Th>商品名</Th>
                <Th align="right">単価 (税抜)</Th>
              </tr>
            </thead>
            <tbody>
              {past.length === 0 && <EmptyRow colSpan={5}>当てはまる品目がありません</EmptyRow>}
              {past.map((x, i) => (
                <Tr key={i}>
                  <Td className="whitespace-nowrap">{ymd(x.date)}</Td>
                  <Td>{storeLabel(db.stores, x.storeId)}</Td>
                  <Td className="whitespace-nowrap">{x.category}</Td>
                  <Td className="font-medium">{x.name}{x.supplier && <span className="ml-1 font-normal text-ink-2">{x.supplier}</span>}</Td>
                  <Td align="right" className="whitespace-nowrap font-semibold tnum">{yen2(x.unitPrice)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}

/* ================================================================== */
/* 品目マスター                                                         */
/* ================================================================== */

function ItemsTab({ sp }: { sp: Sp }) {
  const db = getDb();
  const storeId = db.stores.some((s) => s.id === sp.store) ? sp.store! : (db.stores[0]?.id ?? "");
  const all = readStocktakeItems(db);
  const q = (sp.q ?? "").normalize("NFKC").toLowerCase();
  const items = all
    .filter((x) => x.storeId === storeId && (!sp.category || x.category === sp.category) && (sp.inactive === "1" || x.active) && (!q || `${x.name} ${x.aliases.join(" ")} ${x.priceKeys.join(" ")}`.normalize("NFKC").toLowerCase().includes(q)))
    .sort(compareItems);
  const editing = sp.edit ? all.find((x) => x.id === sp.edit) : undefined;
  const materials = (db.materials ?? []).filter((m) => m.active && !m.deletedAt).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const suppliers = [...(db.suppliers ?? [])].sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const back = `/inventory?tab=items&store=${encodeURIComponent(storeId)}${sp.category ? `&category=${encodeURIComponent(sp.category)}` : ""}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ""}`;
  const form = editing ?? undefined;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="品目 (この店舗・使う)" value={`${all.filter((x) => x.storeId === storeId && x.active).length} 件`} />
        <Stat label="仕入の明細の覚えあり" value={`${all.filter((x) => x.storeId === storeId && x.priceKeys.length).length} 件`} />
        <Stat label="原価表の材料とつながり" value={`${all.filter((x) => x.storeId === storeId && x.materialId).length} 件`} />
        <Stat label="使わない品目" value={`${all.filter((x) => x.storeId === storeId && !x.active).length} 件`} />
      </div>
      <form method="get" className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="items" />
        <Field label="店舗">
          <Select name="store" defaultValue={storeId}>
            {db.stores.map((s) => <option key={s.id} value={s.id}>{storeLabel(db.stores, s.id)}</option>)}
          </Select>
        </Field>
        <Field label="分類">
          <Select name="category" defaultValue={sp.category ?? ""}>
            <option value="">すべて</option>
            {STOCKTAKE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
        </Field>
        <Field label="検索"><Input name="q" defaultValue={sp.q ?? ""} placeholder="商品名・別表記" /></Field>
        <label className="mb-2 flex items-center gap-1.5 text-sm"><input type="checkbox" name="inactive" value="1" defaultChecked={sp.inactive === "1"} className="h-4 w-4" />使わない品目も出す</label>
        <Button type="submit" variant="secondary">絞り込む</Button>
      </form>

      <Card id="item-form">
        <CardHeader title={form ? `「${form.name}」を直す` : "品目を足す"} description="棚卸表に印刷する商品名・単位・並び。別表記は 1 行に 1 つ (手書き・以前の名前の照合と、仕入の明細の照合に使います)。原価表の材料を選ぶと、仕入請求書がないときにその単価を使います" />
        <form action={saveStocktakeItem} className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
          <input type="hidden" name="returnTo" value={back} />
          {form && <input type="hidden" name="id" value={form.id} />}
          <input type="hidden" name="activeSent" value="1" />
          <Field label="店舗" required>
            <Select name="storeId" defaultValue={form?.storeId ?? storeId}>
              {db.stores.map((s) => <option key={s.id} value={s.id}>{storeLabel(db.stores, s.id)}</option>)}
            </Select>
          </Field>
          <Field label="分類" required>
            <Select name="category" defaultValue={form?.category ?? sp.category ?? STOCKTAKE_CATEGORIES[0]}>
              {STOCKTAKE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </Select>
          </Field>
          <Field label="商品名" required><Input name="name" defaultValue={form?.name ?? ""} required maxLength={80} /></Field>
          <Field label="単位"><Input name="unit" defaultValue={form?.unit ?? ""} maxLength={10} placeholder="枚・本・巻・箱 など" /></Field>
          <Field label="並び (小さいほど上)"><Input name="order" inputMode="numeric" defaultValue={form ? String(form.order) : ""} /></Field>
          <Field label="使う">
            <Select name="active" defaultValue={form && !form.active ? "0" : "1"}>
              <option value="1">使う (棚卸表に出す)</option>
              <option value="0">使わない (棚卸表に出さない)</option>
            </Select>
          </Field>
          <Field label="原価表の材料 (任意)">
            <Select name="materialId" defaultValue={form?.materialId ?? ""}>
              <option value="">なし</option>
              {materials.map((m) => <option key={m.id} value={m.id}>{m.name}{m.supplierCode ? ` (${m.supplierCode})` : ""}</option>)}
            </Select>
          </Field>
          <Field label="いつもの仕入先 (任意)" hint="決めると、その仕入先の請求書だけで単価を探します">
            <Select name="supplierId" defaultValue={form?.supplierId ?? ""}>
              <option value="">決めない</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="メモ"><Input name="note" defaultValue={form?.note ?? ""} maxLength={200} /></Field>
          <Field label="別表記 (1 行に 1 つ)" className="@3xl:col-span-3">
            <Textarea name="aliases" rows={3} defaultValue={(form?.aliases ?? []).join("\n")} />
          </Field>
          <div className="flex flex-wrap gap-2 @3xl:col-span-3">
            <Button type="submit">{form ? "保存する" : "品目を足す"}</Button>
            {form && <LinkButton href={back} variant="ghost">やめる</LinkButton>}
          </div>
        </form>
        {form && form.priceKeys.length > 0 && (
          <div className="mt-4 border-t border-line pt-3">
            <p className="mb-2 text-xs font-medium text-ink-2">覚えた仕入の明細の名前 (同じ名前の明細の単価を使います)</p>
            <div className="flex flex-wrap gap-2">
              {form.priceKeys.map((k) => (
                <form key={k} action={forgetStocktakePrice} className="flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-xs">
                  <input type="hidden" name="itemId" value={form.id} />
                  <input type="hidden" name="key" value={k} />
                  <input type="hidden" name="returnTo" value={`${back}&edit=${form.id}#item-form`} />
                  {k}
                  {(() => {
                    const rule = form.priceRules?.find((x) => nameKey(x.key) === nameKey(k));
                    const sup = rule?.supplierId ? db.suppliers.find((x) => x.id === rule.supplierId)?.name : undefined;
                    return rule ? <span className="text-ink-3">({[sup, rule.per ? `1 単位 = ${rule.per}` : ""].filter(Boolean).join("・")})</span> : null;
                  })()}
                  <button type="submit" className="text-critical hover:underline" aria-label={`${k} の覚えを外す`}>外す</button>
                </form>
              ))}
            </div>
          </div>
        )}
      </Card>

      <Table minWidth="min-w-[760px]">
        <thead>
          <tr>
            <Th>分類</Th>
            <Th>商品名</Th>
            <Th>単位</Th>
            <Th>別表記・仕入の明細の覚え</Th>
            <Th>原価表</Th>
            <Th />
          </tr>
        </thead>
        <tbody>
          {items.length === 0 && <EmptyRow colSpan={6}>品目がありません</EmptyRow>}
          {items.map((x) => (
            <Tr key={x.id}>
              <Td className="whitespace-nowrap">{x.category}</Td>
              <Td className="font-medium">
                {x.name}
                {!x.active && <Badge tone="neutral" dot={false} className="ml-1">使わない</Badge>}
              </Td>
              <Td>{x.unit}</Td>
              <Td className="text-xs text-ink-2">
                {x.aliases.length > 0 && <div>別表記: {x.aliases.slice(0, 3).join("・")}{x.aliases.length > 3 ? ` ほか ${x.aliases.length - 3}` : ""}</div>}
                {x.priceKeys.length > 0 && <div>仕入: {x.priceKeys.join("・")}</div>}
              </Td>
              <Td className="text-xs">{x.materialId ? (db.materials.find((m) => m.id === x.materialId)?.name ?? "") : ""}</Td>
              <Td align="right">
                <Link href={`${back}&edit=${x.id}#item-form`} className="text-sm font-medium text-accent-ink hover:underline">直す</Link>
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

/* ================================================================== */
/* 以前の棚卸表 (Excel) の取込                                           */
/* ================================================================== */

async function ImportTab({ sp, userId }: { sp: Sp; userId: string }) {
  const db = getDb();
  const file = sp.file ? await readImportFile(sp.file) : null;
  if (!file) {
    return (
      <Card>
        <CardHeader title="以前の棚卸表 (Excel) を取り込む" description="これまでの棚卸表 (紙の棚卸表と同じ形の Excel。店舗・分類ごとのシート) を読み込み、品目の一覧と、その棚卸日の確定した棚卸として登録します。次の棚卸の前回数量・前回の単価になります。取り込む前に内容を確かめる画面が出ます (何度取り込んでも同じ内容になります)" />
        {sp.file && <Note tone="warn">預けたファイルが見つかりません。もう一度選んでください。</Note>}
        <form action={uploadStocktakeImport} className="flex flex-wrap items-end gap-3">
          <Field label="棚卸表のファイル (.xlsx)" required>
            <Input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required />
          </Field>
          <Button type="submit">読み込んで確かめる</Button>
        </form>
      </Card>
    );
  }
  const plan = planStocktakeImport(db, file.buf, { fileName: file.name, date: sp.date, userId, at: new Date().toISOString() });
  const diffCover = plan.cover.filter((c) => Math.abs(c.sheet - c.computed) > 0.5);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title={`「${file.name}」の取り込む内容`} description={plan.date ? `棚卸日 ${ymd(plan.date)}・${plan.rows.length} 行・合計 ${yen(plan.total)}` : undefined} />
        {plan.problems.length > 0 && (
          <Note tone="warn">
            <p className="font-semibold">取り込めません</p>
            <ul className="mt-1 list-disc pl-5">{plan.problems.slice(0, 20).map((p, i) => <li key={i}>{p}</li>)}</ul>
          </Note>
        )}
        {plan.problems.length === 0 && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
              <Stat label="品目 (新しく足す)" value={`${plan.newItems} 件`} />
              <Stat label="品目 (別表記などを足す)" value={`${plan.updatedItems} 件`} />
              <Stat label="ふりがなを外した名前" value={`${plan.stripped.length} 件`} />
              <Stat label="「〃」を書き換えた名前" value={`${plan.dittos.length} 件`} />
            </div>
            <Table minWidth="min-w-[560px]">
              <thead>
                <tr>
                  <Th>店舗</Th>
                  <Th align="right">行</Th>
                  <Th align="right">金額 (税抜)</Th>
                  <Th>取り込み</Th>
                </tr>
              </thead>
              <tbody>
                {plan.stores.map((s) => (
                  <Tr key={s.storeId}>
                    <Td className="font-medium">{s.label}</Td>
                    <Td align="right">{s.lines}</Td>
                    <Td align="right" className="tnum">{yen(s.amount)}</Td>
                    <Td className="text-sm">{s.skip ? <span className="text-warn-ink">取り込みません (このシステムで登録済み)</span> : s.unchanged ? "前回の取り込みと同じ" : s.replace ? "前回の取り込みを置き換え" : "確定した棚卸として登録"}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            {diffCover.length > 0 && (
              <Note tone="warn">
                表紙のシートの金額と、行から計算した金額が違うところがあります (行の金額で取り込みます):
                <ul className="mt-1 list-disc pl-5">{diffCover.map((c) => <li key={c.label}>{c.label}: 表紙 {yen(c.sheet)} / 行の合計 {yen(c.computed)}</li>)}</ul>
              </Note>
            )}
            {plan.warnings.filter((w) => !w.startsWith("表紙の")).length > 0 && (
              <details className="rounded-xl border border-line p-3 text-sm">
                <summary className="cursor-pointer font-medium">確かめること ({plan.warnings.filter((w) => !w.startsWith("表紙の")).length} 件)</summary>
                <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs">{plan.warnings.filter((w) => !w.startsWith("表紙の")).slice(0, 200).map((w, i) => <li key={i}>{w}</li>)}</ul>
              </details>
            )}
            <details className="rounded-xl border border-line p-3 text-sm">
              <summary className="cursor-pointer font-medium">ふりがな・「〃」を直した名前 ({plan.stripped.length + plan.dittos.length} 件)</summary>
              <ul className="mt-2 space-y-0.5 text-xs">
                {[...plan.stripped.map((x) => ({ ...x, kind: "ふりがな" })), ...plan.dittos.map((x) => ({ ...x, kind: "〃" }))]
                  .sort((a, b) => a.row - b.row)
                  .map((x, i) => (
                    <li key={i}>
                      {x.row} 行目 ({x.kind}): {x.from} → <span className="font-semibold">{x.to}</span>
                    </li>
                  ))}
              </ul>
            </details>
            <form action={applyStocktakeImportAction} className="flex flex-wrap items-end gap-3 border-t border-line pt-3">
              <input type="hidden" name="file" value={sp.file} />
              <Field label="棚卸日" hint="ファイルの棚卸日と違う日にするときだけ変えます">
                <Input type="date" name="date" defaultValue={plan.date ?? ""} />
              </Field>
              <Button type="submit">
                <Download /> この内容で取り込む
              </Button>
            </form>
          </div>
        )}
        <form action={cancelStocktakeImport} className="mt-3">
          <input type="hidden" name="file" value={sp.file} />
          <Button type="submit" variant="ghost" size="sm">やめる (ファイルを選び直す)</Button>
        </form>
      </Card>
    </div>
  );
}
