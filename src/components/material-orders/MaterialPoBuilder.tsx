"use client";

import { useMemo, useState } from "react";
import { FileText, Info } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { NO_DELIVERY_PLACE, ruleFor, type DeliveryRule } from "@/lib/purchase-delivery";
import { SALES_CATEGORY_SHORT } from "@/lib/sales-category";

/**
 * 材料発注 → 発注書 (/material-orders/purchase。お客様のご回答 2026-12-08「■3 ③④⑥」)
 * 選んだ材料ごとに 仕入先 (前回の発注先から自動)・数量・単位 (前回の発注の単位から自動)・納品先 (きまりから自動。変えられる) を決め、
 * 仕入先 × 発注した店舗 × 納品先 ごとに 1 枚の発注書 (下書き) にまとめる。複数の案件をまとめても明細ごとに案件が残る
 */

export interface BuilderRow {
  key: string;
  title: string;
  name: string;
  code?: string;
  detail: string;
  orderId?: string;
  orderNumber?: string;
  customerName?: string;
  /** 発注した店舗 (発注書の店舗・店舗納品の納品先) */
  storeId: string;
  storeName: string;
  siteAddress: string;
  qty?: number;
  unit: string;
  /** 材料の単位 (見積から計算した数量の単位) */
  materialUnit?: string;
  learned?: { unit: string; lastQty?: number; lastAt: string; supplierName?: string; count: number; fixed?: boolean };
  supplierId: string;
  supplierHint?: string;
  /** 売上区分 (案件の見積の明細から自動。お客様のご要望 2026-12-08) */
  category?: string;
}

interface Props {
  action: (formData: FormData) => void | Promise<void>;
  rows: BuilderRow[];
  suppliers: { id: string; name: string; fax: string; kind: string }[];
  rules: DeliveryRule[];
  returnTo: string;
  /** 売上区分の選択肢 */
  categories: { id: string; label: string; note: string }[];
}

interface State {
  supplierId: string;
  qty: string;
  unit: string;
  delivery: string;
  touched: boolean;
  category: string;
}

/** きまりからの納品先 (store / site / place:<ID> / none) と理由 */
function ruleDelivery(rules: DeliveryRule[], supplierId: string, r: BuilderRow): { value: string; reason: string } {
  const rule = ruleFor(rules, supplierId || undefined, [{ name: r.name, code: r.code }]);
  if (!rule || rule.mode === "store") return { value: "store", reason: rule ? `きまり「${rule.label}」` : "基本 (発注した店舗)" };
  if (rule.mode === "place") return { value: `place:${rule.id}`, reason: `きまり「${rule.label}」` };
  if (rule.mode === "none") return { value: "none", reason: `きまり「${rule.label}」` };
  return r.siteAddress ? { value: "site", reason: `きまり「${rule.label}」` } : { value: "store", reason: `きまり「${rule.label}」は現場直送ですが、現場の住所がないため店舗にしました` };
}

export function MaterialPoBuilder({ action, rows, suppliers, rules, returnTo, categories }: Props) {
  const places = rules.filter((r) => r.mode === "place");
  const [state, setState] = useState<Record<string, State>>(() =>
    Object.fromEntries(rows.map((r) => [r.key, { supplierId: r.supplierId, qty: r.qty !== undefined ? String(r.qty) : "", unit: r.unit, delivery: ruleDelivery(rules, r.supplierId, r).value, touched: false, category: r.category ?? "" }])),
  );
  const [all, setAll] = useState("");
  const set = (key: string, patch: Partial<State>) =>
    setState((cur) => {
      const row = rows.find((r) => r.key === key)!;
      const next = { ...cur[key], ...patch };
      // 仕入先を変えたら、納品先を手で選んでいなければきまりで選び直す
      if (patch.supplierId !== undefined && !next.touched) next.delivery = ruleDelivery(rules, next.supplierId, row).value;
      return { ...cur, [key]: next };
    });
  const supplierName = (id: string) => suppliers.find((s) => s.id === id)?.name ?? "";
  const deliveryLabel = (r: BuilderRow, v: string) =>
    v === "site" ? `現場直送 (${r.orderNumber ?? ""})` : v === "none" ? NO_DELIVERY_PLACE : v.startsWith("place:") ? (places.find((p) => `place:${p.id}` === v)?.place ?? "登録した場所") : `${r.storeName} (発注した店舗)`;

  // 仕入先 × 発注した店舗 × 納品先 ごとの発注書
  const groups = useMemo(() => {
    const out = new Map<string, { supplierId: string; delivery: string; rows: BuilderRow[] }>();
    for (const r of rows) {
      const st = state[r.key];
      if (!st.supplierId) continue;
      const d = st.delivery === "site" ? `site:${r.orderId}` : st.delivery;
      const k = `${st.supplierId}|${r.storeId}|${d}`;
      const g = out.get(k) ?? { supplierId: st.supplierId, delivery: st.delivery, rows: [] };
      g.rows.push(r);
      out.set(k, g);
    }
    return [...out.values()];
  }, [rows, state]);
  const missing = rows.filter((r) => !state[r.key].supplierId).length;
  const badQty = rows.filter((r) => !(Number(state[r.key].qty.replace(/[,，\s]/g, "")) > 0)).length;
  const noCategory = rows.filter((r) => !state[r.key].category).length;
  const plan = JSON.stringify(rows.map((r) => ({ key: r.key, ...state[r.key] })));

  return (
    <form action={action} className="space-y-4">
      <NoEnterSubmit />
      <input type="hidden" name="plan" value={plan} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {rows.map((r) => (
        <input key={r.key} type="hidden" name="key" value={r.key} />
      ))}
      <div className="flex flex-wrap items-end gap-2 rounded-xl border border-line bg-subtle/50 px-3 py-2">
        <label className="block min-w-[14rem] flex-1">
          <span className="text-[11px] text-ink-3">すべての材料の仕入先をまとめて選ぶ (例: 佐藤へ複数の案件をまとめて)</span>
          <select className="field h-9 py-1 text-sm" value={all} onChange={(e) => setAll(e.target.value)}>
            <option value="">選んでください</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.kind === "partner" ? "[協力業者] " : ""}
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={buttonClass("secondary", "sm")} disabled={!all} onClick={() => rows.forEach((r) => set(r.key, { supplierId: all }))}>
          すべてに入れる
        </button>
      </div>

      <ul className="space-y-2">
        {rows.map((r) => {
          const st = state[r.key];
          const auto = ruleDelivery(rules, st.supplierId, r);
          const unitChanged = r.learned && r.materialUnit && r.learned.unit !== r.materialUnit;
          return (
            <li key={r.key} className="rounded-xl border border-line bg-panel px-3 py-2" data-testid="po-builder-row">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <span className="text-lg font-bold text-ink">{r.title}</span>
                <span className="text-xs text-ink-2">
                  {r.orderNumber ? `${r.orderNumber}${r.customerName ? ` ${r.customerName} 様` : ""}` : "案件なし"} · {r.storeName}
                </span>
              </div>
              {r.detail && <div className="text-[11px] text-ink-3">{r.detail}</div>}
              <div className="mt-2 grid grid-cols-2 gap-2 @3xl:grid-cols-6">
                <label className="col-span-2 block @3xl:col-span-2">
                  <span className="text-[11px] text-ink-3">仕入先 *</span>
                  <select className="field h-9 py-1 text-sm" value={st.supplierId} onChange={(e) => set(r.key, { supplierId: e.target.value })} data-testid="po-builder-supplier">
                    <option value="">選んでください</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.kind === "partner" ? "[協力業者] " : ""}
                        {s.name}
                        {s.fax ? "" : " (FAX 未登録)"}
                      </option>
                    ))}
                  </select>
                  {r.supplierHint && <span className="mt-0.5 block text-[11px] text-ink-3">{r.supplierHint}</span>}
                </label>
                <label className="block">
                  <span className="text-[11px] text-ink-3">数量 *</span>
                  <input className={`field h-9 py-1 text-right text-sm ${unitChanged ? "border-warn" : ""}`} inputMode="decimal" value={st.qty} onChange={(e) => set(r.key, { qty: e.target.value })} />
                </label>
                <label className="block">
                  <span className="text-[11px] text-ink-3">単位</span>
                  <input className="field h-9 py-1 text-sm" value={st.unit} onChange={(e) => set(r.key, { unit: e.target.value })} maxLength={10} data-testid="po-builder-unit" />
                </label>
                <label className="col-span-2 block @3xl:col-span-2">
                  <span className="text-[11px] text-ink-3">売上区分 *</span>
                  <select className={`field h-9 py-1 text-sm ${st.category ? "" : "border-critical"}`} value={st.category} onChange={(e) => set(r.key, { category: e.target.value })} data-testid="po-builder-category">
                    <option value="">選んでください</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label} ({c.note})
                      </option>
                    ))}
                  </select>
                  <span className="mt-0.5 block text-[11px] text-ink-3">{r.category ? (st.category === r.category ? "案件の見積の明細から自動" : `手で選びました (自動: ${SALES_CATEGORY_SHORT[r.category] ?? r.category})`) : "自動で決まりませんでした。選んでください"}</span>
                </label>
                <label className="col-span-2 block @3xl:col-span-2">
                  <span className="text-[11px] text-ink-3">納品先</span>
                  <select className="field h-9 py-1 text-sm" value={st.delivery} onChange={(e) => set(r.key, { delivery: e.target.value, touched: true })} data-testid="po-builder-delivery">
                    <option value="store">{r.storeName} (発注した店舗)</option>
                    <option value="site" disabled={!r.siteAddress || !r.orderId}>
                      現場直送{r.orderNumber ? ` (${r.orderNumber})` : ""}
                      {r.siteAddress ? ` ${r.siteAddress}` : " (現場の住所なし)"}
                    </option>
                    {places.map((p) => (
                      <option key={p.id} value={`place:${p.id}`}>
                        {p.place} ({p.label})
                      </option>
                    ))}
                    <option value="none">{NO_DELIVERY_PLACE}</option>
                  </select>
                  <span className="mt-0.5 block text-[11px] text-ink-3">{st.touched && st.delivery !== auto.value ? `手で選びました (自動: ${deliveryLabel(r, auto.value)})` : `自動: ${auto.reason}`}</span>
                </label>
              </div>
              {r.learned && (
                <p className={`mt-1 flex items-start gap-1 text-[11px] ${unitChanged ? "text-warn-ink" : "text-ink-3"}`}>
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>
                    {r.learned.fixed ? "決めた単位" : "前回の発注"}: {r.learned.lastQty !== undefined ? `${r.learned.lastQty} ` : ""}
                    {r.learned.unit}
                    {r.learned.supplierName ? ` (${r.learned.supplierName})` : ""}
                    {r.learned.lastAt ? ` · ${r.learned.lastAt.slice(0, 10)}` : ""} · {r.learned.count} 回
                    {unitChanged ? ` — 単位を「${r.learned.unit}」にしました。見積から計算した数量は ${r.qty ?? "-"}${r.materialUnit} です。数量を確かめてください` : ""}
                  </span>
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <section className="rounded-2xl border border-accent/40 bg-accent-soft/30 p-4">
        <h2 className="mb-2 text-sm font-semibold text-ink">作る発注書 ({groups.length} 枚・下書き)</h2>
        {groups.length === 0 && <p className="text-xs text-ink-3">仕入先を選ぶと、ここに発注書のまとまりが出ます。</p>}
        <ol className="space-y-1 text-xs text-ink-2">
          {groups.map((g, i) => {
            const cases = new Set(g.rows.map((r) => r.orderNumber).filter(Boolean));
            return (
              <li key={i} data-testid="po-builder-group">
                {i + 1}. <span className="font-semibold text-ink">{supplierName(g.supplierId)}</span> · 納品先 {deliveryLabel(g.rows[0], g.delivery)} · 明細 {g.rows.length} 行
                {cases.size ? ` (案件 ${[...cases].join("・")})` : " (案件なし)"}
              </li>
            );
          })}
        </ol>
        {missing > 0 && <p className="mt-2 text-xs text-critical-ink">仕入先を選んでいない材料が {missing} 件あります。</p>}
        {badQty > 0 && <p className="mt-2 text-xs text-critical-ink">数量が空か 0 の材料が {badQty} 件あります。</p>}
        {noCategory > 0 && <p className="mt-2 text-xs text-critical-ink">売上区分を選んでいない材料が {noCategory} 件あります。</p>}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <PendingButton type="submit" className={buttonClass("primary", "md")} disabled={missing > 0 || badQty > 0 || noCategory > 0 || !rows.length} data-testid="po-builder-submit">
            <FileText className="h-4 w-4" aria-hidden /> 発注書を作る (下書き)
          </PendingButton>
          <span className="text-[11px] text-ink-3">作ったあと、発注書の画面で内容を確かめて「発行」し、FAX などで送ってください。送ると材料が「発注済み」になります。</span>
        </div>
      </section>
    </form>
  );
}
