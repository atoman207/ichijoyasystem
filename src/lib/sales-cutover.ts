import type { AuditChange, Customer, Database, Order, StoreId } from "@/lib/db/types";
import { addressForSave } from "@/lib/address-save";
import { addressMatch, addressParts } from "@/lib/customer-match";
import { customerHasPhone, phoneDigits } from "@/lib/customer-contacts";
import { cleanFaxNote } from "@/lib/fax-mobile";
import { nameKey } from "@/lib/name-key";
import { PLACEHOLDER_TAG, isPlaceholderCustomer } from "@/lib/placeholder-match";
import { postalForSave } from "@/lib/postal/lookup";
import { SLIP_START, applySalesSlips, isMobileNumber, matchSlipStaff, slipAmounts, slipGross, slipNoteBody, slipPhone, slipTaxIncluded, slipTitle, taxRate, type SalesImportReport, type SalesSlip } from "@/lib/sales-ledger";
import { areaStoreOf } from "@/lib/store-area";

/**
 * 販売管理ソフト (コンパス) の最終の売上明細 (2026-11-30 まで) の取込 (お客様のご連絡 2026-12-03)
 * ------------------------------------------------------------
 * 2026-11-23 から新システムでも登録しているため、最終のデータには「新システムで登録済みの売上」と「コンパスだけの売上」が混ざる。
 * 伝票ごとに (書くのは applyCutover。計画は planCutover):
 * - same  : 取込済みで内容も同じ → 何もしない
 * - link  : 新システムの受注と同じ売上 (同じお客様・同じ金額) → 受注は作らず、伝票の番号を受注の経過メモに残す (売上・金額・お客様は変えない)
 * - create: コンパスだけの売上 → 移行した受注 (o_s<伝票№>) として登録する (登録済みのお客様の項目は空のところだけ入れる)
 * - before: コンパスの使い始め (SLIP_START = 2006-04-01) より前 → 取り込まない (お客様のご連絡「■2」)
 * - 取込済みで内容が違う伝票 (以前の CSV は引用符がなく、カンマ・改行のところで列がずれていた): 金額・施工場所・建物名・携帯電話を直す。
 *   今の値が以前の取込のままのときだけ直し、人が直した値は変えない (previous = 以前の CSV の同じ伝票)
 * 同じ本文で何度実行しても同じ (2 回目は何も書かない)
 */

export interface CutoverInput {
  /** 最終の CSV のうち、取り込んでいない伝票と内容の変わった伝票 */
  slips: SalesSlip[];
  /** 以前の CSV の、内容の変わった伝票 */
  previous: SalesSlip[];
  /** 人が確かめた店舗 (伝票№ → 店舗) */
  stores?: Record<string, StoreId>;
  /** 人が確かめたお客様 (得意先コード → お客様の ID) */
  customers?: Record<string, string>;
}

export interface CutoverLink {
  no: string;
  date: string;
  name: string;
  gross: number;
  orderId: string;
  orderNumber: string;
  orderStatus: Order["status"];
  salesDate?: string;
}

export interface CutoverCreate {
  no: string;
  date: string;
  code: string;
  name: string;
  gross: number;
  total: number;
  inclusive: boolean | undefined;
  /** 登録済みのお客様 (undefined = 新しく登録する) */
  customerId?: string;
  customerCode?: string;
  customerName?: string;
  customerHow: string;
  /** 仮のお客様 (予定表から登録) を、伝票のお名前・電話・住所で正式な登録にする */
  promote: boolean;
  storeId: StoreId;
  storeHow: string;
  /** 対応中のままの問い合わせ (同じお客様。伝票の売上の問い合わせかもしれない) */
  openInquiries: string[];
}

export interface CutoverOrderFix {
  no: string;
  orderId: string;
  orderNumber: string;
  changes: AuditChange[];
  /** 金額が変わる */
  amount: boolean;
}

export interface CutoverCustomerFix {
  customerId: string;
  code: string;
  name: string;
  changes: AuditChange[];
  addPhones: string[];
}

export interface CutoverPlan {
  same: number;
  before: { no: string; date: string; name: string; gross: number }[];
  links: CutoverLink[];
  creates: CutoverCreate[];
  orderFixes: CutoverOrderFix[];
  /** 経過メモの伝票の控えだけを新しくする (売上・お客様は変わらない) */
  notesOnly: number;
  customerFixes: CutoverCustomerFix[];
  /** 人が直した値など、そのままにしたもの */
  left: { no: string; reason: string }[];
}

const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86400000);
const squash = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(/[\s　]+/g, "");
const NOTE = /^pn_s(\d+)_(.*)$/;

/** 取り込んだ伝票: 伝票№ → 受注と経過メモ */
export function linkedSlips(db: Pick<Database, "orders">): Map<string, { order: Order; noteId: string; fingerprint: string; body: string }> {
  const out = new Map<string, { order: Order; noteId: string; fingerprint: string; body: string }>();
  for (const o of db.orders)
    for (const n of o.progressNotes ?? []) {
      const m = NOTE.exec(n.id);
      if (m) out.set(m[1], { order: o, noteId: n.id, fingerprint: m[2], body: n.body });
    }
  return out;
}

/**
 * 伝票の得意先コード → 今のお客様: 得意先のお客様 (c_s<コード>) → 統合先 (変更履歴の mergeInto をたどる) → 「旧コード:T-<コード>」のお客様 (1 人のとき)。
 * 統合で消したお客様をもう一度作らないため、画面の取込 (actions/sales-ledger.ts) でも使う
 */
export function slipCustomerResolver(db: Pick<Database, "customers" | "auditLogs">): (code: string) => string | undefined {
  const live = new Set(db.customers.map((c) => c.id));
  const merged = new Map<string, string>();
  for (const l of db.auditLogs) {
    if (l.entity !== "customer" || l.action !== "delete") continue;
    const to = l.changes?.find((c) => c.field === "mergeInto")?.after;
    if (typeof to === "string" && to) merged.set(l.entityId, to);
  }
  const byOld = new Map<string, string | null>();
  for (const c of db.customers)
    for (const t of c.tags ?? []) if (t.startsWith("旧コード:T-")) byOld.set(t.slice(7), byOld.has(t.slice(7)) && byOld.get(t.slice(7)) !== c.id ? null : c.id);
  return (code) => {
    let id = `c_s${code}`;
    if (live.has(id)) return id;
    for (let i = 0; i < 10 && merged.has(id); i++) {
      id = merged.get(id)!;
      if (live.has(id)) return id;
    }
    return byOld.get(code) ?? undefined;
  };
}

/** お名前が同じ人・会社か (字体・空白・法人格の違いを除く) */
const sameName = (a: string, b: string) => {
  const x = nameKey(a);
  const y = nameKey(b);
  return Boolean(x) && x === y;
};
/** 名字が同じ (仮のお客様・名字だけの登録) */
const surnameKey = (name: string) => nameKey(name.normalize("NFKC").trim().split(/[\s　]+/)[0] ?? "");

/** 地区の照合用 (「菊池隈府」と「菊池市隈府1066-9」、「龍田弓削」と「龍田町弓削」を同じとみる) */
const placeKey = (s: string) => nameKey(s).replace(/大字|[市区町村郡]/g, "");

/** 予定表から取り込んだ予定の件名「(地区) お名前 …」 */
function sheetEvents(db: Pick<Database, "schedule">): { storeId: StoreId; date: string; customerId?: string; area: string; name: string }[] {
  return db.schedule
    .filter((e) => e.storeId !== "hq" && (e.source === "import" || e.source === "order" || e.source === "manual"))
    .map((e) => {
      const m = e.title.normalize("NFKC").match(/^[(（]([^)）]+)[)）]\s*(.+)$/);
      return { storeId: e.storeId, date: e.date, customerId: e.customerId, area: placeKey(m?.[1] ?? ""), name: nameKey(m?.[2] ?? "") };
    });
}

export function planCutover(db: Database, input: CutoverInput): CutoverPlan {
  const plan: CutoverPlan = { same: 0, before: [], links: [], creates: [], orderFixes: [], notesOnly: 0, customerFixes: [], left: [] };
  const linked = linkedSlips(db);
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const resolve = slipCustomerResolver(db);
  const prev = new Map(input.previous.map((s) => [s.no, s]));
  const todo = [...input.slips].sort((a, b) => a.date.localeCompare(b.date) || Number(a.no) - Number(b.no));

  const fresh: SalesSlip[] = [];
  const changed: SalesSlip[] = [];
  for (const s of todo) {
    const l = linked.get(s.no);
    if (l && l.fingerprint === s.fingerprint) plan.same++;
    else if (l) changed.push(s);
    else if (s.date < SLIP_START) plan.before.push({ no: s.no, date: s.date, name: s.customerName, gross: slipGross(s) });
    else fresh.push(s);
  }

  /* ---------- 新システムの受注と同じ売上 ---------- */
  const taken = new Set([...linked.values()].map((x) => x.order.id));
  const system = db.orders.filter((o) => o.source !== "import" && o.status !== "cancelled" && !o.deleted && !taken.has(o.id));
  const phonesOf = (s: SalesSlip) => [s.tel, s.mobile, s.fax].map((x) => phoneDigits(slipPhone(x))).filter((d) => d.length >= 10);
  const isSamePerson = (s: SalesSlip, c: Customer, known: string | undefined) =>
    c.id === known || (phonesOf(s).some((d) => customerHasPhone(c, d)) && surnameKey(c.name) === surnameKey(s.customerName)) || sameName(c.name, s.customerName) || (nameKey(c.name).length >= 2 && nameKey(s.customerName).startsWith(nameKey(c.name)) && (addressMatch(c.address, s.address) ?? "town") !== "town");
  const customerOfCode = new Map<string, string>();
  const rest: SalesSlip[] = [];
  for (const s of fresh) {
    const known = input.customers?.[s.customerCode] ?? resolve(s.customerCode);
    const gross = slipGross(s);
    const amounts = new Set([gross, Math.round(gross * (1 + taxRate(s.date)))]);
    const hits = !gross
      ? []
      : system
          .filter((o) => !taken.has(o.id) && amounts.has(o.total))
          .filter((o) => {
            const c = customers.get(o.customerId);
            return Boolean(c && isSamePerson(s, c, known));
          })
          .map((o) => ({ o, days: Math.abs(dayNo(o.salesDate ?? o.scheduledEnd ?? o.contractDate) - dayNo(s.date)) }))
          .filter((x) => x.days <= 31)
          .sort((a, b) => a.days - b.days || a.o.id.localeCompare(b.o.id));
    if (!hits.length) {
      rest.push(s);
      continue;
    }
    const o = hits[0].o;
    taken.add(o.id);
    if (s.customerCode && !customerOfCode.has(s.customerCode)) customerOfCode.set(s.customerCode, o.customerId);
    plan.links.push({ no: s.no, date: s.date, name: s.customerName, gross, orderId: o.id, orderNumber: o.number, orderStatus: o.status, ...(o.salesDate ? { salesDate: o.salesDate } : {}) });
  }

  /* ---------- コンパスだけの売上 ---------- */
  const events = sheetEvents(db);
  const staff = matchSlipStaff(db.users, fresh);
  const staffStore = (st: SalesSlip["staff"][number] | undefined): StoreId | undefined => {
    const u = st ? staff.get(st.code) : undefined;
    return u && u.storeId !== "hq" && u.role !== "hq_staff" ? u.storeId : undefined;
  };
  const mediaStore = (m: string): StoreId | undefined => db.stores.find((x) => x.id !== "hq" && x.shortName && m.includes(x.shortName.replace(/店$/, "")))?.id;
  const salesStores = new Map<string, Map<StoreId, number>>();
  for (const o of db.orders) {
    if (o.storeId === "hq" || o.status === "cancelled" || (o.salesDate ?? "") < "2023-01-01") continue;
    const m = salesStores.get(o.customerId) ?? salesStores.set(o.customerId, new Map()).get(o.customerId)!;
    m.set(o.storeId, (m.get(o.storeId) ?? 0) + 1);
  }
  /** 予定表の予定 (同じお客様か、件名の地区とお名前が合う。売上日の 45 日前〜10 日後) */
  const eventsOf = (s: SalesSlip, customerId: string | undefined) => {
    const place = placeKey(`${s.address}${s.site}`);
    const sn = surnameKey(s.customerName);
    const full = nameKey(s.customerName);
    return events
      .filter((e) => dayNo(s.date) - dayNo(e.date) <= 45 && dayNo(e.date) - dayNo(s.date) <= 10)
      .filter((e) => (customerId && e.customerId === customerId) || (e.area.length >= 2 && place.includes(e.area) && e.name && sn && (e.name.startsWith(sn) || full.startsWith(e.name))))
      .sort((a, b) => Math.abs(dayNo(a.date) - dayNo(s.date)) - Math.abs(dayNo(b.date) - dayNo(s.date)));
  };
  const openOf = new Map<string, string[]>();
  const ordered = new Set(db.orders.map((o) => o.quoteId).filter(Boolean));
  const won = new Set(db.quotes.filter((q) => ordered.has(q.id)).map((q) => q.inquiryId).filter(Boolean));
  for (const i of db.inquiries) if (i.customerId && !i.deleted && !won.has(i.id) && (i.status === "new" || i.status === "in_progress")) openOf.set(i.customerId, [...(openOf.get(i.customerId) ?? []), i.number]);

  for (const s of rest) {
    const gross = slipGross(s);
    let customerId = input.customers?.[s.customerCode];
    let how = customerId ? "確認した登録" : "";
    if (!customerId && (customerId = resolve(s.customerCode))) how = customerId === `c_s${s.customerCode}` ? "得意先コード" : "得意先コード (統合先)";
    if (!customerId && (customerId = customerOfCode.get(s.customerCode))) how = "同じ得意先コードの新システムの受注のお客様";
    if (!customerId) {
      // 新システムで登録したお客様: 電話番号 + 名字、または 氏名 + 番地までの住所 が 1 人だけ当たるとき
      const digits = phonesOf(s);
      const hits = db.customers.filter((c) => (digits.some((d) => customerHasPhone(c, d)) && surnameKey(c.name).slice(0, 2) === surnameKey(s.customerName).slice(0, 2)) || (sameName(c.name, s.customerName) && ["exact", "partial", "building"].includes(addressMatch(c.address, s.address) ?? "")));
      if (hits.length === 1) {
        customerId = hits[0].id;
        how = digits.some((d) => customerHasPhone(hits[0], d)) ? "電話番号とお名前が同じ登録" : "お名前と住所が同じ登録";
      }
    }
    if (!customerId) {
      // 予定表から登録した仮のお客様 (名字 + 地区): 予定の日・地区・名字が合うお客様が 1 人だけのとき
      const ids = new Set(eventsOf(s, undefined).map((e) => e.customerId).filter((x): x is string => Boolean(x) && isPlaceholderCustomer(customers.get(x!))));
      if (ids.size === 1) {
        customerId = [...ids][0];
        how = "予定表から登録した仮のお客様 (地区・お名前・日付が一致)";
      }
    }
    const c = customerId ? customers.get(customerId) : undefined;
    if (customerId && !c) {
      plan.left.push({ no: s.no, reason: "指定したお客様が見つかりません" });
      continue;
    }
    const inclusive = slipTaxIncluded(s);
    const ev = eventsOf(s, customerId)[0];
    const sales = [...(salesStores.get(customerId ?? "") ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0];
    const area = areaStoreOf(db, s.site || s.address)?.storeId ?? areaStoreOf(db, s.address)?.storeId;
    const given = input.stores?.[s.no];
    // 予定表の予定がないとき: これまでの売上・担当者の所属・住所の担当エリア のうち 2 つ以上が同じ店舗ならその店舗、なければこの順
    const marks: [StoreId | undefined, string][] = [
      [sales ?? (c && c.storeId !== "hq" ? c.storeId : undefined), "これまでの売上・お客様の店舗"],
      [staffStore(s.staff[1]) ?? staffStore(s.staff[0]), "担当者の所属店舗"],
      [area, "住所の担当エリア"],
    ];
    const agreed = marks.find(([id], i) => id && marks.some(([x], j) => j > i && x === id));
    const first = agreed ?? marks.find(([id]) => id);
    const [storeId, storeHow]: [StoreId, string] = given
      ? [given, "確認した店舗"]
      : ev
        ? [ev.storeId, "予定表の予定の店舗"]
        : mediaStore(s.media)
          ? [mediaStore(s.media)!, "媒体の店舗"]
          : agreed
            ? [agreed[0]!, marks.filter(([id]) => id === agreed[0]).map(([, why]) => why).join("・")]
            : first
              ? [first[0]!, `${first[1]} (要確認)`]
              : ["hq", "決められない (要確認)"];
    plan.creates.push({
      no: s.no,
      date: s.date,
      code: s.customerCode,
      name: s.customerName,
      gross,
      total: Object.values(slipAmounts([s], inclusive === false ? 1 + taxRate(s.date) : 1)).reduce((a, v) => a + v, 0),
      inclusive,
      ...(c ? { customerId: c.id, customerCode: c.code, customerName: c.name } : {}),
      customerHow: how || "新しく登録",
      promote: Boolean(c && isPlaceholderCustomer(c)),
      storeId,
      storeHow,
      openInquiries: c ? (openOf.get(c.id) ?? []) : [],
    });
  }

  /* ---------- 内容の変わった取込済みの伝票 ---------- */
  const latestOf = new Map<string, { s: SalesSlip; p: SalesSlip; customerId: string }>();
  for (const s of changed) {
    const l = linked.get(s.no)!;
    const p = prev.get(s.no);
    if (!p || p.fingerprint !== l.fingerprint) {
      plan.left.push({ no: s.no, reason: "以前の取込の内容と合わないため、そのままにします" });
      continue;
    }
    const fix = orderFix(db, s, p, l.order, l.body);
    if (fix.left) plan.left.push({ no: s.no, reason: fix.left });
    if (fix.changes.length) plan.orderFixes.push({ no: s.no, orderId: l.order.id, orderNumber: l.order.number, changes: fix.changes, amount: fix.changes.some((c) => c.field === "total") });
    else plan.notesOnly++;
    const key = s.customerCode;
    const cur = latestOf.get(key);
    const customerId = resolve(key);
    if (customerId && (!cur || cur.s.date <= s.date)) latestOf.set(key, { s, p, customerId });
  }
  for (const { s, p, customerId } of latestOf.values()) {
    const c = customers.get(customerId)!;
    const fix = customerFix(db, s, p, c);
    if (s.customerName !== p.customerName && squash(c.name) !== squash(s.customerName) && !fix.changes.some((x) => x.field === "name")) plan.left.push({ no: s.no, reason: `お名前がコンパスで変わっています (${c.code} 新システム: ${c.name} / コンパス: ${s.customerName})。新システムの登録のままにします` });
    if (fix.changes.length) plan.customerFixes.push({ customerId: c.id, code: c.code, name: c.name, changes: fix.changes, addPhones: fix.addPhones });
  }
  return plan;
}

/** 受注の直すところ (今の値が以前の取込のままのときだけ) */
function orderFix(db: Database, s: SalesSlip, p: SalesSlip, o: Order, body: string): { changes: AuditChange[]; left?: string } {
  const changes: AuditChange[] = [];
  let left: string | undefined;
  const sameLines = JSON.stringify(s.lines) === JSON.stringify(p.lines);
  if (!sameLines && o.id === `o_s${s.no}`) {
    const was = body.includes("明細 (税込)");
    const before = total(p, was);
    const after = total(s, slipTaxIncluded(s) ?? was);
    if (o.total !== before) left = `金額が以前の取込 (${before}) と違うため、金額はそのままにします (今 ${o.total})`;
    else if (after !== before) changes.push({ field: "total", before, after });
  } else if (!sameLines) left = "売上台帳の受注のため、金額は台帳のままにします";
  const oldSite = p.site || p.address;
  const newSite = s.site || s.address;
  if (oldSite !== newSite && newSite) {
    const now = squash(o.siteAddress);
    if (now === squash(oldSite) || now === squash(addressForSave(db, oldSite, { storeId: o.storeId }))) {
      const after = addressForSave(db, newSite, { storeId: o.storeId });
      if (after !== o.siteAddress) changes.push({ field: "siteAddress", before: o.siteAddress ?? null, after });
    }
  }
  return { changes, left };
}

const total = (s: SalesSlip, inclusive: boolean) => Object.values(slipAmounts([s], inclusive ? 1 : 1 + taxRate(s.date))).reduce((a, v) => a + v, 0);

/** お客様の直すところ: 住所の建物名・抜けていた電話番号・お名前 (今の値が以前の取込のままのときだけ) */
function customerFix(db: Database, s: SalesSlip, p: SalesSlip, c: Customer): { changes: AuditChange[]; addPhones: string[] } {
  const changes: AuditChange[] = [];
  const formal = (a: string) => addressForSave(db, a, { storeId: c.storeId, postalCode: c.postalCode });
  if (s.address !== p.address && squash(s.address).startsWith(squash(p.address)) && p.address) {
    const now = squash(c.address);
    if (now === squash(p.address) || now === squash(formal(p.address))) changes.push({ field: "address", before: c.address, after: formal(s.address) });
  }
  // 以前の読み取りで残っていた引用符などだけを直す。お名前そのものが変わったお客様は、新システムの登録のままにして一覧に出す
  if (s.customerName !== p.customerName && s.customerName && squash(c.name) === squash(p.customerName) && squash(p.customerName).replace(/"/g, "") === squash(s.customerName)) changes.push({ field: "name", before: c.name, after: s.customerName });
  const addPhones = [s.tel !== p.tel ? s.tel : "", s.mobile !== p.mobile ? s.mobile : "", s.fax !== p.fax && isMobileNumber(s.fax) ? s.fax : ""].map(slipPhone).filter((x, i, a) => x && phoneDigits(x).length >= 10 && a.indexOf(x) === i && !customerHasPhone(c, phoneDigits(x)));
  if (addPhones.length) changes.push({ field: "contacts", before: null, after: addPhones.join("、") });
  if (s.fax !== p.fax && s.fax && !isMobileNumber(s.fax)) {
    const after = cleanFaxNote(c.notes, p.fax, s.fax);
    if (after !== c.notes) changes.push({ field: "notes", before: c.notes, after });
  }
  return { changes, addPhones };
}

export interface CutoverResult {
  linked: number;
  created: number;
  customersCreated: { id: string; code: string; name: string }[];
  promoted: number;
  orderFixes: number;
  notesOnly: number;
  customerFixes: number;
  report?: SalesImportReport;
}

type Audit = (e: { action: "create" | "update"; entity: string; entityId: string; entityLabel: string; summary: string; storeId?: StoreId; changes?: AuditChange[] }) => void;

/** 計画のとおりに書く (mutate の中で呼ぶ。計画は同じ db で作り直す) */
export function applyCutover(db: Database, input: CutoverInput, opts: { now: string; userId: string; newId: (prefix: string) => string; audit: Audit }): CutoverResult {
  const plan = planCutover(db, input);
  const slips = new Map(input.slips.map((s) => [s.no, s]));
  const prev = new Map(input.previous.map((s) => [s.no, s]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const linked = linkedSlips(db);
  const { now, userId } = opts;

  // 内容の変わった伝票 (金額・施工場所・経過メモの控え)
  const fixOf = new Map(plan.orderFixes.map((f) => [f.no, f]));
  const skip = new Set(plan.left.filter((l) => l.reason.startsWith("以前の取込の内容と合わない")).map((l) => l.no));
  for (const s of input.slips) {
    const l = linked.get(s.no);
    if (!l || l.fingerprint === s.fingerprint || skip.has(s.no) || !prev.has(s.no)) continue;
    const o = l.order;
    const was = l.body.includes("明細 (税込)");
    const fix = fixOf.get(s.no);
    const inclusive = fix?.amount ? (slipTaxIncluded(s) ?? was) : was;
    const note = o.progressNotes.find((n) => n.id === l.noteId)!;
    note.id = `pn_s${s.no}_${s.fingerprint}`;
    note.body = slipNoteBody(s, inclusive);
    if (!fix) continue;
    for (const ch of fix.changes) {
      if (ch.field === "total") {
        const amounts = slipAmounts([s], inclusive ? 1 : 1 + taxRate(s.date));
        const { title, category } = slipTitle(amounts);
        Object.assign(o, { amounts, total: Object.values(amounts).reduce((a, v) => a + v, 0), title, category });
      } else if (ch.field === "siteAddress") o.siteAddress = String(ch.after);
    }
    o.updatedAt = now;
    opts.audit({ action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `コンパスの最終のデータで${fix.amount ? "金額" : "施工場所"}を直しました (以前のデータは、カンマ・改行のところで項目がずれていました。伝票№${s.no})`, storeId: o.storeId, changes: fix.changes });
  }

  // お客様 (建物名・電話番号・お名前)
  for (const f of plan.customerFixes) {
    const c = customers.get(f.customerId)!;
    for (const ch of f.changes) {
      if (ch.field === "address") c.address = String(ch.after);
      else if (ch.field === "name") c.name = String(ch.after);
      else if (ch.field === "notes") c.notes = String(ch.after);
      else if (ch.field === "contacts") {
        for (const phone of f.addPhones) {
          if (!c.phone) c.phone = phone;
          else c.contacts = [...(c.contacts ?? []), { id: opts.newId("cc"), relation: isMobileNumber(phone) ? "携帯電話" : "電話", phone }];
        }
      }
    }
    c.updatedAt = now;
    opts.audit({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: "コンパスの最終のデータで、抜けていた建物名・電話番号などを足しました (以前のデータは、カンマ・改行のところで項目がずれていました)", storeId: c.storeId, changes: f.changes });
  }

  // 新システムの受注と同じ売上: 伝票の番号だけを残す (明細・担当者欄は書かない = 集計は新システムの記録のまま)
  for (const l of plan.links) {
    const s = slips.get(l.no)!;
    const o = orders.get(l.orderId)!;
    o.progressNotes = [...o.progressNotes, { id: `pn_s${s.no}_${s.fingerprint}`, at: now, userId, kind: "note", body: `コンパスの伝票№${s.no} (売上日 ${s.date}・¥${l.gross.toLocaleString("ja-JP")}) と同じ売上です。二重にならないよう、コンパスからは登録していません` }];
    opts.audit({ action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `コンパスの伝票№${s.no} と同じ売上としてひも付けました (金額・売上日・お客様は変えていません)`, storeId: o.storeId });
  }

  // コンパスだけの売上
  const createOf = new Map(plan.creates.map((c) => [c.no, c]));
  const newIds: string[] = [];
  let promoted = 0;
  for (const c of plan.creates) {
    if (!c.promote || !c.customerId) continue;
    const ph = customers.get(c.customerId)!;
    const s = slips.get(c.no)!;
    const changes = promotePlaceholder(db, ph, s);
    if (!changes.length) continue;
    promoted++;
    ph.updatedAt = now;
    opts.audit({ action: "update", entity: "customer", entityId: ph.id, entityLabel: `${ph.code} ${ph.name}`, summary: `予定表から登録した仮のお客様に、コンパスの伝票№${s.no} のお名前・電話番号・住所を入れました`, storeId: ph.storeId, changes });
  }
  const create = plan.creates.map((c) => slips.get(c.no)!);
  const FILLED = ["phone", "address", "storeId", "tags"] as const;
  const known = new Map([...new Set(plan.creates.map((c) => c.customerId).filter((x): x is string => Boolean(x)))].map((id) => [id, customers.get(id)!] as const));
  const was = new Map([...known].map(([id, c]) => [id, { phone: c.phone, address: c.address, storeId: c.storeId, tags: c.tags.join("、") }] as const));
  const report = create.length
    ? applySalesSlips(db, create, {
        now,
        userId,
        customerIdOf: (s) => createOf.get(s.no)?.customerId,
        storeOf: (s) => createOf.get(s.no)?.storeId,
        onNewCustomer: (c) => {
          c.address = addressForSave(db, c.address, { storeId: c.storeId });
          c.postalCode = postalForSave(c.address, "");
          newIds.push(c.id);
        },
      })
    : undefined;
  for (const c of plan.creates) {
    const o = db.orders.find((x) => x.id === `o_s${c.no}`);
    if (!o) continue;
    o.siteAddress = addressForSave(db, o.siteAddress, { storeId: o.storeId });
    opts.audit({ action: "create", entity: "order", entityId: o.id, entityLabel: o.number, summary: `コンパスの最終のデータ (2026-11-30 まで) から売上を登録: 伝票№${c.no}・売上日 ${o.salesDate}・¥${o.total.toLocaleString("ja-JP")} (店舗: ${c.storeHow})`, storeId: o.storeId });
  }
  for (const [id, b] of was) {
    const c = known.get(id)!;
    const a = { phone: c.phone, address: c.address, storeId: c.storeId, tags: c.tags.join("、") };
    const changes: AuditChange[] = FILLED.filter((f) => a[f] !== b[f]).map((f) => ({ field: f, before: b[f], after: a[f] }));
    if (!changes.length) continue;
    c.updatedAt = now;
    opts.audit({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: "コンパスの最終のデータの売上のお客様として、空の項目だけを入れました", storeId: c.storeId, changes });
  }
  const customersCreated = newIds.map((id) => db.customers.find((c) => c.id === id)).filter((c): c is Customer => Boolean(c));
  for (const c of customersCreated) opts.audit({ action: "create", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: "コンパスの最終のデータ (2026-11-30 まで) からお客様を登録", storeId: c.storeId });

  return { linked: plan.links.length, created: plan.creates.length, customersCreated: customersCreated.map((c) => ({ id: c.id, code: c.code, name: c.name })), promoted, orderFixes: plan.orderFixes.length, notesOnly: plan.notesOnly, customerFixes: plan.customerFixes.length, report };
}

/** 仮のお客様に、伝票の お名前 (仮の名字で始まる氏名)・電話番号・番地までの住所 を入れる (入っている項目は変えない) */
function promotePlaceholder(db: Database, ph: Customer, s: SalesSlip): AuditChange[] {
  const changes: AuditChange[] = [];
  const set = <K extends "name" | "phone" | "address" | "postalCode">(field: K, after: string) => {
    if (!after || ph[field] === after) return;
    changes.push({ field, before: ph[field] ?? null, after });
    ph[field] = after;
  };
  if (nameKey(s.customerName) !== nameKey(ph.name) && nameKey(s.customerName).startsWith(nameKey(ph.name))) set("name", s.customerName);
  const phones = [s.tel, s.mobile].map(slipPhone);
  if (!ph.phone) set("phone", phones[0] || phones[1]);
  for (const x of phones) {
    if (x && phoneDigits(x).length >= 10 && !customerHasPhone(ph, phoneDigits(x))) {
      ph.contacts = [...(ph.contacts ?? []), { id: `cc_s${s.no}_${phoneDigits(x).slice(-4)}`, relation: isMobileNumber(x) ? "携帯電話" : "電話", phone: x }];
      changes.push({ field: "contacts", before: null, after: x });
    }
  }
  const address = addressForSave(db, s.address, { storeId: ph.storeId });
  if (addressParts(address).num && !addressParts(ph.address).num) {
    set("address", address);
    const zip = postalForSave(address, ph.postalCode ?? "");
    if (zip) set("postalCode", zip);
  }
  if (ph.phone || addressParts(ph.address).num) {
    const tags = (ph.tags ?? []).filter((t) => t !== PLACEHOLDER_TAG);
    if (tags.length !== (ph.tags ?? []).length) {
      changes.push({ field: "tags", before: (ph.tags ?? []).join("、"), after: tags.join("、") });
      ph.tags = tags;
      const notes = ph.notes.replace(/電話番号・住所は未登録です \(予定表には地区とお名前だけ\)。/, "");
      if (notes !== ph.notes) changes.push({ field: "notes", before: ph.notes, after: notes });
      ph.notes = notes;
    }
  }
  return changes;
}

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
/** 一覧 (確認用の CSV。Excel で開ける) */
export function cutoverCsv(db: Pick<Database, "stores">, plan: CutoverPlan): string {
  const store = (id: string) => db.stores.find((s) => s.id === id)?.name ?? id;
  const rows: unknown[][] = [["区分", "伝票№", "売上日", "得意先コード", "お客様", "コンパスの金額", "登録する金額 (税込)", "店舗", "店舗の決め方", "登録先のお客様", "お客様の決め方", "新システムの受注", "備考"]];
  for (const c of plan.creates) rows.push(["新しく登録", c.no, c.date, c.code, c.name, c.gross, c.total, store(c.storeId), c.storeHow, c.customerCode ? `${c.customerCode} ${c.customerName}` : "", c.customerHow, "", c.openInquiries.length ? `対応中の問い合わせ ${c.openInquiries.join("・")}` : ""]);
  for (const l of plan.links) rows.push(["新システムに登録済み", l.no, l.date, "", l.name, l.gross, "", "", "", "", "", l.orderNumber, l.salesDate ? `新システムの売上日 ${l.salesDate}` : "新システムで売上確定がまだ"]);
  for (const b of plan.before) rows.push(["取り込まない (2006 年 4 月より前)", b.no, b.date, "", b.name, b.gross, "", "", "", "", "", "", ""]);
  for (const f of plan.orderFixes) rows.push([f.amount ? "金額を直す" : "施工場所を直す", f.no, "", "", "", "", "", "", "", "", "", f.orderNumber, f.changes.map((c) => `${c.field}: ${c.before ?? ""} → ${c.after ?? ""}`).join(" / ")]);
  for (const f of plan.customerFixes) rows.push(["お客様を直す", "", "", f.code, f.name, "", "", "", "", "", "", "", f.changes.map((c) => `${c.field}: ${c.before ?? ""} → ${c.after ?? ""}`).join(" / ")]);
  for (const l of plan.left) rows.push(["そのまま", l.no, "", "", "", "", "", "", "", "", "", "", l.reason]);
  return `﻿${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
