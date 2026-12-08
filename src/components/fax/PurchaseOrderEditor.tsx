"use client";

import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, ListPlus, Plus, Search, Trash2, X } from "lucide-react";
import { buttonClass } from "@/components/ui";
import type { OrderOption } from "@/lib/purchase-order-options";
import { NO_DELIVERY_PLACE, deliveryFor, type DeliveryRule } from "@/lib/purchase-delivery";
import { productKey } from "@/lib/material-orders/order-memory";
import { SALES_CATEGORY_SHORT, textSalesCategory } from "@/lib/sales-category";

/**
 * 発注書の作成・編集 (/purchase-orders/new・/purchase-orders/<ID>/edit)
 * - 仕入先・送信先 FAX・発注元の店舗・発注日・希望納期・納品先・備考
 * - 案件 (受注) を複数加え、見積の明細・商品マスタ・手入力で明細を作る (1 枚に別の案件の明細を混ぜられる)
 * 明細は JSON (hidden の lines) でサーバーへ送り、サーバー (src/lib/purchase-orders.ts の parseLines) で検証する
 */

export interface EditorLine {
  id?: string;
  orderId?: string;
  productId?: string;
  name: string;
  code?: string;
  spec?: string;
  qty: string;
  unit: string;
  dueDate?: string;
  notes?: string;
  unitPrice?: string;
  /** 材料発注の行の印 (材料発注から作った明細。そのまま保存する) */
  materialKey?: string;
  /** 売上区分 (お客様のご要望 2026-12-08。発注書に載せ、請求書の材料費の区分に使う) */
  itemCategory?: string;
  /** 画面だけ: 区分を自動で決める (手で選ぶまで) と、見積の明細から足したときの明細の区分 */
  catAuto?: boolean;
  catHint?: string;
}

export interface EditorInitial {
  supplierId: string;
  storeId: string;
  issuedOn: string;
  desiredDate: string;
  deliveryPlace: string;
  deliveryAddress: string;
  faxTo: string;
  notes: string;
  showCustomer: boolean;
  lines: EditorLine[];
}

interface Props {
  action: (formData: FormData) => void | Promise<void>;
  initial: EditorInitial;
  suppliers: { id: string; name: string; fax: string; kind: string; active: boolean }[];
  products: { id: string; label: string; name: string; spec: string; unit: string; price: number; category?: string; kind?: string; defaultCategory?: string }[];
  stores: { id: string; name: string; place: string; address: string }[];
  canChooseStore: boolean;
  orders: OrderOption[];
  /** 送信済みの発注書 (直すと版が上がる・仕入先は変えられない) */
  sentLocked: boolean;
  /** 納品先のきまり (お客様のご回答 2026-12-08「■3 ③」) と、登録した場所 (きまりの ID → 名前・住所) */
  deliveryRules: DeliveryRule[];
  places: { id: string; place: string; address: string }[];
  /** 商品ごとの前回の発注 (キー = productKey。お客様のご回答「■3 ⑥」) */
  memory: Record<string, { unit: string; lastQty?: number; supplierId?: string; supplierName?: string; category?: string }>;
  /** 売上区分の選択肢 (畳・襖・カーテン・リフォーム・自社商品・諸経費) */
  categories: { id: string; label: string; note: string }[];
  /** 納品先を手で決めた発注書 (登録済みの発注書) */
  deliveryFixed: boolean;
}

let seq = 0;
const tmpId = () => `new-${Date.now().toString(36)}-${(seq += 1)}`;
const blank = (orderId?: string): EditorLine => ({ id: tmpId(), orderId, name: "", qty: "1", unit: "枚", catAuto: true });

export function PurchaseOrderEditor({ action, initial, suppliers, products, stores, canChooseStore, orders: initialOrders, sentLocked, deliveryRules, places, memory, deliveryFixed, categories }: Props) {
  const [supplierId, setSupplierId] = useState(initial.supplierId);
  const [storeId, setStoreId] = useState(initial.storeId);
  const [place, setPlace] = useState(initial.deliveryPlace);
  const [address, setAddress] = useState(initial.deliveryAddress);
  const [lines, setLines] = useState<EditorLine[]>(initial.lines.length ? initial.lines.map((l) => ({ ...l, id: l.id ?? tmpId() })) : [blank(initialOrders[0]?.id)]);
  const [orders, setOrders] = useState(initialOrders);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<OrderOption[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const searchSeq = useRef(0);
  const supplier = suppliers.find((s) => s.id === supplierId);
  // 納品先: 手で決めるまでは、きまり (仕入先・明細の品名) から自動 (登録済みの発注書は保存した納品先のまま)
  const [deliveryTouched, setDeliveryTouched] = useState(deliveryFixed);
  const learned = (x: { code?: string; name: string }) => memory[productKey(x)] ?? (x.code ? memory[productKey({ name: x.name })] : undefined);
  // 売上区分の自動の値: 見積の明細の区分 → 商品マスタに登録した品目 → 品名・仕様の言葉 → 商品の種別 → 前回の発注の区分 → 案件の種別
  const autoCategory = (l: EditorLine): string | undefined => {
    const p = l.productId ? products.find((x) => x.id === l.productId) : undefined;
    return l.catHint || p?.category || (l.name.trim() ? textSalesCategory(l.name, l.spec, p?.kind) : undefined) || p?.defaultCategory || (l.name.trim() ? learned(l)?.category : undefined) || orders.find((o) => o.id === l.orderId)?.mainCategory;
  };
  const categoryOf = (l: EditorLine) => (l.catAuto ? autoCategory(l) : l.itemCategory) || "";
  const json = JSON.stringify(lines.map(({ id, catAuto: _a, catHint: _h, ...rest }) => ({ id: id?.startsWith("new-") ? undefined : id, ...rest, itemCategory: categoryOf({ ...rest, catAuto: _a, catHint: _h }) || undefined })));

  const update = (i: number, patch: Partial<EditorLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const move = (i: number, d: -1 | 1) =>
    setLines((ls) => {
      const j = i + d;
      if (j < 0 || j >= ls.length) return ls;
      const next = [...ls];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  const addItems = (o: OrderOption, items: OrderOption["items"]) => {
    // 単位は前回の発注の単位 (覚えていれば)。仕入先が空なら前回の発注先
    setLines((ls) => [...ls.filter((l) => l.name.trim()), ...items.map((it) => ({ id: tmpId(), orderId: o.id, productId: it.productId, name: it.name, spec: it.spec, qty: String(it.qty), unit: learned(it)?.unit ?? it.unit, catAuto: true, catHint: it.itemCategory }))]);
    const sup = items.map((it) => learned(it)?.supplierId).find((x) => x && suppliers.some((s) => s.id === x && s.active));
    if (!supplierId && sup && !sentLocked) setSupplierId(sup);
  };

  async function search() {
    const term = q.trim();
    if (term.length < 2) {
      setSearchError("2 文字以上で検索してください (受注番号・お客様・件名)");
      return;
    }
    const my = (searchSeq.current += 1);
    setSearching(true);
    setSearchError("");
    try {
      const res = await fetch(`/api/orders/lookup?q=${encodeURIComponent(term)}`, { cache: "no-store" });
      const data = (await res.json()) as { orders?: OrderOption[]; error?: string };
      if (my !== searchSeq.current) return;
      if (!res.ok) setSearchError(data.error ?? "検索できませんでした");
      setHits(data.orders ?? []);
    } catch {
      if (my === searchSeq.current) setSearchError("検索できませんでした。通信状況を確認してください");
    } finally {
      if (my === searchSeq.current) setSearching(false);
    }
  }

  function addOrder(o: OrderOption & { siteAddress: string }) {
    setOrders((os) => (os.some((x) => x.id === o.id) ? os : [...os, o]));
    setHits(null);
    setQ("");
  }

  const removeOrder = (id: string) => {
    setOrders((os) => os.filter((o) => o.id !== id));
    setLines((ls) => ls.map((l) => (l.orderId === id ? { ...l, orderId: undefined } : l)));
  };

  const storeOf = stores.find((s) => s.id === storeId);
  const usedOrders = orders.filter((o) => lines.some((l) => l.orderId === o.id));
  const auto = deliveryFor(deliveryRules, supplierId || undefined, lines, {
    store: { place: storeOf?.place ?? "", address: storeOf?.address ?? "" },
    sites: usedOrders.map((o) => ({ number: o.number, address: o.siteAddress })),
    addressOfName: (name) => places.find((p) => p.place === name)?.address,
  });
  const shownPlace = deliveryTouched ? place : auto.place;
  const shownAddress = deliveryTouched ? address : auto.address;
  const choose = (p: string, a: string) => {
    setDeliveryTouched(true);
    setPlace(p);
    setAddress(a);
  };

  return (
    <form action={action} className="space-y-5">
      <input type="hidden" name="lines" value={json} />
      <section className="rounded-2xl border border-line/70 bg-panel p-5 shadow-card">
        <h2 className="mb-3 text-[15px] font-semibold text-ink">発注先と納品先</h2>
        <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
          <label className="block">
            <span className="label">仕入先<span className="ml-1 text-critical">*</span></span>
            <select name="supplierId" className="field" value={supplierId} onChange={(e) => setSupplierId(e.target.value)} required disabled={sentLocked}>
              <option value="">選んでください</option>
              {suppliers.filter((s) => s.active || s.id === initial.supplierId).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.kind === "partner" ? "[協力業者] " : ""}{s.name}{s.fax ? ` (FAX ${s.fax})` : " (FAX 未登録)"}
                </option>
              ))}
            </select>
            {sentLocked && <input type="hidden" name="supplierId" value={supplierId} />}
            <span className="mt-1 block text-[11px] text-ink-3">{sentLocked ? "送信した発注書は仕入先を変えられません (複製して新しく作ります)" : "一覧にない仕入先は「仕入先・協力業者」で登録します"}</span>
          </label>
          <label className="block">
            <span className="label">送信先の FAX 番号</span>
            <input name="faxTo" className="field" inputMode="tel" defaultValue={initial.faxTo} placeholder={supplier?.fax ? `${supplier.fax} (仕入先の FAX)` : "例: 096-123-4567"} />
            <span className="mt-1 block text-[11px] text-ink-3">空欄のときは仕入先の FAX 番号に送ります。送信の前にもう一度確認します</span>
          </label>
          {canChooseStore && (
            <label className="block">
              <span className="label">発注元の店舗</span>
              <select name="storeId" className="field" value={storeId} onChange={(e) => setStoreId(e.target.value)}>
                {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <span className="mt-1 block text-[11px] text-ink-3">発注書を見られる範囲 (店舗のロール) と、発注書に載せる担当店舗</span>
            </label>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="label">発注日</span>
              <input type="date" name="issuedOn" className="field" defaultValue={initial.issuedOn} required />
            </label>
            <label className="block">
              <span className="label">着日 (全体の希望)</span>
              <input type="date" name="desiredDate" className="field" defaultValue={initial.desiredDate} />
            </label>
          </div>
          <label className="block">
            <span className="label">納品先<span className="ml-1 text-critical">*</span></span>
            <input name="deliveryPlace" className="field" value={shownPlace} onChange={(e) => choose(e.target.value, shownAddress)} required maxLength={100} data-testid="po-delivery-place" />
            <span className="mt-1 block text-[11px] text-ink-3" data-testid="po-delivery-reason">{deliveryTouched ? "手で決めた納品先です" : `自動: ${auto.reason}`}</span>
          </label>
          <label className="block">
            <span className="label">納品先の住所</span>
            <input name="deliveryAddress" className="field" value={shownAddress} onChange={(e) => choose(shownPlace, e.target.value)} maxLength={200} />
          </label>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
          {storeOf && (
            <button type="button" className="rounded-full border border-line px-2.5 py-1 text-ink-2 hover:bg-subtle" onClick={() => choose(storeOf.place, storeOf.address)}>
              発注元の店舗にする
            </button>
          )}
          {orders.filter((o) => o.siteAddress).map((o) => (
            <button key={o.id} type="button" className="rounded-full border border-line px-2.5 py-1 text-ink-2 hover:bg-subtle" onClick={() => choose(`現場直送 (${o.number})`, o.siteAddress)}>
              {o.number} の現場へ直送
            </button>
          ))}
          {places.map((p) => (
            <button key={p.id} type="button" className="rounded-full border border-line px-2.5 py-1 text-ink-2 hover:bg-subtle" onClick={() => choose(p.place, p.address)}>
              {p.place}へ
            </button>
          ))}
          <button type="button" className="rounded-full border border-line px-2.5 py-1 text-ink-2 hover:bg-subtle" onClick={() => choose(NO_DELIVERY_PLACE, "")}>
            {NO_DELIVERY_PLACE}
          </button>
          {deliveryTouched && (
            <button type="button" className="rounded-full border border-accent/50 px-2.5 py-1 text-accent hover:bg-accent-soft" onClick={() => setDeliveryTouched(false)}>
              自動に戻す ({auto.place || "発注元の店舗"})
            </button>
          )}
        </div>
        <label className="mt-3 flex items-start gap-2 text-sm text-ink-2">
          <input type="checkbox" name="showCustomer" defaultChecked={initial.showCustomer} className="mt-1" />
          <span>
            お客様の氏名・住所・電話番号を発注書に載せる
            <span className="block text-[11px] text-ink-3">現場直送で仕入先が直接連絡する場合など、必要なときだけ。既定では現場名に「〇〇邸」(名字だけ) と案件番号だけを載せます</span>
          </span>
        </label>
      </section>

      <section className="rounded-2xl border border-line/70 bg-panel p-5 shadow-card">
        <h2 className="mb-1 text-[15px] font-semibold text-ink">案件 (受注)</h2>
        <p className="mb-3 text-xs text-ink-3">同じ仕入先へ、複数の案件の材料をまとめて発注できます。案件を加えると、見積の明細から品目を選べます</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="block min-w-0 flex-1">
            <span className="label">案件を探す</span>
            <input
              className="field"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void search();
                }
              }}
              placeholder="受注番号・お客様の名前・件名"
              aria-label="案件を探す"
            />
          </label>
          <button type="button" onClick={() => void search()} className={buttonClass("secondary", "md")} disabled={searching}>
            <Search className="h-4 w-4" aria-hidden /> {searching ? "検索中…" : "検索"}
          </button>
        </div>
        {searchError && <p className="mt-2 text-xs text-critical-ink">{searchError}</p>}
        {hits && (
          <div className="mt-2 max-h-72 overflow-y-auto rounded-xl border border-line">
            {hits.length === 0 && <p className="p-3 text-xs text-ink-3">見つかりませんでした</p>}
            {hits.map((o) => (
              <div key={o.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line/60 px-3 py-2 last:border-0">
                <div className="min-w-0 text-sm">
                  <span className="font-mono text-xs">{o.number}</span> {o.customerName} 様 · {o.title}
                  <span className="ml-1 text-xs text-ink-3">{o.storeName}{o.scheduledStart ? ` · 施工 ${o.scheduledStart}` : ""}</span>
                </div>
                <button type="button" onClick={() => addOrder(o)} disabled={orders.some((x) => x.id === o.id)} className={buttonClass("soft", "sm")}>
                  {orders.some((x) => x.id === o.id) ? "追加済み" : "追加"}
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="mt-3 space-y-3">
          {orders.length === 0 && <p className="text-xs text-ink-3">案件はまだありません (在庫の補充など、案件のない発注もできます)</p>}
          {orders.map((o) => (
            <div key={o.id} className="rounded-xl border border-line bg-subtle/40 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 text-sm">
                  <span className="font-mono text-xs font-semibold">{o.number}</span> {o.customerName} 様 · {o.title}
                  <div className="text-xs text-ink-3">{o.storeName}{o.scheduledStart ? ` · 施工予定 ${o.scheduledStart}` : " · 施工日未定"}</div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => setLines((ls) => [...ls.filter((l) => l.name.trim()), blank(o.id)])} className={buttonClass("ghost", "sm")}>
                    <Plus className="h-3.5 w-3.5" aria-hidden /> 行を追加
                  </button>
                  {o.items.length > 0 && (
                    <button type="button" onClick={() => addItems(o, o.items)} className={buttonClass("soft", "sm")}>
                      <ListPlus className="h-3.5 w-3.5" aria-hidden /> 見積の明細をすべて追加
                    </button>
                  )}
                  <button type="button" onClick={() => removeOrder(o.id)} className={buttonClass("ghost", "sm")} aria-label={`${o.number} を外す`}>
                    <X className="h-3.5 w-3.5" aria-hidden /> 外す
                  </button>
                </div>
              </div>
              {o.items.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {o.items.map((it, k) => (
                    <button key={k} type="button" onClick={() => addItems(o, [it])} className="rounded-full border border-line bg-panel px-2.5 py-1 text-xs text-ink-2 hover:border-accent hover:text-accent">
                      + {it.name}{it.spec ? ` (${it.spec})` : ""} {it.qty}{it.unit}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-2xl border border-line/70 bg-panel p-5 shadow-card">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-ink">明細 <span className="text-sm font-normal text-ink-3">{lines.filter((l) => l.name.trim()).length} 行</span></h2>
          <button type="button" onClick={() => setLines((ls) => [...ls, blank(orders.length === 1 ? orders[0].id : undefined)])} className={buttonClass("secondary", "sm")}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> 行を追加
          </button>
        </div>
        <div className="space-y-3">
          {lines.map((l, i) => (
            <div key={l.id} className="rounded-xl border border-line p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink-2">{i + 1} 行目</span>
                <div className="flex gap-1">
                  <button type="button" onClick={() => move(i, -1)} className={buttonClass("ghost", "sm")} aria-label="上へ" disabled={i === 0}><ArrowUp className="h-3.5 w-3.5" aria-hidden /></button>
                  <button type="button" onClick={() => move(i, 1)} className={buttonClass("ghost", "sm")} aria-label="下へ" disabled={i === lines.length - 1}><ArrowDown className="h-3.5 w-3.5" aria-hidden /></button>
                  <button type="button" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, j) => j !== i) : [blank()]))} className={buttonClass("ghost", "sm", "text-critical hover:bg-critical-soft hover:text-critical-ink")} aria-label={`${i + 1} 行目を削除`}><Trash2 className="h-3.5 w-3.5" aria-hidden /></button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-6">
                <label className="col-span-2 block @3xl:col-span-2">
                  <span className="label">案件</span>
                  <select className="field" value={l.orderId ?? ""} onChange={(e) => update(i, { orderId: e.target.value || undefined })}>
                    <option value="">(案件なし)</option>
                    {orders.map((o) => <option key={o.id} value={o.id}>{o.number} {o.customerName} 様</option>)}
                  </select>
                </label>
                <label className="col-span-2 block @3xl:col-span-4">
                  <span className="label">商品マスタから選ぶ</span>
                  <select
                    className="field"
                    value={l.productId ?? ""}
                    onChange={(e) => {
                      const p = products.find((x) => x.id === e.target.value);
                      update(i, p ? { productId: p.id, name: p.name, spec: p.spec || l.spec, unit: learned({ name: p.name })?.unit ?? p.unit } : { productId: undefined });
                    }}
                  >
                    <option value="">(手入力)</option>
                    {products.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                  </select>
                </label>
                <label className="col-span-2 block @3xl:col-span-3">
                  <span className="label">商品名<span className="ml-1 text-critical">*</span></span>
                  <input className="field" value={l.name} onChange={(e) => update(i, { name: e.target.value })} maxLength={120} />
                </label>
                <label className="block">
                  <span className="label">品番</span>
                  <input className="field" value={l.code ?? ""} onChange={(e) => update(i, { code: e.target.value })} maxLength={60} />
                </label>
                <label className="col-span-1 block @3xl:col-span-2">
                  <span className="label">仕様 (等級・サイズ・色)</span>
                  <input className="field" value={l.spec ?? ""} onChange={(e) => update(i, { spec: e.target.value })} maxLength={200} />
                </label>
                <label className="block">
                  <span className="label">数量<span className="ml-1 text-critical">*</span></span>
                  <input className="field text-right" inputMode="decimal" value={l.qty} onChange={(e) => update(i, { qty: e.target.value })} />
                </label>
                <label className="block">
                  <span className="label">単位</span>
                  <input className="field" value={l.unit} onChange={(e) => update(i, { unit: e.target.value })} maxLength={10} />
                  {(() => {
                    const m = l.name.trim() ? learned(l) : undefined;
                    if (!m) return null;
                    return (
                      <span className="mt-1 block text-[11px] text-ink-3">
                        前回 {m.lastQty !== undefined ? `${m.lastQty} ` : ""}
                        {m.unit}
                        {m.supplierName ? ` (${m.supplierName})` : ""}
                        {m.unit !== l.unit.trim() && (
                          <button type="button" className="ml-1 text-accent hover:underline" onClick={() => update(i, { unit: m.unit })}>
                            「{m.unit}」にする
                          </button>
                        )}
                      </span>
                    );
                  })()}
                </label>
                <label className="col-span-2 block @3xl:col-span-2">
                  <span className="label">売上区分<span className="ml-1 text-critical">*</span></span>
                  <select
                    className={`field ${l.name.trim() && !categoryOf(l) ? "border-critical" : ""}`}
                    value={categoryOf(l)}
                    onChange={(e) => update(i, { itemCategory: e.target.value || undefined, catAuto: false })}
                    data-testid="po-line-category"
                  >
                    <option value="">選んでください</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label} ({c.note})
                      </option>
                    ))}
                    {categoryOf(l) && !categories.some((c) => c.id === categoryOf(l)) && <option value={categoryOf(l)}>{SALES_CATEGORY_SHORT[categoryOf(l)] ?? categoryOf(l)}</option>}
                  </select>
                  <span className="mt-1 block text-[11px] text-ink-3">
                    {l.catAuto ? (autoCategory(l) ? (l.catHint ? "自動: 案件の見積の明細の区分" : "自動: 品名・案件から") : "自動で決まりません。選んでください") : "手で選んだ区分"}
                    {!l.catAuto && autoCategory(l) && autoCategory(l) !== l.itemCategory && (
                      <button type="button" className="ml-1 text-accent hover:underline" onClick={() => update(i, { catAuto: true })}>
                        自動 ({SALES_CATEGORY_SHORT[autoCategory(l)!] ?? autoCategory(l)}) に戻す
                      </button>
                    )}
                  </span>
                </label>
                <label className="block">
                  <span className="label">着日</span>
                  <input type="date" className="field" value={l.dueDate ?? ""} onChange={(e) => update(i, { dueDate: e.target.value })} />
                </label>
                <label className="block">
                  <span className="label">単価 (任意)</span>
                  <input className="field text-right" inputMode="numeric" value={l.unitPrice ?? ""} onChange={(e) => update(i, { unitPrice: e.target.value })} placeholder="空欄可" />
                </label>
                <label className="col-span-2 block @3xl:col-span-2">
                  <span className="label">備考</span>
                  <input className="field" value={l.notes ?? ""} onChange={(e) => update(i, { notes: e.target.value })} maxLength={200} />
                </label>
              </div>
            </div>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-ink-3">売上区分は発注書の明細に載り、仕入先に請求書の明細にも書いていただくことで、請求書の材料費の区分 (畳・襖・カーテン・リフォーム・自社商品・諸経費) と店舗の振り分けに使います。障子の新調はリフォーム、網戸の新調は襖です。発注書の表は「区分・品名・数量・現場名・着日・備考」です (品番・仕様は品名の下、案件番号は現場名の下に載ります)。単価を入れた行は備考に単価を載せます。着日が空の行は全体の希望の着日を載せます。商品名が空の行は保存しません</p>
      </section>

      <section className="rounded-2xl border border-line/70 bg-panel p-5 shadow-card">
        <label className="block">
          <span className="label">備考 (発注書に載せます)</span>
          <textarea name="notes" className="field min-h-[88px]" defaultValue={initial.notes} maxLength={2000} placeholder="例: 午前中の納品をお願いします。在庫がない場合はご連絡ください" />
        </label>
      </section>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        <button type="submit" name="intent" value="draft" className={buttonClass("secondary", "md")}>下書きで保存</button>
        <button type="submit" name="intent" value="issue" className={buttonClass("primary", "md")}>保存して発行 (送信へ)</button>
      </div>
    </form>
  );
}
