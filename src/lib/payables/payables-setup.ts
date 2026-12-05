import type { BillVia, BookAs, Database, PurchasePayMethod, StoreId, Supplier, SupplierFixedLine } from "@/lib/db/types";
import { fixedLinesText } from "./fixed-lines";
import { recurringOf, RECURRING_ID, type RecurringPayment } from "./recurring";
import { supplierKey } from "./takeover";
import { cleanBillUrl, normSender } from "@/lib/bills/senders";

/**
 * 支払の管理の初めの設定 (お客様の資料・ご説明 2026-12-05)
 * ------------------------------------------------------------
 * - fixed: 毎月定額で請求書のない支払 (栄工業団地の一般賦課金・固定資産税) を仕入先の payProfile.fixedLines に
 * - suppliers: 口座振替などで払う支払先 (買掛支払管理の表にない) を仕入先に登録 (同じ名前があれば登録しない。支払条件は月末締め・翌月末払いの既定)
 * - recurring: 口座振替の毎月の引落を「定期の支払」(settings の recurring_payments) に (key ごとに 1 件・何度実行しても同じ)
 * - sources: 請求書の受け取り方 (受け取り方・メモ・送ってくるアドレス・取得するページ) を仕入先に (空の項目だけ。アドレスは足す)
 * 人が入れた値は変えない (定額の行が違うときは replace のときだけ)。値 (名前・金額・口座) はコードに書かず、本文で受け取る
 */

export interface PayablesSetupSpec {
  fixed?: { supplier: string; lines: SupplierFixedLine[]; replace?: boolean }[];
  suppliers?: { name: string; kana?: string; category?: string; payMethod: PurchasePayMethod; bookAs?: BookAs; via?: BillVia; viaNote?: string; registrationNumber?: string; notes?: string }[];
  recurring?: { key: string; name: string; supplier?: string; storeId: StoreId; account: string; amount?: number; method?: PurchasePayMethod; day: number; every?: number; from: string; to?: string; note?: string }[];
  sources?: { supplier: string; via?: BillVia; viaNote?: string; url?: string; senders?: string[] }[];
}

export interface PayablesSetupPlan {
  fixed: { supplier: string; supplierId?: string; action: "set" | "same" | "differs" | "missing"; before?: string; after: string }[];
  suppliers: { name: string; action: "create" | "same"; supplierId?: string }[];
  recurring: { key: string; name: string; action: "create" | "same"; supplier?: string }[];
  sources: { supplier: string; supplierId?: string; action: "set" | "same" | "missing"; fills: string[] }[];
  problems: string[];
}

const RECURRING_PREFIX = "rec_setup_";

function findSupplier(suppliers: Supplier[], ref: string): Supplier | undefined {
  const byCode = suppliers.filter((s) => s.payProfile?.code === ref);
  if (byCode.length === 1) return byCode[0];
  const k = supplierKey(ref);
  const hits = suppliers.filter((s) => supplierKey(s.name) === k);
  return hits.length === 1 ? hits[0] : undefined;
}

export function planPayablesSetup(db: Pick<Database, "suppliers" | "settings" | "stores">, spec: PayablesSetupSpec, accounts: readonly string[]): PayablesSetupPlan {
  const problems: string[] = [];
  const plan: PayablesSetupPlan = { fixed: [], suppliers: [], recurring: [], sources: [], problems };
  for (const f of spec.fixed ?? []) {
    const s = findSupplier(db.suppliers, f.supplier);
    const after = fixedLinesText(f.lines);
    for (const l of f.lines) {
      if (!l.label || !Number.isInteger(l.amount) || l.amount <= 0) problems.push(`${f.supplier}: 定額の行「${l.label}」の金額を確かめてください`);
      if (!accounts.includes(l.account)) problems.push(`${f.supplier}: 勘定科目「${l.account}」は仕入請求書の科目にありません`);
      if (l.storeId && !db.stores.some((x) => x.id === l.storeId)) problems.push(`${f.supplier}: 店舗「${l.storeId}」がありません`);
    }
    if (!s) {
      plan.fixed.push({ supplier: f.supplier, action: "missing", after });
      problems.push(`仕入先「${f.supplier}」が見つかりません (取引先コードか名前)`);
      continue;
    }
    const before = fixedLinesText(s.payProfile?.fixedLines);
    plan.fixed.push({ supplier: s.name, supplierId: s.id, action: !before ? "set" : before === after ? "same" : f.replace ? "set" : "differs", before: before || undefined, after });
  }
  const names = new Set<string>();
  for (const x of spec.suppliers ?? []) {
    if (!x.name?.trim()) {
      problems.push("仕入先の名前が空です");
      continue;
    }
    const k = supplierKey(x.name);
    if (names.has(k)) problems.push(`仕入先「${x.name}」が 2 回あります`);
    names.add(k);
    const s = db.suppliers.find((y) => supplierKey(y.name) === k);
    plan.suppliers.push({ name: x.name, action: s ? "same" : "create", supplierId: s?.id });
  }
  const existing = new Set(recurringOf(db.settings).items.map((i) => i.id));
  for (const r of spec.recurring ?? []) {
    if (!/^[a-z0-9_-]{2,40}$/.test(r.key ?? "")) problems.push(`定期の支払の key「${r.key}」は半角の英小文字・数字・- _ で`);
    if (!db.stores.some((x) => x.id === r.storeId)) problems.push(`${r.name}: 店舗「${r.storeId}」がありません`);
    if (!accounts.includes(r.account)) problems.push(`${r.name}: 勘定科目「${r.account}」は仕入請求書の科目にありません`);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(r.from ?? "")) problems.push(`${r.name}: 始まりの月 (YYYY-MM)`);
    if (!(r.day >= 1 && r.day <= 31)) problems.push(`${r.name}: 引落の日 (1〜31)`);
    const supplierKnown = !r.supplier || findSupplier(db.suppliers, r.supplier) || (spec.suppliers ?? []).some((x) => supplierKey(x.name) === supplierKey(r.supplier!));
    if (!supplierKnown) problems.push(`${r.name}: 仕入先「${r.supplier}」が見つかりません`);
    plan.recurring.push({ key: r.key, name: r.name, action: existing.has(RECURRING_PREFIX + r.key) ? "same" : "create", supplier: r.supplier });
  }
  for (const x of spec.sources ?? []) {
    const s = findSupplier(db.suppliers, x.supplier);
    const creating = !s && (spec.suppliers ?? []).some((y) => supplierKey(y.name) === supplierKey(x.supplier));
    const bad = (x.senders ?? []).filter((a) => !normSender(a));
    if (bad.length) problems.push(`${x.supplier}: アドレス「${bad.join("・")}」`);
    if (x.url && !cleanBillUrl(x.url)) problems.push(`${x.supplier}: 取得するページ「${x.url}」は http(s) の URL で`);
    if (!s && !creating) {
      plan.sources.push({ supplier: x.supplier, action: "missing", fills: [] });
      problems.push(`受け取り方の仕入先「${x.supplier}」が見つかりません`);
      continue;
    }
    const fills = sourceFills(s?.payProfile, x);
    plan.sources.push({ supplier: s?.name ?? x.supplier, supplierId: s?.id, action: fills.length ? "set" : "same", fills });
  }
  return plan;
}

type SourceSpec = NonNullable<PayablesSetupSpec["sources"]>[number];

/** 受け取り方の空の項目に入れるもの (アドレスはないものを足す) */
function sourceFills(p: Supplier["payProfile"] | undefined, x: SourceSpec): string[] {
  const fills: string[] = [];
  if (x.via && !p?.via) fills.push("受け取り方");
  if (x.viaNote && !p?.viaNote) fills.push("受け取り方のメモ");
  if (x.url && !p?.billUrl && cleanBillUrl(x.url)) fills.push("取得するページ");
  const have = new Set((p?.billSenders ?? []).map(normSender));
  if ((x.senders ?? []).some((a) => normSender(a) && !have.has(normSender(a)))) fills.push("送ってくるアドレス");
  return fills;
}

function applySource(s: Supplier, x: SourceSpec, now: string): string[] {
  const fills = sourceFills(s.payProfile, x);
  if (!fills.length) return [];
  const p = { ...(s.payProfile ?? {}) };
  if (fills.includes("受け取り方")) p.via = x.via;
  if (fills.includes("受け取り方のメモ")) p.viaNote = x.viaNote!.slice(0, 200);
  if (fills.includes("取得するページ")) p.billUrl = cleanBillUrl(x.url);
  if (fills.includes("送ってくるアドレス")) p.billSenders = [...new Set([...(p.billSenders ?? []), ...((x.senders ?? []).map(normSender).filter(Boolean) as string[])])].slice(0, 20);
  s.payProfile = p;
  s.updatedAt = now;
  return fills;
}

/** 計画どおりに書く (mutate の中。planPayablesSetup をもう一度呼んで problems がないときだけ) */
export function applyPayablesSetup(db: Database, spec: PayablesSetupSpec, plan: PayablesSetupPlan, newId: () => string, userId: string, now: string): { fixed: Supplier[]; created: Supplier[]; recurring: RecurringPayment[]; sources: { supplier: Supplier; fills: string[] }[] } {
  const out = { fixed: [] as Supplier[], created: [] as Supplier[], recurring: [] as RecurringPayment[], sources: [] as { supplier: Supplier; fills: string[] }[] };
  for (const x of spec.suppliers ?? []) {
    const p = plan.suppliers.find((y) => y.name === x.name);
    if (p?.action !== "create") continue;
    const s: Supplier = {
      id: newId(),
      name: x.name.trim().slice(0, 100),
      ...(x.kana ? { kana: x.kana } : {}),
      kind: "supplier",
      category: x.category || "未分類",
      paymentTerms: "月末締め 翌月末払い",
      closingDay: 31,
      payMonthOffset: 1,
      payDay: 31,
      payMethod: x.payMethod,
      ...(x.registrationNumber ? { registrationNumber: x.registrationNumber } : {}),
      ...(x.notes ? { notes: x.notes } : {}),
      payProfile: JSON.parse(JSON.stringify({ cycle: "monthly", via: x.via, viaNote: x.viaNote, bookAs: x.bookAs })),
      active: true,
      createdAt: now,
      updatedAt: now,
    } as Supplier;
    db.suppliers.push(s);
    out.created.push(s);
  }
  for (const f of spec.fixed ?? []) {
    const p = plan.fixed.find((y) => y.supplier === (findSupplier(db.suppliers, f.supplier)?.name ?? f.supplier));
    if (p?.action !== "set" || !p.supplierId) continue;
    const s = db.suppliers.find((y) => y.id === p.supplierId);
    if (!s) continue;
    s.payProfile = { ...(s.payProfile ?? {}), fixedLines: f.lines.map((l) => ({ label: l.label, amount: l.amount, account: l.account, ...(l.storeId ? { storeId: l.storeId } : {}) })) };
    s.updatedAt = now;
    out.fixed.push(s);
  }
  for (const x of spec.sources ?? []) {
    const s = findSupplier(db.suppliers, x.supplier);
    if (!s) continue;
    const fills = applySource(s, x, now);
    if (fills.length) out.sources.push({ supplier: s, fills });
  }
  const book = recurringOf(db.settings);
  for (const r of spec.recurring ?? []) {
    const id = RECURRING_PREFIX + r.key;
    if (book.items.some((i) => i.id === id)) continue;
    const supplier = r.supplier ? findSupplier(db.suppliers, r.supplier) : undefined;
    const item: RecurringPayment = { id, name: r.name.slice(0, 60), ...(supplier ? { supplierId: supplier.id } : {}), storeId: r.storeId, account: r.account, amount: Math.max(0, Math.round(r.amount ?? 0)), method: r.method ?? "debit", day: r.day, every: r.every ?? 1, from: r.from, ...(r.to ? { to: r.to } : {}), ...(r.note ? { note: r.note.slice(0, 200) } : {}), active: true };
    book.items.push(item);
    out.recurring.push(item);
  }
  if (out.recurring.length) {
    const row = db.settings.find((s) => s.id === RECURRING_ID);
    const value = JSON.parse(JSON.stringify(book));
    if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
    else db.settings.push({ id: RECURRING_ID, value, updatedBy: userId, updatedAt: now });
  }
  return out;
}
