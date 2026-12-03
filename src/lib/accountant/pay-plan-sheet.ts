import type { Database, PayPlanSection, PurchaseInvoice, PurchasePayMethod, Supplier } from "@/lib/db/types";
import type { XBorders, XCell, XLine, XSheet, XStyle } from "@/lib/xlsx-write";
import type { SheetCtx } from "@/lib/accountant/sheets";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { PAY_PLAN_SECTION_LABEL } from "@/lib/constants";
import { colName } from "@/lib/xlsx-write";
import { payPlan, type PayPlanRow } from "@/lib/payables/schedule";

/**
 * 支払予定表 (お客様の「支払予定表」の様式: A3 横・4 つの欄。総合振込・都度振込と現金払、団地の当月払)
 * ------------------------------------------------------------
 * - 仕入先ごとに 2 行: 前月残 | N月仕入 | 今月支払 (上 = 振込手数料・下 = 振込額)。手数料が弊社負担なら欄を薄く塗り、右に ☆。非インボイスは名前を黄色に
 * - 前月残 = 前々月までの請求の未払い / N月仕入 = 前月の請求 (当月に請求され当月に払う分も)。2 つの合計 = 前月末の買掛残 (買掛一覧と同じ数え方)
 * - 欄 = 仕入先の「支払予定表の欄」(なければ取扱品目・科目・支払方法から)。並びは「欄の中の並び」→ 名前
 * - 合計の行・下の合計は数式 (行を直しても合う)。相殺・調整のある行の振込額は数式にしない
 * 金額は payPlan (src/lib/payables/schedule.ts) と同じ。口座振替・カード・定期の支払は 2 枚目の支払方法別の一覧
 */

/** この様式に出す支払方法 (口座振替・カードなどは 2 枚目) */
const FORM_METHODS: (PurchasePayMethod | undefined)[] = ["bulk_transfer", "transfer", "cash", undefined];

const WORDS: [PayPlanSection, RegExp][] = [
  ["ad", /広告|宣伝|印刷|チラシ|ポスティング|新聞/],
  ["reform", /リフォーム|内装|クロス|建築|大工|工務/],
  ["fusuma", /襖|障子|網戸|表具/],
  ["tatami", /畳|い草|イ草|い製品|縁/],
];

/** 仕入先の支払予定表の欄 (現金で払う分は いつも現金払の欄。振り込む分は現金払の欄に入れない) */
export function planSectionOf(s: Supplier | undefined, row?: Pick<PayPlanRow, "method" | "books" | "purchases">): PayPlanSection {
  const method = row ? row.method : s?.payMethod;
  const set = s?.payProfile?.planGroup;
  if (method === "cash") return "cash";
  if (set && !(set === "cash" && method)) return set;
  const accounts = (row?.purchases ?? []).flatMap((p) => [p.account ?? "", ...(p.splits ?? []).map((x) => x.account)]).join(" ");
  for (const text of [s?.category ?? "", accounts]) for (const [k, re] of WORDS) if (re.test(text)) return k;
  if (s?.payProfile?.bookAs === "accrued" || row?.books.includes("accrued")) return "accrued";
  return "other";
}

/** 1 つの仕入先の 2 行 */
export interface PlanSlot {
  supplierId?: string;
  name: string;
  nonInvoice: boolean;
  ours: boolean;
  /** 支払サイト (月) が 2 以上 = 前月残のある仕入先 */
  carries: boolean;
  prev: number;
  billed: number;
  fee: number;
  transfer: number;
  /** 当月に払う請求のうち、前月残・今回の仕入の分 (数式を決めるため) */
  payPrev: number;
  payBilled: number;
  order: number;
  adjusted: boolean;
}

export interface PlanForm {
  sections: Record<Exclude<PayPlanSection, "danchi">, PlanSlot[]>;
  danchi: { label: string; items: { name: string; amount: number }[]; fee: number; transfer: number; ours: boolean };
  adjusts: { name: string; kind: "offset" | "add"; amount: number; memo: string }[];
}

const addMonth = (m: string, n: number): string => {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

export function payPlanForm(db: Database, c: SheetCtx): PlanForm {
  const plan = payPlan(db, c.month, { storeId: c.storeId, canView: c.canViewPurchase, inScope: c.inScope });
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const start = `${c.month}-01`;
  const prevStart = `${addMonth(c.month, -1)}-01`;
  // 前月残・N月仕入 (仕入先 × 支払方法)
  const sums = new Map<string, { prev: number; billed: number }>();
  for (const p of db.purchases) {
    if (p.status === "rejected" || !c.canViewPurchase(p) || (c.storeId && p.storeId !== c.storeId)) continue;
    const before = p.status === "paid" && p.paidAt && p.paidAt < start;
    if (before || p.invoiceDate >= start) continue;
    const key = `${purchaseMethodOf(p, suppliers.get(p.supplierId)) ?? "unset"}|${p.supplierId}`;
    const x = sums.get(key) ?? { prev: 0, billed: 0 };
    if (p.invoiceDate < prevStart) x.prev += p.amount;
    else x.billed += p.amount;
    sums.set(key, x);
  }
  const sections: PlanForm["sections"] = { tatami: [], reform: [], fusuma: [], ad: [], accrued: [], other: [], cash: [] };
  const danchi: PlanForm["danchi"] = { label: "", items: [], fee: 0, transfer: 0, ours: false };
  const adjusts: PlanForm["adjusts"] = [];
  const danchiNames: string[] = [];
  const seen = new Set<string>();
  const used = new Set<string>();
  const ofMonth = (l: PurchaseInvoice[], test: (p: PurchaseInvoice) => boolean) => l.filter(test).reduce((a, p) => a + p.amount, 0);
  for (const g of plan.groups) {
    const method = g.method === "unset" ? undefined : g.method;
    if (!FORM_METHODS.includes(method)) continue;
    for (const r of g.rows) {
      const s = suppliers.get(r.supplierId);
      const section = planSectionOf(s, r);
      seen.add(r.supplierId);
      used.add(`${method ?? "unset"}|${r.supplierId}`);
      for (const a of r.adjusts) adjusts.push({ name: r.name, kind: a.kind, amount: a.amount, memo: a.memo });
      if (section === "danchi") {
        if (!danchiNames.includes(r.name)) danchiNames.push(r.name);
        for (const p of r.purchases) {
          const items = (p.items ?? []).filter((x) => x.amount);
          if (items.length && items.reduce((a, x) => a + x.amount, 0) === p.amount) danchi.items.push(...items.map((x) => ({ name: x.name, amount: x.amount })));
          else danchi.items.push({ name: p.description || r.name, amount: p.amount });
        }
        danchi.fee += r.fee;
        danchi.transfer += r.transfer;
        danchi.ours ||= r.feeBearer !== "theirs" && r.fee > 0;
        continue;
      }
      const sum = sums.get(`${method ?? "unset"}|${r.supplierId}`) ?? { prev: 0, billed: 0 };
      const now = ofMonth(r.purchases, (p) => p.invoiceDate >= start);
      sections[section].push({
        supplierId: r.supplierId,
        name: r.name,
        nonInvoice: r.nonInvoice,
        ours: r.feeBearer !== "theirs" && (r.fee > 0 || Boolean(s?.payProfile?.fee)) && section !== "cash",
        carries: (s?.payMonthOffset ?? 1) >= 2,
        prev: sum.prev,
        billed: sum.billed + now,
        fee: r.fee,
        transfer: r.transfer,
        payPrev: ofMonth(r.purchases, (p) => p.invoiceDate < prevStart),
        payBilled: ofMonth(r.purchases, (p) => p.invoiceDate >= prevStart),
        order: s?.payProfile?.planOrder ?? 9999,
        adjusted: r.adjusts.length > 0,
      });
    }
  }
  // 今月は払わないが残のある仕入先 (支払サイトが 2 か月など) と、取引のない月のいつもの仕入先 (総合振込・支払予定表の欄を決めた仕入先) も名前を出す
  const idle = (s: Supplier, method: PurchasePayMethod | undefined, sum: { prev: number; billed: number }) => {
    if (!FORM_METHODS.includes(method)) return;
    const section = planSectionOf(s, { method, books: [], purchases: [] });
    seen.add(s.id);
    if (section === "danchi") {
      if (!danchiNames.includes(s.name)) danchiNames.push(s.name);
      return;
    }
    sections[section].push({ supplierId: s.id, name: s.name, nonInvoice: Boolean(s.payProfile?.nonInvoice), ours: s.payProfile?.feeBearer !== "theirs" && Boolean(s.payProfile?.fee) && section !== "cash", carries: (s.payMonthOffset ?? 1) >= 2, ...sum, fee: 0, transfer: 0, payPrev: 0, payBilled: 0, order: s.payProfile?.planOrder ?? 9999, adjusted: false });
  };
  for (const [key, sum] of sums) {
    const [method, id] = key.split("|");
    const s = suppliers.get(id);
    if (s && !used.has(key)) idle(s, method === "unset" ? undefined : (method as PurchasePayMethod), sum);
  }
  for (const s of db.suppliers) {
    if (seen.has(s.id) || s.active === false || (!s.payProfile?.planGroup && s.payMethod !== "bulk_transfer")) continue;
    idle(s, s.payMethod, { prev: 0, billed: 0 });
  }
  for (const l of Object.values(sections)) l.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, "ja"));
  danchi.label = danchiNames.length === 1 ? `${danchiNames[0]}(当月払)` : danchiNames.length ? PAY_PLAN_SECTION_LABEL.danchi.replace(" ", "") : "当月払";
  return { sections, danchi, adjusts };
}

const thin: XLine = { style: "thin" };
const med: XLine = { style: "medium" };
const dash: XLine = { style: "dashed" };
const YELLOW = "FFFF00";
const FEE_FILL = "FFF2CC";
const GREEN = "70AD47";

/** 様式の欄の数 (多いときは増やす) */
const MIN = { tatami: 13, reform: 9, fusuma: 12, ad: 10, accrued: 8, other: 14, cash: 8, danchi: 7 };
const SLOTS = 24;

export function payPlanSheet(db: Database, c: SheetCtx): XSheet {
  const form = payPlanForm(db, c);
  const [y, m] = c.month.split("-").map(Number);
  const prevM = m === 1 ? 12 : m - 1;
  const rows: XCell[][] = [];
  const merges: string[] = [];
  const put = (r: number, col: number, cell: XCell) => {
    while (rows.length < r) rows.push([]);
    const row = rows[r - 1];
    while (row.length < col) row.push("");
    row[col] = cell;
  };
  const ref = (col: number, r: number) => `${colName(col)}${r}`;
  const merge = (c1: number, r1: number, c2: number, r2: number) => merges.push(`${ref(c1, r1)}:${ref(c2, r2)}`);

  // 1 行目: 題名・凡例
  put(1, 2, { v: `${y >= 2019 ? `令和 ${y - 2018}年` : `${y}年`}${m}月　　支払予定表`, size: 14 });
  put(1, 6, { v: "非インボイス", size: 12, fill: YELLOW });
  put(1, 8, { v: "☆振込手数料　弊社負担", size: 11 });
  for (let i = 12; i <= 14; i++) for (const r of [1, 2]) put(r, i, { v: i === 12 && r === 1 ? "団地の仕入れは入金があるまで払わない" : "", size: 11, fill: GREEN, color: "FFFFFF", align: "center", wrap: true });
  merge(12, 1, 14, 2);
  put(1, 16, { v: "※", size: 11 });
  put(1, 17, { v: "前月残と今月請求の合計が　今回請求と同じか確認", size: 11 });

  /** 欄: name..(nameTo) | prev | billed | pay | star の列 */
  interface Cols {
    name: number;
    nameTo: number;
    prev: number;
    billed: number;
    pay: number;
    star: number;
  }
  const B1: Cols = { name: 0, nameTo: 0, prev: 1, billed: 2, pay: 3, star: 4 };
  const B2: Cols = { name: 5, nameTo: 5, prev: 6, billed: 7, pay: 8, star: 10 };
  const B3: Cols = { name: 11, nameTo: 11, prev: 12, billed: 13, pay: 14, star: 15 };
  const B4: Cols = { name: 16, nameTo: 17, prev: 18, billed: 19, pay: 20, star: 21 };
  const box = (top: XLine | undefined, bottom: XLine | undefined, side: XLine = thin): XBorders => ({ left: side, right: side, ...(top ? { top } : {}), ...(bottom ? { bottom } : {}) });

  for (const b of [B1, B2, B3, B4]) {
    for (let i = b.name; i <= b.nameTo; i++) put(3, i, { v: "", borders: box(thin, thin) });
    if (b.nameTo > b.name) merge(b.name, 3, b.nameTo, 3);
    put(3, b.prev, { v: "前月残", size: 11, align: "center", borders: box(thin, thin) });
    put(3, b.billed, { v: `${prevM}月仕入`, size: 11, align: "center", borders: box(thin, thin) });
    put(3, b.pay, { v: "今月支払", size: 11, align: "center", borders: box(thin, thin) });
  }

  /** 2 行を結合したセル */
  const pair = (col: number, colTo: number, r: number, cell: { v: string | number; f?: string } & XStyle, top: XLine, bottom: XLine, side: XLine = thin, diagonal?: XLine) => {
    for (let i = col; i <= colTo; i++) {
      const first = i === col;
      const { v, f, ...st } = cell;
      const d = diagonal ? { diagonalUp: diagonal } : {};
      put(r, i, first ? { v, ...(f ? { f } : {}), ...st, borders: { ...box(top, undefined, side), ...d } } : { v: "", ...st, borders: { ...box(top, undefined, side), ...d } });
      put(r + 1, i, { v: "", ...st, borders: { ...box(undefined, bottom, side), ...d } });
    }
    merge(col, r, colTo, r + 1);
  };
  const sum = (col: number, list: number[]) => list.map((r) => ref(col, r)).join("+");

  /** 仕入先 1 つ (空の欄は名前なし) */
  const slot = (b: Cols, r: number, x: PlanSlot | undefined, cash: boolean) => {
    const edge = x ? thin : dash;
    pair(b.name, b.nameTo, r, { v: x?.name ?? "", size: 11, align: "center", shrink: true, ...(x?.nonInvoice ? { fill: YELLOW } : {}) }, edge, edge);
    const noPrev = !x || (!x.carries && !x.prev);
    pair(b.prev, b.prev, r, { v: x?.prev || "", size: 11, num: true, align: "right" }, edge, edge, thin, noPrev ? thin : undefined);
    pair(b.billed, b.billed, r, { v: x?.billed || "", size: 11, num: true, align: "right" }, edge, edge);
    if (cash) {
      pair(b.pay, b.pay, r, { v: x ? x.transfer : 0, size: 11, num: true, align: "right", ...(!x || (!x.adjusted && x.transfer === x.billed && !x.prev) ? { f: ref(b.billed, r) } : {}) }, edge, edge);
      return;
    }
    const used = x && (x.fee || x.transfer);
    put(r, b.pay, { v: used ? x.fee : "", size: 11, num: true, align: "right", borders: box(edge, undefined), ...(x?.ours ? { fill: FEE_FILL } : {}) });
    // 振込額: 当月に払う請求が 前月残の全部・仕入の全部 なら数式 (先方負担は手数料を引く)
    let f: string | undefined;
    if (x && !x.adjusted) {
      const p = ref(b.prev, r);
      const n = ref(b.billed, r);
      const fee = x.ours || x.fee === 0 ? "" : `-${ref(b.pay, r)}`;
      const whole = (pay: number, col: number) => pay === 0 || pay === col;
      const calc = x.payPrev + x.payBilled - (fee ? x.fee : 0);
      if (whole(x.payPrev, x.prev) && whole(x.payBilled, x.billed) && calc === x.transfer) {
        if (x.payPrev && x.payBilled) f = `${p}+${n}${fee}`;
        else if (x.payPrev) f = `${p}${fee}`;
        else if (x.payBilled) f = `${n}${fee}`;
      }
    }
    put(r + 1, b.pay, { v: x ? x.transfer : "", size: 11, num: true, align: "right", borders: box(undefined, edge), ...(f ? { f } : {}) });
    if (x?.ours) put(r, b.star, { v: "☆", size: 11, align: "left" });
  };
  const total = (b: Cols, r: number, label: string, list: number[], slots: PlanSlot[], cash = false) => {
    const n = slots.reduce((a, x) => a + x.billed, 0);
    pair(b.name, b.nameTo, r, { v: label, size: 11, bold: true, align: "center" }, med, med, med);
    pair(b.prev, b.prev, r, { v: "", size: 11 }, med, med, med, med);
    pair(b.billed, b.billed, r, { v: n, f: sum(b.billed, list), size: 11, num: true, align: "right" }, med, med, med);
    const transfer = slots.reduce((a, x) => a + x.transfer, 0);
    if (cash) {
      pair(b.pay, b.pay, r, { v: transfer, f: sum(b.pay, list), size: 11, num: true, align: "right" }, med, med, med);
      return;
    }
    put(r, b.pay, { v: slots.reduce((a, x) => a + x.fee, 0), f: sum(b.pay, list), size: 11, num: true, align: "right", borders: box(med, undefined, med) });
    put(r + 1, b.pay, { v: transfer, f: sum(b.pay, list.map((x) => x + 1)), size: 11, num: true, align: "right", borders: box(undefined, med, med) });
  };

  const S = form.sections;
  const len = (k: keyof typeof S) => Math.max(MIN[k], S[k].length);
  const danchiLen = Math.max(MIN.danchi, form.danchi.items.length);
  const cashEnd = len("cash") + 1;
  // 団地の欄は、現金払の計の下 (様式では 14 番目の欄から)
  const danchiAt = Math.max(13, cashEnd + 1);
  const height = Math.max(SLOTS, len("tatami") + len("reform") + 2, len("fusuma") + len("ad") + 2, len("accrued") + len("other") + 2, danchiAt + danchiLen + 1);
  const rowAt = (i: number) => 4 + i * 2;
  const totals: Record<string, number> = {};
  /** 1 つの列: 上の欄 + 計 + 下の欄 + 計 (下の欄は、計がほかの列とそろうように増やす) */
  const column = (b: Cols, a: keyof typeof S, aLabel: string, z: keyof typeof S, zLabel: string) => {
    const part = (k: keyof typeof S, label: string, from: number, n: number) => {
      const list = Array.from({ length: n }, (_, i) => rowAt(from + i));
      list.forEach((r, i) => slot(b, r, S[k][i], false));
      totals[k] = rowAt(from + n);
      total(b, totals[k], label, list, S[k]);
    };
    const n = len(a);
    part(a, aLabel, 0, n);
    part(z, zLabel, n + 1, height - n - 2);
  };
  column(B1, "tatami", "畳　計", "reform", "リフォーム計");
  column(B2, "fusuma", "襖　計", "ad", "広告宣伝　計");
  column(B3, "accrued", "未払計", "other", "その他　計");
  {
    const list = Array.from({ length: len("cash") }, (_, i) => rowAt(i));
    list.forEach((r, i) => slot(B4, r, S.cash[i], true));
    totals.cash = rowAt(list.length);
    total(B4, totals.cash, "現金払　計", list, S.cash, true);
  }
  // 団地 (当月払): 品目ごとに 1 行、計の右に手数料と振込額
  const D = form.danchi;
  const danchiSum = D.items.reduce((a, x) => a + x.amount, 0);
  {
    const top = rowAt(danchiAt);
    const list = Array.from({ length: danchiLen }, (_, i) => rowAt(danchiAt + i));
    const end = rowAt(danchiAt + danchiLen);
    for (let r = top; r <= end + 1; r++) put(r, 16, { v: r === top ? D.label : "", size: 11, align: "center", vertical: true, borders: box(r === top ? med : undefined, r === end + 1 ? thin : undefined) });
    merge(16, top, 16, end + 1);
    list.forEach((r, i) => {
      const x = D.items[i];
      pair(17, 17, r, { v: x?.name ?? "", size: 11, align: "center", shrink: true }, i ? thin : med, thin);
      pair(18, 18, r, { v: "", size: 11 }, i ? thin : med, thin, thin, thin);
      pair(19, 19, r, { v: x?.amount ?? "", size: 11, num: true, align: "right" }, i ? thin : med, thin);
      pair(20, 20, r, { v: x?.amount ?? 0, f: ref(19, r), size: 11, num: true, align: "right" }, i ? thin : med, thin);
    });
    pair(17, 17, end, { v: "計", size: 11, align: "center" }, thin, thin);
    pair(18, 18, end, { v: "", size: 11 }, thin, thin, thin, thin);
    pair(19, 19, end, { v: danchiSum, f: sum(19, list), size: 11, num: true, align: "right" }, thin, thin);
    put(end, 20, { v: D.fee || "", size: 11, num: true, align: "right", borders: box(thin, undefined), ...(D.ours ? { fill: FEE_FILL } : {}) });
    const f = D.transfer === danchiSum ? ref(19, end) : D.transfer === danchiSum - D.fee ? `${ref(19, end)}-${ref(20, end)}` : undefined;
    put(end + 1, 20, { v: D.transfer, ...(f ? { f } : {}), size: 11, num: true, align: "right", borders: box(undefined, thin) });
    if (D.ours) put(end, 21, { v: "☆", size: 11 });
    totals.danchi = end;
  }
  const lastRow = rowAt(height) - 1;

  // 下の合計
  const keys = ["tatami", "reform", "fusuma", "ad", "accrued", "other"] as const;
  const COLS: Record<string, Cols> = { tatami: B1, reform: B1, fusuma: B2, ad: B2, accrued: B3, other: B3, cash: B4, danchi: B4 };
  const addUp = (pick: (x: PlanSlot) => number, list: readonly (keyof typeof S)[] = keys) => list.reduce((a, k) => a + S[k].reduce((t, x) => t + pick(x), 0), 0);
  const T: XStyle = { size: 12, num: true, align: "right" };
  const L: XStyle = { size: 12 };
  const base = lastRow + 2;
  const cell = (k: string, what: "fee" | "transfer" | "billed") => ref(what === "billed" ? COLS[k].billed : COLS[k].pay, totals[k] + (what === "transfer" ? 1 : 0));
  const transfer = addUp((x) => x.transfer) + D.transfer;
  const fee = addUp((x) => x.fee) + D.fee;
  const cash = addUp((x) => x.transfer, ["cash"]);
  const oursList = keys.flatMap((k) => S[k].map((x, i) => ({ x, at: ref(COLS[k].pay, rowAt((k === "reform" || k === "ad" || k === "other" ? len(k === "reform" ? "tatami" : k === "ad" ? "fusuma" : "accrued") + 1 : 0) + i)) })).filter(({ x }) => x.ours && x.fee > 0));
  const ours = oursList.reduce((a, { x }) => a + x.fee, 0) + (D.ours ? D.fee : 0);
  const offset = form.adjusts.reduce((a, x) => a + (x.kind === "offset" ? x.amount : -x.amount), 0);
  const billed = addUp((x) => x.billed, [...keys, "cash"]) + danchiSum;
  const line = (r: number, label: string, v: number | "", f?: string) => {
    put(r, 0, { v: label, ...L });
    put(r, 1, { v, ...T, ...(f ? { f } : {}) });
  };
  line(base, "振込額", transfer, [...keys, "danchi"].map((k) => cell(k, "transfer")).join("+"));
  line(base + 1, "手数料", fee, [...keys, "danchi"].map((k) => cell(k, "fee")).join("+"));
  line(base + 2, `${prevM}月支払合計`, transfer + fee, `${ref(1, base)}+${ref(1, base + 1)}`);
  line(base + 3, "現金払い", cash, ref(COLS.cash.pay, totals.cash));
  line(base + 4, "振込済", "");
  line(base + 5, `${m}月振込合計`, transfer + fee + cash, `SUM(${ref(1, base + 2)}:${ref(1, base + 4)})`);
  const oursCells = [...oursList.map(({ at }) => at), ...(D.ours ? [cell("danchi", "fee")] : [])];
  put(base + 4, 2, { v: ours, ...T, ...(oursCells.length ? { f: oursCells.join("+") } : {}) });
  put(base + 4, 3, { v: "弊社払振手△", ...L });
  put(base + 5, 2, { v: danchiSum, ...T, f: cell("danchi", "billed") });
  put(base + 5, 3, { v: "団地組合△", ...L });
  if (offset) {
    put(base + 6, 2, { v: offset, ...T });
    put(base + 6, 3, { v: "相殺・調整", ...L });
  }
  line(base + 7, "買掛一覧支払合計", transfer + fee + cash - ours + offset, `${ref(1, base + 5)}-${ref(2, base + 4)}${offset ? `+${ref(2, base + 6)}` : ""}`);
  line(base + 9, `${prevM}月買掛合計`, billed, [...keys, "cash", "danchi"].map((k) => cell(k, "billed")).join("+"));
  form.adjusts.forEach((x, i) => {
    put(base + i, 5, { v: x.kind === "offset" ? "相殺" : "調整 (加算)", size: 11 });
    put(base + i, 6, { v: x.name, size: 11 });
    put(base + i, 8, { v: x.amount, size: 11, num: true, align: "right" });
    put(base + i, 11, { v: x.memo, size: 11 });
  });

  // 右: 振込手数料一覧
  put(4, 23, { v: "振込手数料一覧", size: 11 });
  put(4, 25, { v: "負担", size: 11 });
  put(4, 26, { v: "支払サイト（月）", size: 11 });
  let at = 5;
  for (const k of keys) {
    const list = S[k].map((x) => db.suppliers.find((s) => s.id === x.supplierId)).filter((s): s is Supplier => Boolean(s && (s.payProfile?.fee || s.payProfile?.feeBearer)));
    [...new Set(list)].forEach((s, i) => {
      if (i === 0) put(at, 22, { v: PAY_PLAN_SECTION_LABEL[k], size: 11 });
      put(at, 23, { v: s.name, size: 11, shrink: true });
      put(at, 24, { v: s.payProfile?.fee ?? "", size: 11, num: true });
      put(at, 25, { v: s.payProfile?.feeBearer === "theirs" ? "先方" : "当方", size: 11, align: "center" });
      put(at, 26, { v: s.payMonthOffset ?? "", size: 11 });
      at += 1;
    });
    if (list.length) at += 1;
  }

  return {
    name: `${y}.${m}`,
    rows,
    widths: [14.4, 12.5, 12, 11.3, 2.4, 14.4, 11.3, 11.3, 11.3, 0.5, 2.3, 14.3, 13.4, 11.3, 11.3, 2.3, 3.1, 13.5, 11.3, 11.3, 11.3, 2.5, 8, 17.9, 9, 9, 14],
    heights: rows.map((_, i) => (i === 0 ? 20.25 : i === 1 ? 6.75 : 14.1)),
    merges,
    page: { paper: 8, orientation: "landscape", fitToPage: true, area: `A1:V${lastRow}`, margins: { left: 0.236, right: 0.236, top: 0.197, bottom: 0, header: 0, footer: 0 } },
  };
}
