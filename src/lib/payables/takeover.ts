import type { BookAs, Database, PayPlanSection, PurchaseAccountSplit, PurchaseInvoice, StoreId, Supplier, SupplierPayProfile } from "@/lib/db/types";
import { OPENING_PURCHASE_PREFIX, isOpeningPurchase } from "@/lib/payables/opening";
import { monthEnd } from "@/lib/payables/ap-monthly";
import { dueDateFor, supplierTerms } from "@/lib/suppliers";

/**
 * 仕入先と以前の買掛残高の引き継ぎ (いまの「買掛支払管理」の .xlsx から。経理の第 1 段階)
 * ------------------------------------------------------------
 * - 仕入先: 「取引先マスター」(コード・取引先・支払サイト(月)・手数料負担・手数料・非インボイス)。登録済み (同じコード・同じ名前) は空の項目だけ入れる
 * - 以前の買掛残高: 「月別買掛入力」の 店舗 × 科目 × 月の仕入のうち、選んだ月末にまだ払っていない月の分を、仕入先 × 請求の月 × 区分ごとに
 *   1 枚の仕入請求書 (支払待ち) にする。支払サイト 1 か月 = その月の仕入 / 2 か月 = 前の月とその月の仕入
 * - 支払予定表 (.xlsx) を一緒に読むと、支払予定表の欄と並びも入れる
 * 読み取り (readTakeover) と計画 (planTakeover) は何も書かない。書くのは applySuppliers・applyOpenings (どちらも、もう一度実行しても増えない)
 */

export interface TakeoverTable {
  name: string;
  rows: string[][];
}

export interface TkSupplier {
  code: string;
  name: string;
  site?: number;
  feeBearer?: "ours" | "theirs";
  fee?: number;
  nonInvoice: boolean;
}

export interface TkLine {
  row: number;
  code: string;
  name: string;
  storeRaw: string;
  account: string;
  months: Record<string, { bill: number; pay: number; balance: number }>;
}

export interface TakeoverFile {
  suppliers: TkSupplier[];
  lines: TkLine[];
  /** 月別買掛入力にある月 (古い順) */
  months: string[];
  plan: { name: string; group: PayPlanSection; order: number }[];
  planSheet?: string;
  problems: string[];
}

const nfkc = (v: string | undefined) => (v ?? "").normalize("NFKC").trim();
const flat = (v: string | undefined) => nfkc(v).replace(/\s+/g, "");
const num = (v: string | undefined): number => {
  const t = flat(v).replace(/[,¥円]/g, "").replace(/^[▲△]/, "-");
  return /^-?\d+(\.\d+)?$/.test(t) ? Math.round(Number(t)) : 0;
};

/** 名前の照合 (全角・半角、空白、会社の種類、記号の違いを除く) */
export const supplierKey = (name: string): string =>
  flat(name)
    .toLowerCase()
    .replace(/株式会社|有限会社|合同会社|合資会社|\((株|有|同|資)\)/g, "")
    .replace(/[()「」・.,，、。\-‐－―ー〜~]/g, "");

const headerOf = (rows: string[][], need: string[]): { at: number; col: Map<string, number> } | undefined => {
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const cells = rows[i].map(flat);
    if (need.every((n) => cells.some((c) => c.startsWith(n)))) return { at: i, col: new Map(cells.map((c, k) => [c, k] as [string, number]).filter(([c]) => c).reverse()) };
  }
  return undefined;
};

const PLAN_LABELS: [RegExp, PayPlanSection][] = [
  [/^畳計$/, "tatami"],
  [/^リフォーム計$/, "reform"],
  [/^襖計$/, "fusuma"],
  [/^広告宣伝計$/, "ad"],
  [/^未払計$/, "accrued"],
  [/^その他計$/, "other"],
  [/^現金払計$/, "cash"],
];

/** 支払予定表の 1 枚 (A・F・L・Q 列の名前。「畳 計」などの行までが 1 つの欄) */
function planNames(rows: string[][]): TakeoverFile["plan"] {
  const out: TakeoverFile["plan"] = [];
  for (const c of [0, 5, 11, 16]) {
    let names: string[] = [];
    for (let r = 3; r < Math.min(rows.length, 60); r++) {
      const v = flat(rows[r]?.[c]);
      if (!v) continue;
      const hit = PLAN_LABELS.find(([re]) => re.test(v));
      if (!hit) {
        if (!/^\d+$/.test(v) && !/合計|総計|当月払/.test(v)) names.push(v);
        continue;
      }
      names.forEach((name, i) => out.push({ name: name.replace(/(?<=\D)\d$/, ""), group: hit[1], order: i + 1 }));
      names = [];
    }
  }
  return out;
}

export function readTakeover(tables: TakeoverTable[]): TakeoverFile {
  const file: TakeoverFile = { suppliers: [], lines: [], months: [], plan: [], problems: [] };
  for (const t of tables) {
    const led = headerOf(t.rows, ["コード", "取引先", "店舗", "科目"]);
    if (led) {
      const cols = [...led.col].map(([k, i]) => ({ i, m: k.match(/^(\d{4})-(\d{2})(仕入|支払|残高)$/) })).filter((x) => x.m);
      if (!cols.length) continue;
      const months = [...new Set(cols.map((x) => `${x.m![1]}-${x.m![2]}`))].sort();
      file.months = [...new Set([...file.months, ...months])].sort();
      const at = (k: string) => [...led.col].find(([c]) => c.startsWith(k))?.[1] ?? -1;
      t.rows.slice(led.at + 1).forEach((r, n) => {
        const code = flat(r[at("コード")]);
        if (!code) return;
        const line: TkLine = { row: led.at + 2 + n, code, name: nfkc(r[at("取引先")]), storeRaw: flat(r[at("店舗")]), account: flat(r[at("科目")]).replace(/\)[ァ-ヶー]+$/, ")"), months: {} };
        for (const x of cols) {
          const m = `${x.m![1]}-${x.m![2]}`;
          const cell = (line.months[m] ??= { bill: 0, pay: 0, balance: 0 });
          const v = num(r[x.i]);
          if (x.m![3] === "仕入") cell.bill = v;
          else if (x.m![3] === "支払") cell.pay = v;
          else cell.balance = v;
        }
        file.lines.push(line);
      });
      continue;
    }
    const mas = headerOf(t.rows, ["コード", "取引先", "支払サイト"]);
    if (mas) {
      const at = (k: string) => [...mas.col].find(([c]) => c.startsWith(k))?.[1] ?? -1;
      for (const r of t.rows.slice(mas.at + 1)) {
        const code = flat(r[at("コード")]);
        const name = nfkc(r[at("取引先")]);
        if (!code || !name) continue;
        if (file.suppliers.some((s) => s.code === code)) {
          file.problems.push(`取引先マスターに同じコード ${code} が 2 つあります (${name})。先の行を使います`);
          continue;
        }
        const site = flat(r[at("支払サイト")]);
        const bearer = flat(r[at("手数料負担")]);
        const fee = flat(r[at("手数料(円)")]);
        file.suppliers.push({ code, name, site: /^[0-3]$/.test(site) ? Number(site) : undefined, feeBearer: bearer === "先方" ? "theirs" : bearer === "当方" ? "ours" : undefined, fee: /^\d+$/.test(fee) ? Number(fee) : undefined, nonInvoice: /^(非|☆|○|1)/.test(flat(r[at("非インボイス")])) });
      }
    }
  }
  // 支払予定表 (シートの名前「2026.10」) の一番新しい月で、名前の並びのあるもの
  const plans = tables
    .map((t) => ({ t, m: t.name.match(/(\d{4})\.(\d{1,2})\s*$/) }))
    .filter((x) => x.m && x.t.rows.some((r) => r.some((c) => /^畳計$/.test(flat(c)))))
    .map((x) => ({ key: Number(x.m![1]) * 12 + Number(x.m![2]), name: x.t.name.split(" / ").at(-1)!, list: planNames(x.t.rows) }))
    .filter((x) => x.list.length)
    .sort((a, b) => b.list.length - a.list.length || b.key - a.key);
  const best = plans.length ? [...plans].sort((a, b) => Number(b.list.length >= plans[0].list.length * 0.9) - Number(a.list.length >= plans[0].list.length * 0.9) || b.key - a.key)[0] : undefined;
  if (best) {
    file.plan = best.list;
    file.planSheet = best.name;
  }
  if (!file.suppliers.length) file.problems.push("「取引先マスター」(コード・取引先・支払サイト) の表が見つかりません");
  if (!file.lines.length) file.problems.push("「月別買掛入力」(コード・取引先・店舗・科目と、月ごとの仕入・支払・残高) の表が見つかりません");
  const known = new Set(file.suppliers.map((s) => s.code));
  for (const l of file.lines) if (!known.has(l.code)) file.problems.push(`月別買掛入力 ${l.row} 行目: コード ${l.code} (${l.name}) が取引先マスターにありません`);
  return file;
}

/* ---------------- 計画 ---------------- */

export interface TkSupplierPlan {
  code: string;
  name: string;
  action: "create" | "fill" | "same";
  supplierId?: string;
  /** 登録済みの名前 (違うとき) */
  registeredAs?: string;
  /** 入れる項目 (日本語) */
  fills: string[];
  values: Pick<Supplier, "name" | "kind" | "category" | "paymentTerms" | "closingDay"> & Partial<Pick<Supplier, "payMonthOffset" | "payDay" | "payMethod">> & { payProfile: SupplierPayProfile };
}

export interface TkOpening {
  id: string;
  code: string;
  name: string;
  /** 請求の月 */
  billed: string;
  invoiceDate: string;
  dueDate: string;
  book: BookAs;
  splits: PurchaseAccountSplit[];
  amount: number;
  /** 登録済み (前に引き継いだ請求書) */
  exists: boolean;
}

export interface TkCheck {
  code: string;
  name: string;
  workbook: number;
  opening: number;
  diff: number;
}

export interface TakeoverPlan {
  month: string;
  suppliers: TkSupplierPlan[];
  openings: TkOpening[];
  checks: TkCheck[];
  totals: { workbook: number; opening: number; diff: number };
  /** 取り込めない理由 (買掛残高) */
  blocked?: string;
  problems: string[];
}

export const prevMonthOf = (month: string, n = 1): string => {
  const k = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 - n;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`;
};

/** 仕入の入っている一番新しい月 */
export function latestBilledMonth(file: TakeoverFile): string | undefined {
  return [...file.months].reverse().find((m) => file.lines.some((l) => l.months[m]?.bill));
}

const ACCRUED = "未払金";

function storeIdOf(db: Pick<Database, "stores">, raw: string): StoreId | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("本部")) return db.stores.find((s) => s.kind === "hq")?.id;
  return db.stores.find((s) => s.kind !== "hq" && (s.name.startsWith(raw) || s.shortName.startsWith(raw)))?.id;
}

function termsText(site: number | undefined): string {
  return site === undefined ? "" : `月末締め ${["当月", "翌月", "翌々月", "3か月後"][site]}末払い`;
}

export function planTakeover(db: Pick<Database, "suppliers" | "purchases" | "stores">, file: TakeoverFile, month: string, today: string): TakeoverPlan {
  const problems = [...file.problems];
  const byCode = new Map(file.suppliers.map((s) => [s.code, s]));
  const linesOf = new Map<string, TkLine[]>();
  for (const l of file.lines) linesOf.set(l.code, [...(linesOf.get(l.code) ?? []), l]);

  // 支払予定表の名前 → 仕入先 (どちらかが含む。1 社に決まるときだけ)
  const planOf = new Map<string, { group: PayPlanSection; order: number }>();
  for (const p of file.plan) {
    const k = supplierKey(p.name);
    if (!k) continue;
    const exact = file.suppliers.filter((s) => supplierKey(s.name) === k);
    const loose = exact.length ? exact : file.suppliers.filter((s) => supplierKey(s.name).length >= 2 && (supplierKey(s.name).includes(k) || k.includes(supplierKey(s.name))));
    if (loose.length === 1 && !planOf.has(loose[0].code)) planOf.set(loose[0].code, { group: p.group, order: p.order });
    else if (!loose.length) problems.push(`支払予定表の「${p.name}」は、取引先マスターのどの仕入先か分かりません (欄と並びは入れません)`);
  }

  const suppliers: TkSupplierPlan[] = file.suppliers.map((s) => {
    const lines = linesOf.get(s.code) ?? [];
    const total = new Map<string, number>();
    for (const l of lines) total.set(l.account, (total.get(l.account) ?? 0) + Object.values(l.months).reduce((a, x) => a + Math.abs(x.bill), 0));
    const ranked = [...total].sort((a, b) => b[1] - a[1]);
    const used = ranked.filter(([, v]) => v > 0);
    const main = (used[0] ?? ranked[0])?.[0] ?? "";
    const plan = planOf.get(s.code);
    const profile: SupplierPayProfile = JSON.parse(
      JSON.stringify({ code: s.code, feeBearer: s.feeBearer, fee: s.fee, nonInvoice: s.nonInvoice || undefined, bookAs: used.length && used.every(([k]) => k === ACCRUED) ? "accrued" : undefined, planGroup: plan?.group, planOrder: plan?.order }),
    ) as SupplierPayProfile;
    const values: TkSupplierPlan["values"] = { name: s.name, kind: /外注/.test(main) ? "partner" : "supplier", category: main && main !== ACCRUED ? main : "未分類", paymentTerms: termsText(s.site), closingDay: 31, ...(s.site === undefined ? {} : { payMonthOffset: s.site, payDay: 31 }), payMethod: "bulk_transfer", payProfile: profile };
    const key = supplierKey(s.name);
    const coded = db.suppliers.filter((x) => x.payProfile?.code === s.code);
    const named = db.suppliers.filter((x) => supplierKey(x.name) === key && (!x.payProfile?.code || x.payProfile.code === s.code));
    const hit = coded[0] ?? (named.length === 1 ? named[0] : undefined);
    if (!coded.length && named.length > 1) problems.push(`「${s.name}」と同じ名前の仕入先が ${named.length} 件登録されています。仕入先の画面で取引先コード ${s.code} を入れてから取り込んでください`);
    if (!hit) return { code: s.code, name: s.name, action: named.length > 1 ? "same" : "create", fills: [], values };
    const fills: string[] = [];
    if (!hit.payMethod) fills.push("いつもの支払方法");
    if (hit.payMonthOffset == null && s.site !== undefined) fills.push("支払条件");
    if ((!hit.category || hit.category === "未分類") && values.category !== "未分類") fills.push("取扱品目");
    const label: Partial<Record<keyof SupplierPayProfile, string>> = { code: "取引先コード", feeBearer: "振込手数料の負担", fee: "振込手数料", nonInvoice: "非インボイス", bookAs: "計上の区分", planGroup: "支払予定表の欄", planOrder: "支払予定表の並び" };
    for (const k of Object.keys(profile) as (keyof SupplierPayProfile)[]) if (hit.payProfile?.[k] === undefined) fills.push(label[k] ?? k);
    return { code: s.code, name: s.name, action: fills.length ? "fill" : "same", supplierId: hit.id, registeredAs: hit.name !== s.name ? hit.name : undefined, fills, values };
  });

  // 以前の買掛残高
  const openings: TkOpening[] = [];
  const checks: TkCheck[] = [];
  const existing = new Set(db.purchases.map((p) => p.id));
  const anyBill = file.lines.some((l) => l.months[month]?.bill);
  for (const [code, lines] of linesOf) {
    const s = byCode.get(code);
    const name = s?.name ?? lines[0].name;
    const site = s?.site ?? 1;
    if (s && s.site === undefined && lines.some((l) => l.months[month]?.balance)) problems.push(`${name}: 支払サイトが空のため、1 か月として計算しています`);
    const workbook = lines.reduce((a, l) => a + (l.months[month]?.balance ?? 0), 0);
    let opening = 0;
    for (let back = Math.max(1, site) - 1; back >= 0; back--) {
      const m = prevMonthOf(month, back);
      const groups = new Map<BookAs, Map<string, PurchaseAccountSplit>>();
      for (const l of lines) {
        const bill = l.months[m]?.bill ?? 0;
        if (!bill) continue;
        let storeId = storeIdOf(db, l.storeRaw);
        if (!storeId) {
          storeId = db.stores.find((x) => x.kind === "hq")?.id ?? db.stores[0]?.id;
          problems.push(`月別買掛入力 ${l.row} 行目 (${name}): 店舗「${l.storeRaw || "空欄"}」が分からないため、本部にしています`);
        }
        const book: BookAs = l.account === ACCRUED ? "accrued" : "payable";
        const g = groups.get(book) ?? new Map<string, PurchaseAccountSplit>();
        const k = `${storeId}|${l.account}`;
        const x = g.get(k);
        if (x) x.amount += bill;
        else g.set(k, { storeId: storeId!, account: l.account || "仕入高", amount: bill });
        groups.set(book, g);
      }
      for (const [book, g] of groups) {
        const splits = [...g.values()].filter((x) => x.amount);
        const amount = splits.reduce((a, x) => a + x.amount, 0);
        if (!amount) continue;
        if (amount < 0) {
          problems.push(`${name} ${m} の仕入がマイナス (${amount.toLocaleString("ja-JP")} 円) のため、請求書にしていません。支払予定表の「相殺」で入れてください`);
          continue;
        }
        const invoiceDate = monthEnd(m);
        const id = `${OPENING_PURCHASE_PREFIX}${code}_${m.replace("-", "")}${book === "accrued" ? "a" : ""}`;
        openings.push({ id, code, name, billed: m, invoiceDate, dueDate: dueDateFor(invoiceDate, supplierTerms({ closingDay: 31, payMonthOffset: site, payDay: 31, paymentTerms: "" })), book, splits, amount, exists: existing.has(id) });
        opening += amount;
      }
    }
    if (workbook || opening) checks.push({ code, name, workbook, opening, diff: opening - workbook });
  }
  const sum = (k: "workbook" | "opening" | "diff") => checks.reduce((a, c) => a + c[k], 0);
  const supplierMissing = openings.some((o) => !byCode.has(o.code));
  let blocked: string | undefined;
  if (!anyBill) blocked = `${month} の仕入がまだ入っていません。仕入を入れたファイルを読み込むか、月を選び直してください`;
  else if (monthEnd(month) >= today) blocked = `${month} はまだ終わっていません。終わった月を選んでください`;
  else if (supplierMissing) blocked = "取引先マスターにないコードの残高があります";
  const overdue = openings.filter((o) => o.dueDate < today);
  if (!blocked && overdue.length) problems.push(`支払日を過ぎた請求 ${overdue.length} 件 (${overdue.reduce((a, o) => a + o.amount, 0).toLocaleString("ja-JP")} 円) も未払いとして入ります。すでに支払った分がないか確かめてください`);
  // 同じ仕入先・同じ月の請求書が、引き継ぎとは別に登録されている
  for (const o of openings) {
    const sid = suppliers.find((x) => x.code === o.code)?.supplierId;
    const dup = sid ? db.purchases.filter((p) => p.supplierId === sid && !isOpeningPurchase(p) && p.status !== "rejected" && p.invoiceDate.startsWith(o.billed)) : [];
    if (dup.length) problems.push(`${o.name} ${o.billed}: 同じ月の仕入請求書が ${dup.length} 件 (${dup.reduce((a, p) => a + p.amount, 0).toLocaleString("ja-JP")} 円) 登録されています。二重にならないか確かめてください`);
  }
  return { month, suppliers, openings, checks, totals: { workbook: sum("workbook"), opening: sum("opening"), diff: sum("diff") }, blocked, problems: [...new Set(problems)] };
}

/* ---------------- 書き込み (mutate の中で呼ぶ) ---------------- */

export interface TakeoverWrite {
  created: Supplier[];
  filled: { supplier: Supplier; fills: string[] }[];
}

/** 仕入先を登録し、登録済みの仕入先の空の項目を入れる */
export function applySuppliers(db: Pick<Database, "suppliers">, plan: TakeoverPlan, newId: () => string, now: string): TakeoverWrite {
  const out: TakeoverWrite = { created: [], filled: [] };
  for (const p of plan.suppliers) {
    if (p.action === "create") {
      const s: Supplier = { id: newId(), ...p.values, active: true, createdAt: now, updatedAt: now } as Supplier;
      db.suppliers.push(s);
      out.created.push(s);
    } else if (p.action === "fill" && p.supplierId) {
      const s = db.suppliers.find((x) => x.id === p.supplierId);
      if (!s) continue;
      if (!s.payMethod) s.payMethod = p.values.payMethod;
      if (s.payMonthOffset == null && p.values.payMonthOffset !== undefined) {
        s.payMonthOffset = p.values.payMonthOffset;
        s.payDay = p.values.payDay;
        s.closingDay = p.values.closingDay;
        if (!s.paymentTerms) s.paymentTerms = p.values.paymentTerms;
      }
      if ((!s.category || s.category === "未分類") && p.values.category !== "未分類") s.category = p.values.category;
      s.payProfile = { ...p.values.payProfile, ...JSON.parse(JSON.stringify(s.payProfile ?? {})) };
      s.updatedAt = now;
      out.filled.push({ supplier: s, fills: p.fills });
    }
  }
  return out;
}

/** 以前の買掛残高を仕入請求書にする (登録済みの分は作らない)。仕入先が先に登録されていること */
export function applyOpenings(db: Pick<Database, "suppliers" | "purchases">, plan: TakeoverPlan, userId: string, now: string, numberOf: (invoiceDate: string) => string): PurchaseInvoice[] {
  const out: PurchaseInvoice[] = [];
  if (plan.blocked) return out;
  for (const o of plan.openings) {
    if (db.purchases.some((p) => p.id === o.id)) continue;
    const s = db.suppliers.find((x) => x.payProfile?.code === o.code) ?? db.suppliers.find((x) => x.id === plan.suppliers.find((y) => y.code === o.code)?.supplierId);
    if (!s) continue;
    const main = [...o.splits].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    const p: PurchaseInvoice = {
      id: o.id,
      number: numberOf(o.invoiceDate),
      supplierId: s.id,
      storeId: main.storeId,
      invoiceDate: o.invoiceDate,
      dueDate: o.dueDate,
      scheduledPayDate: o.dueDate,
      amount: o.amount,
      taxAmount: 0,
      account: main.account,
      description: `以前の買掛残高の引き継ぎ (${Number(o.billed.slice(5))}月分・買掛支払管理の表から)`,
      bookAs: o.book,
      splits: o.splits,
      status: "received",
      source: "manual",
      registeredBy: userId,
      createdAt: now,
      updatedAt: now,
    };
    db.purchases.push(p);
    out.push(p);
  }
  return out;
}
