import type { Customer, Database, Order } from "@/lib/db/types";
import { brandsOf, brandTag, BRAND_TAG, companyKey, hasLegalForm, isCompany } from "@/lib/company-name";
import { carryCustomerInfo, customerSnapshot, moveCustomerRecords, remapPersons } from "@/lib/customer-delete";
import { applyReconcile, isLedgerOnly, isSlipOrder, planReconcile, repoint, type ReconcilePair } from "@/lib/sales-reconcile";
import { invoiceOrderIds } from "@/lib/billing";
import { closedReason } from "@/lib/mgmt/close";
import { applySlipRelink, LEDGER_CUSTOMER, planSlipRelink, slipNosOf, type RelinkPlan } from "@/lib/sales-relink";

/**
 * 法人の顧客の重複の統合と登録項目の修正 (お客様のご要望 2026-12-03「■1」)
 * ------------------------------------------------------------
 * 「○○ハウスなど同じ会社が、案件ごとに複数の顧客として登録されている。住所欄に業者名が登録されているものもある」
 * 原因: 売上台帳の移行は「現場の名前 + 地区の欄」ごとに顧客 (ID = c_<12 桁>) を作った。会社の案件は、現場の名前が顧客の名前に、
 * 会社の名前が地区 (→ 住所) の欄に入ることがあり、同じ売上が販売管理ソフト (コンパス) の得意先の伝票にもある (= 同じ売上が 2 件)。
 *
 * 行うこと (順番に):
 *  1. 伝票とひも付いた台帳の受注を、伝票の得意先の会社へ (sales-relink.ts。会社に関わるものだけ)
 *  2. 同じ売上が台帳と伝票の 2 件になっているものを 1 件にまとめる (sales-reconcile.ts。会社に関わるものだけ。台帳の金額・店舗を残し、
 *     伝票の明細・施工場所・施工担当を移す)
 *  3. 人が確かめた顧客の統合 (spec.merges。統合先へすべての記録 = 問い合わせ・見積・受注・予定・請求・入金・領収書・資料 を移す。売上のある顧客も)。
 *     同じ売上の組 (spec.merges[].pairs) があれば、あわせて 1 件にまとめる
 *  4. 現場の名前: 会社の受注で施工場所が地区だけのものに、伝票の施工場所 (現場の名前・番地) を入れる
 *  5. 登録項目: 法人格の書かれた名前の個人 → 法人・施設、spec.fields (住所・名前など)、事業名 (spec.brands)
 *  6. お客様が確かめた売上の訂正 (お客様のご連絡 2026-12-04): 二重登録の取り消し (spec.duplicates。同じ元データの中で 2 件になった売上。
 *     記録は消さず「削除済み」= 取消、予定などは残す受注へ)・売上の店舗 (spec.stores)。移行した売上だけ (新システムの受注は画面の操作で)
 * 変更履歴: 消した顧客ごと (削除の前の登録内容・統合先)・受注ごと。消した顧客の画面は統合先へ移る (deletedCustomerOf)。
 * 会社・お客様の名前はコードに書かない (spec で受け取る)。データの書き込みは applyCorporateMerge (mutate の中で呼ぶ)
 */

export interface CorporateMergeSpec {
  /** 伝票№ → 得意先コードと施工場所 (販売管理ソフトの売上明細) */
  slips?: { no: string; code: string; site?: string }[];
  /** 統合 (顧客コード)。reason = 根拠。site = 移す受注の現場の名前 (なければ顧客の名前から)。pairs = 同じ売上の組 (受注番号) */
  merges?: { from: string; to: string; reason: string; site?: string; /** 以前の名前で探せるように、統合先のタグに残す */ oldName?: string; pairs?: { ledger: string[]; slips: string[] }[] }[];
  /**
   * 人 (お客様) が確かめた、同じ売上の組 (受注番号)。個人のお客様・得意先どうしの組も (お客様のご連絡 2026-12-03「■4・■6」)。
   * 金額・売上日・店舗は台帳の受注のまま、お客様は伝票の得意先 (コンパスの請求先) にする
   */
  pairs?: {
    ledger: string[];
    slips: string[];
    reason: string;
    /** お客様が確かめた正しい金額 (台帳と伝票の金額が違うとき。どちらかの金額) */
    total?: number;
    /** お客様は台帳の受注のまま (伝票の得意先がお名前の分からない得意先のとき。「一般売上」は印がなくても台帳のまま) */
    keepCustomer?: boolean;
  }[];
  /** お客様が確かめた二重登録: remove を取り消し (削除済み)、remove につながる予定などは keep へ (受注番号。どちらも移行した売上・同じお客様・同じ金額) */
  duplicates?: { remove: string; keep: string; reason: string }[];
  /** 売上の店舗の訂正 (受注番号・店舗 ID。移行した売上) */
  stores?: { number: string; store: string; reason: string }[];
  /** 登録項目の修正 (顧客コード) */
  fields?: { code: string; set: Partial<Pick<Customer, "name" | "address" | "area" | "type" | "postalCode">>; reason: string }[];
  /** 事業名 (屋号) */
  brands?: { code: string; name: string; words?: string[] }[];
  /** 1・2 でまとめない組 (受注番号) */
  skip?: string[];
}

export interface MergeRow {
  fromId: string;
  toId: string;
  reason: string;
  site?: string;
  oldName?: string;
  pairs: ReconcilePair[];
}

export interface CorporateMergePlan {
  relink: RelinkPlan;
  pairs: ReconcilePair[];
  /** 人が確かめた同じ売上の組 (spec.pairs) */
  confirmed: ReconcilePair[];
  merges: MergeRow[];
  sites: { orderId: string; before: string; after: string }[];
  types: string[];
  fields: { id: string; set: Record<string, string>; reason: string }[];
  brands: { id: string; tag: string }[];
  /** 二重登録の取り消し (6) */
  duplicates: { removeId: string; keepId: string; reason: string }[];
  /** 売上の店舗の訂正 (6) */
  stores: { orderId: string; from: string; to: string; reason: string }[];
  /** 実行できない理由 (1 つでもあれば書き込まない) */
  problems: string[];
  /** 自動ではまとめなかった組 (台帳の受注のお客様が、伝票の得意先と別の得意先) */
  left: { ledger: string; slip: string; reason: string }[];
}

/** 会社の受注の施工場所が、地区だけ (番地も現場の名前もない) か */
const areaOnly = (t: string | undefined, areas: Set<string>) => {
  const s = (t ?? "").trim();
  return !s || (areas.has(s) && !/\d/.test(s)) || (!/\d/.test(s) && !/(様|邸|工事|号|棟|ハイツ|アパート|マンション|ビル|会館|館|院|園|校|寺|神社|センター|団地|店|室|物件|貸家|住宅|宿舎)/.test(s) && s.length <= 12);
};

const uniq = <T,>(xs: T[]) => [...new Set(xs)];
const squash = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(/[\s　]+/g, "");
const taxOk = (a: number, b: number) => {
  const gap = (x: number, y: number) => Math.abs(x - y) / Math.max(1, Math.abs(x), Math.abs(y));
  return gap(a, b) <= 0.002 || gap(a * 1.1, b) <= 0.002 || gap(a, b * 1.1) <= 0.002;
};

/** a の文字が、この順で b に含まれるか */
function isSubsequence(a: string, b: string): boolean {
  let i = 0;
  for (const ch of b) if (ch === a[i]) i++;
  return i >= a.length;
}

/** 名前から会社の名前を外した残り (現場の名前)。会社の名前がなければ名前のまま */
export function siteLabelOf(from: Pick<Customer, "name">, to: Pick<Customer, "name" | "tags">): string {
  const name = from.name.normalize("NFKC").trim();
  const bare = to.name.normalize("NFKC").replace(/[(（]\s*[株有合資名同]\s*[)）]|株式会社|有限会社|合同会社/g, "").trim();
  const nk = companyKey(name);
  const tk = companyKey(to.name);
  // 会社の名前そのもの・略した書き方 (「物産協会」= ○○県物産振興協会) は現場の名前ではない
  if (!nk || nk === tk || (nk.length >= 3 && isSubsequence(nk, tk))) return "";
  const heads = uniq([bare, ...brandsOf(to as Customer).flatMap((b) => b.words)]).filter((h) => h.length >= 2).sort((a, b) => b.length - a.length);
  for (const h of heads) if (name.toLowerCase().startsWith(h.toLowerCase())) return name.slice(h.length).replace(/^[\s・･:：\-]+/, "").trim();
  // 会社の名前を短く書いたもの (「○○ 現場の名前」) は、空白・中黒で区切られているときだけ
  const m = /^(\S{2,6}?)[\s・･]+(.+)$/.exec(name);
  if (m && tk.startsWith(companyKey(m[1]))) return m[2].trim();
  return name;
}

/** 現場の名前として使える文字にする (移行のときに入った日付の文字を除く) */
const cleanLabel = (t: string | undefined) => (t ?? "").replace(/\w{3} \w{3} \d{1,2} \d{4}[^\n]*GMT\+\d{4}[^\n]*/g, "").replace(/^\d{1,2}\/\d{1,2}(分)?[\s　]*/, "").trim();

/** 現場の名前と台帳の地区から施工場所の文字を作る。地区の欄が会社名・日付のときは現場の名前だけ */
function siteText(label: string, area: string, to: Pick<Customer, "name">): string {
  const a = cleanLabel(area);
  const company = a && !/\d/.test(a) && companyKey(to.name).includes(companyKey(a));
  if (!label) return company ? "" : a;
  if (a.includes(label)) return a;
  return a && !company ? `${label} (${a})` : label;
}

/** 照合の計画 (データは変えない)。1 → 2 → 3 の順に書くので、計画も書き込みの途中の状態で作り直す (applyCorporateMerge) */
export function planCorporateMerge(db: Database, spec: CorporateMergeSpec): CorporateMergePlan {
  const problems: string[] = [];
  const byId = new Map(db.customers.map((c) => [c.id, c]));
  const byCode = new Map(db.customers.map((c) => [c.code, c]));
  const orderByNo = new Map(db.orders.map((o) => [o.number, o]));
  const orderById = new Map(db.orders.map((o) => [o.id, o]));
  const toCorporate = new Set((spec.fields ?? []).filter((f) => f.set.type === "corporate").map((f) => f.code));
  const company = (id: string | undefined) => {
    const c = id ? byId.get(id) : undefined;
    return Boolean(c && (isCompany(c) || toCorporate.has(c.code)));
  };
  const skip = new Set(spec.skip ?? []);

  // 1. 伝票の得意先への付け替え (会社に関わるものだけ)
  const full = planSlipRelink(db, (spec.slips ?? []).map((s) => ({ no: s.no, customerCode: s.code })));
  const moves = full.moves.filter((m) => (company(m.fromId) || company(m.toId)) && !skip.has(m.orderNumber));
  const relink: RelinkPlan = { moves, ambiguous: [], missingCustomer: [], emptied: full.emptied.filter((e) => moves.some((m) => m.fromId === e.id)) };
  const relinked = new Map(moves.map((m) => [m.orderId, m.toId]));
  const customerOf = (o: Order) => relinked.get(o.id) ?? o.customerId;

  // 3. 統合 (人が確かめたもの)
  const merges: MergeRow[] = [];
  const explicit = new Set<string>();
  for (const m of spec.merges ?? []) {
    const from = byCode.get(m.from);
    const to = byCode.get(m.to);
    if (!from && to) continue; // 統合済み
    if (!from || !to || from.id === to.id) {
      problems.push(`${m.from} → ${m.to}: 顧客が見つかりません`);
      continue;
    }
    if (db.approvals.some((a) => (a.type === "customer_change" || a.type === "customer_delete") && a.status === "pending" && (a.targetId === from.id || a.targetId === to.id))) problems.push(`${m.from} → ${m.to}: 承認待ちの申請があります`);
    const pairs: ReconcilePair[] = [];
    for (const p of m.pairs ?? []) {
      const ls = p.ledger.map((n) => orderByNo.get(n));
      const ss = p.slips.map((n) => orderByNo.get(n));
      const label = `${p.ledger.join("+")} と ${p.slips.join("+")}`;
      if ([...ls, ...ss].some((o) => !o)) {
        problems.push(`${label}: 受注が見つかりません`);
        continue;
      }
      const L = ls as Order[];
      const S = ss as Order[];
      const lt = L.reduce((a, o) => a + o.total, 0);
      const st = S.reduce((a, o) => a + o.total, 0);
      const days = Math.abs(Date.parse(L[0].salesDate ?? "") - Date.parse(S[0].salesDate ?? "")) / 86400000;
      if (!L.every(isLedgerOnly) || !S.every(isSlipOrder)) problems.push(`${label}: 台帳の受注・伝票の受注ではありません`);
      else if (!L.every((o) => customerOf(o) === from.id || customerOf(o) === to.id || (spec.merges ?? []).some((x) => x.to === m.to && byCode.get(x.from)?.id === customerOf(o))) || !S.every((o) => o.customerId === to.id)) problems.push(`${label}: お客様が統合元・統合先と違います`);
      else if (!taxOk(lt, st)) problems.push(`${label}: 金額が合いません (${lt} と ${st})`);
      else if (!(days <= 31)) problems.push(`${label}: 日付が離れています`);
      else {
        for (const o of [...L, ...S]) explicit.add(o.id);
        pairs.push({ ledgerIds: L.map((o) => o.id), slipOrderIds: S.map((o) => o.id), ledgerTotal: lt, slipTotal: st, month: (L[0].salesDate ?? "").slice(0, 7), reason: m.reason });
      }
    }
    merges.push({ fromId: from.id, toId: to.id, reason: m.reason, site: m.site, oldName: m.oldName, pairs });
  }

  // 人が確かめた同じ売上の組 (個人・得意先どうしも)
  const confirmed: ReconcilePair[] = [];
  for (const p of spec.pairs ?? []) {
    const label = `${p.ledger.join("+")} と ${p.slips.join("+")}`;
    const L = p.ledger.map((n) => orderByNo.get(n)).filter((o): o is Order => Boolean(o));
    const S = p.slips.map((n) => orderByNo.get(n)).filter((o): o is Order => Boolean(o));
    // まとめ済み (伝票の受注はなく、伝票の番号が台帳の受注に残っている)
    if (!S.length && L.length === p.ledger.length && p.slips.every((n) => L.some((o) => slipNosOf(o).includes(n.replace(/^S-/, ""))))) continue;
    if (L.length !== p.ledger.length || S.length !== p.slips.length) problems.push(`${label}: 受注が見つかりません`);
    else if (!L.every(isLedgerOnly) || !S.every(isSlipOrder)) problems.push(`${label}: 台帳の受注・伝票の受注ではありません`);
    else if (uniq(L.map((o) => o.customerId)).length > 1 || uniq(S.map((o) => o.customerId)).length > 1) problems.push(`${label}: お客様が 1 人に決まりません`);
    else if ([...L, ...S].some((o) => explicit.has(o.id))) problems.push(`${label}: ほかの組と重なっています`);
    else {
      const lt = L.reduce((a, o) => a + o.total, 0);
      const st = S.reduce((a, o) => a + o.total, 0);
      const days = Math.abs(Date.parse(L[0].salesDate ?? "") - Date.parse(S[0].salesDate ?? "")) / 86400000;
      const fixed = p.total !== undefined;
      if (fixed && (L.length !== 1 || !Number.isInteger(p.total) || (p.total !== lt && p.total !== st))) problems.push(`${label}: 正しい金額 (${p.total}) は、台帳 1 件の金額か伝票の金額にしてください`);
      else if (!fixed && !taxOk(lt, st)) problems.push(`${label}: 金額が合いません (${lt} と ${st})`);
      else if (!(days <= 31)) problems.push(`${label}: 日付が離れています`);
      else {
        for (const o of [...L, ...S]) explicit.add(o.id);
        confirmed.push({ ledgerIds: L.map((o) => o.id), slipOrderIds: S.map((o) => o.id), ledgerTotal: lt, slipTotal: st, month: (L[0].salesDate ?? "").slice(0, 7), reason: p.reason, toSlipCustomer: true, ...(fixed ? { total: p.total } : {}), ...(p.keepCustomer ? { keepCustomer: true } : {}) });
      }
    }
  }

  // 2. 同じ売上の組 (会社に関わるものだけ)。台帳の受注のお客様が伝票の得意先と別の得意先 (コードのある顧客) の組はまとめない
  const pairs: ReconcilePair[] = [];
  const left: CorporateMergePlan["left"] = [];
  for (const p of planReconcile(db)) {
    const ls = p.ledgerIds.map((id) => orderById.get(id)!);
    const ss = p.slipOrderIds.map((id) => orderById.get(id)!);
    if (![...ls, ...ss].some((o) => company(customerOf(o)))) continue;
    if ([...ls, ...ss].some((o) => explicit.has(o.id) || skip.has(o.number))) continue;
    const target = ss[0].customerId;
    if (uniq(ss.map((o) => o.customerId)).length > 1 || ls.some((o) => customerOf(o) !== target && !LEDGER_CUSTOMER.test(customerOf(o)))) {
      left.push({ ledger: ls.map((o) => o.number).join("+"), slip: ss.map((o) => o.number).join("+"), reason: "台帳の受注のお客様と伝票の得意先が別のお客様" });
      continue;
    }
    pairs.push(p);
  }

  // 4. 施工場所 (会社の受注。地区だけのもの)
  const siteOf = new Map((spec.slips ?? []).map((s) => [s.no, (s.site ?? "").trim()]));
  const sites: CorporateMergePlan["sites"] = [];
  const paired = new Set([...pairs, ...confirmed, ...merges.flatMap((m) => m.pairs)].flatMap((p) => [...p.ledgerIds, ...p.slipOrderIds]));
  for (const o of db.orders) {
    if (o.source !== "import" || o.id.startsWith("o_s") || paired.has(o.id) || skip.has(o.number)) continue;
    const c = byId.get(customerOf(o));
    if (!c || !company(c.id)) continue;
    // 移行のときに地区の欄に入った日付の文字 (「Thu Dec 15 2022 … GMT+0900」)
    if (/GMT\+\d{4}/.test(o.siteAddress ?? "")) {
      sites.push({ orderId: o.id, before: o.siteAddress ?? "", after: cleanLabel(o.siteAddress) });
      continue;
    }
    const texts = uniq(slipNosOf(o).map((n) => siteOf.get(n) ?? "").filter((t) => t && t !== (c.address ?? "").trim()));
    if (!texts.length) continue;
    const before = o.siteAddress ?? "";
    const after = texts.join("・").slice(0, 200);
    if (after === before || !areaOnly(before, new Set([c.area ?? ""]))) continue;
    sites.push({ orderId: o.id, before, after });
  }

  // 5. 登録項目
  const gone = new Set(merges.map((m) => m.fromId));
  const types = db.customers.filter((c) => c.type !== "corporate" && hasLegalForm(c.name) && !gone.has(c.id)).map((c) => c.id);
  const fields: CorporateMergePlan["fields"] = [];
  for (const f of spec.fields ?? []) {
    const c = byCode.get(f.code);
    if (!c) {
      problems.push(`${f.code}: 顧客が見つかりません (登録項目の修正)`);
      continue;
    }
    const set = Object.fromEntries(Object.entries(f.set).filter(([k, v]) => v !== undefined && (c as unknown as Record<string, unknown>)[k] !== v)) as Record<string, string>;
    if (Object.keys(set).length) fields.push({ id: c.id, set, reason: f.reason });
  }
  const brands: CorporateMergePlan["brands"] = [];
  for (const b of spec.brands ?? []) {
    const c = byCode.get(b.code);
    const tag = brandTag(b.name, b.words);
    if (!c || !tag) problems.push(`${b.code}: 事業名を登録できません`);
    else if (!c.tags.includes(tag)) brands.push({ id: c.id, tag });
  }
  // 6. お客様が確かめた売上の訂正 (移行した売上だけ)
  const billed = new Set(db.invoices.filter((i) => i.status !== "void").flatMap((i) => invoiceOrderIds(i)));
  const receipted = new Set((db.receipts ?? []).filter((r) => r.status !== "void").map((r) => r.orderId).filter((x): x is string => Boolean(x)));
  const settled = (o: Order) => billed.has(o.id) || receipted.has(o.id);
  const duplicates: CorporateMergePlan["duplicates"] = [];
  for (const d of spec.duplicates ?? []) {
    const r = orderByNo.get(d.remove);
    const k = orderByNo.get(d.keep);
    const label = `${d.remove} (${d.keep} と二重)`;
    if (!r || !k || r.id === k.id) problems.push(`${label}: 受注が見つかりません`);
    else if (r.deleted) continue; // 取り消し済み
    else if (r.source !== "import" || k.source !== "import") problems.push(`${label}: 移行した売上ではありません (新システムの受注は画面の「この案件を削除」で)`);
    else if (k.deleted || k.status === "cancelled") problems.push(`${label}: 残す受注 ${d.keep} が取り消されています`);
    else if (r.customerId !== customerOf(k) && customerOf(r) !== customerOf(k)) problems.push(`${label}: お客様が違います`);
    else if (r.total !== k.total) problems.push(`${label}: 金額が違います (${r.total} と ${k.total})`);
    else if (settled(r)) problems.push(`${label}: 請求書・領収書があります`);
    else if (explicit.has(r.id) || explicit.has(k.id) || duplicates.some((x) => [x.removeId, x.keepId].includes(r.id))) problems.push(`${label}: ほかの組と重なっています`);
    else {
      const closed = closedReason(db, r.salesDate, "取り消し");
      if (closed) problems.push(`${label}: ${closed}`);
      else duplicates.push({ removeId: r.id, keepId: k.id, reason: d.reason });
    }
  }
  const stores: CorporateMergePlan["stores"] = [];
  const storeIds = new Set(db.stores.map((x) => x.id));
  for (const x of spec.stores ?? []) {
    const o = orderByNo.get(x.number);
    const label = `${x.number} の店舗`;
    if (!o) problems.push(`${label}: 受注が見つかりません`);
    else if (!storeIds.has(x.store)) problems.push(`${label}: 店舗 ${x.store} がありません`);
    else if (o.storeId === x.store) continue; // 訂正済み
    else if (o.source !== "import") problems.push(`${label}: 移行した売上ではありません (新システムの受注は施工店舗の変更の申請で)`);
    else if (o.deleted || o.status === "cancelled" || duplicates.some((d) => d.removeId === o.id) || [...pairs, ...confirmed, ...merges.flatMap((m) => m.pairs)].some((p) => p.slipOrderIds.includes(o.id))) problems.push(`${label}: 取り消す・まとめる受注です`);
    else if (settled(o)) problems.push(`${label}: 請求書・領収書があります`);
    else {
      const closed = closedReason(db, o.salesDate, "店舗の訂正");
      if (closed) problems.push(`${label}: ${closed}`);
      else stores.push({ orderId: o.id, from: o.storeId, to: x.store, reason: x.reason });
    }
  }
  return { relink, pairs, confirmed, merges, sites, types, fields, brands, duplicates, stores, problems, left };
}

export interface CorporateMergeResult {
  /** 1 件にまとめた売上 (消した伝票の受注) と、その金額の合計 */
  duplicateOrders: number;
  duplicateAmount: number;
  /** 付け替えた受注 */
  movedOrders: number;
  /** 統合して消した顧客 */
  mergedCustomers: number;
  /** 統合を受けた会社 */
  targets: number;
  sites: number;
  types: number;
  fields: number;
  brands: number;
  /** お客様が確かめた金額に直した受注・二重登録の取り消し・売上の店舗の訂正 (6) */
  totals: number;
  cancelled: number;
  stores: number;
}

type AuditFn = (e: { action: "update" | "delete" | "import"; entity: "order" | "customer" | "data"; entityId: string; entityLabel: string; summary: string; storeId?: string; changes?: { field: string; before: unknown; after: unknown }[] }) => void;

/**
 * 計画どおりに書く (db を直接書き換える。mutate の中で呼ぶ)。計画は中で作り直す (確かめたときから変わっていても安全に)。
 * problems が 1 つでもあれば何もしないで投げる
 */
export function applyCorporateMerge(db: Database, spec: CorporateMergeSpec, opts: { now: string; userId: string; newId: (prefix: string) => string; audit: AuditFn }): CorporateMergeResult {
  const plan = planCorporateMerge(db, spec);
  if (plan.problems.length) throw new Error(plan.problems.join(" / "));
  const before = new Map(db.orders.map((o) => [o.id, { customerId: o.customerId, site: o.siteAddress ?? "", total: o.total, amounts: o.amounts ? structuredClone(o.amounts) : undefined, number: o.number, salesDate: o.salesDate }]));
  const oldCustomers = new Map(db.customers.map((c) => [c.id, structuredClone(c)]));
  const mergedInto = new Map<string, string>();
  const removedInto = new Map<string, string>();

  // 1. 伝票の得意先への付け替え
  if (plan.relink.moves.length) {
    applySlipRelink(db, plan.relink, {
      now: opts.now,
      userId: opts.userId,
      // 受注・顧客の変更履歴は最後にまとめて残す (同じ受注が 2 でも変わるため)
      audit: (e) => {
        if (e.action === "delete" && e.entity === "customer") mergedInto.set(e.entityId, plan.relink.moves.find((m) => m.fromId === e.entityId)!.toId);
      },
    });
  }
  // 2・3. 同じ売上の組を 1 件に
  const all = [...plan.pairs, ...plan.confirmed, ...plan.merges.flatMap((m) => m.pairs)];
  const rec = applyReconcile(db, all, { now: opts.now });
  for (const r of rec.removedOrders) removedInto.set(r.id, r.into);
  for (const m of rec.mergedCustomers) mergedInto.set(m.id, m.into);
  // 3. 人が確かめた統合。受注の現場の名前 (統合先に移すと顧客の名前から分からなくなる) は、移す前に受注の施工場所へ
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const map = new Map<string, Customer>();
  for (const m of plan.merges) {
    const from = customers.get(m.fromId);
    const to = customers.get(m.toId);
    if (!to) throw new Error(`統合先の顧客が見つかりません (${oldCustomers.get(m.toId)?.code ?? m.toId})`);
    if (!from) continue; // 2 でまとまった
    const label = cleanLabel(m.site ?? siteLabelOf(from, to));
    for (const o of db.orders) if (o.customerId === from.id && o.source === "import" && !o.id.startsWith("o_s")) o.siteAddress = siteText(label, o.siteAddress ?? "", to);
    map.set(from.id, to);
  }
  moveCustomerRecords(db, map, opts.now);
  for (const [id, to] of map) {
    const from = customers.get(id)!;
    const importNote = /^売上台帳から取込[^\n]*$/.test((from.notes ?? "").trim());
    // 統合先と違う住所 (支店・部署・旧住所) はメモに残す
    const address = !importNote && /\d/.test(from.address ?? "") && squash(from.address) !== squash(to.address) ? `住所: ${from.address.trim()}` : "";
    const notes = importNote ? "" : [(from.notes ?? "").trim(), address].filter(Boolean).join(" / ");
    const oldName = plan.merges.find((m) => m.fromId === id)?.oldName?.trim();
    const carried = carryCustomerInfo({ ...from, notes, tags: [...from.tags.filter((t) => t !== "法人・業者" || to.type === "corporate"), ...(oldName ? [`旧名:${oldName}`] : []), ...(from.code ? [`旧コード:${from.code}`] : [])] }, to, opts.newId);
    remapPersons(db, to.id, carried.persons);
    if (!to.kana && from.kana && companyKey(from.name) === companyKey(to.name)) to.kana = from.kana;
    to.area ||= from.area;
    to.updatedAt = opts.now;
    mergedInto.set(id, to.id);
  }
  if (map.size) db.customers = db.customers.filter((c) => !map.has(c.id));
  for (const a of db.approvals) {
    if (a.status !== "pending" || !mergedInto.has(a.targetId) || (a.type !== "record_view" && a.type !== "customer_delete")) continue;
    a.status = "cancelled";
    a.decidedBy = opts.userId;
    a.decidedAt = opts.now;
    a.decisionComment = "お客様を統合したため";
  }

  // 2 のつづき: 伝票に施工場所のない組は、台帳の顧客の名前 (現場の名前) を施工場所に
  const live = new Map(db.customers.map((c) => [c.id, c]));
  for (const p of all) {
    const main = db.orders.find((o) => p.ledgerIds.includes(o.id));
    const old = main && before.get(main.id);
    const from = old && oldCustomers.get(old.customerId);
    const to = main && live.get(main.customerId);
    if (!main || !old || !from || !to || from.id === to.id || (main.siteAddress ?? "") !== old.site) continue;
    if (p.toSlipCustomer && !isCompany(to)) continue; // 個人のお名前は現場の名前ではない
    main.siteAddress = siteText(cleanLabel(plan.merges.find((m) => m.fromId === from.id)?.site ?? siteLabelOf(from, to)), old.site, to);
  }

  // 得意先どうしの組: 台帳に書かれていたお客様 (元請け・現場のお名前) を経過メモに残す
  for (const p of plan.confirmed) {
    const main = db.orders.find((o) => p.ledgerIds.includes(o.id));
    const from = main && oldCustomers.get(before.get(main.id)?.customerId ?? "");
    const to = main && live.get(main.customerId);
    if (!main || !from || !to || from.id === to.id || LEDGER_CUSTOMER.test(from.id)) continue;
    main.progressNotes.push({ id: opts.newId("pn"), at: opts.now, userId: opts.userId, kind: "change", body: `同じ売上の 2 件を 1 件にまとめ、お客様を 売上台帳の ${from.code} ${from.name} から コンパスの得意先 ${to.code} ${to.name} にしました` });
  }

  // 4. 施工場所
  let sites = 0;
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  for (const s of plan.sites) {
    const o = orders.get(s.orderId);
    if (!o || (o.siteAddress ?? "") !== s.before) continue;
    o.siteAddress = s.after;
    o.updatedAt = opts.now;
    sites++;
  }

  // 5. 登録項目・事業名
  let types = 0;
  for (const id of plan.types) {
    const c = live.get(id);
    if (!c || c.type === "corporate") continue;
    c.type = "corporate";
    c.updatedAt = opts.now;
    types++;
    opts.audit({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: "種別を個人から法人・施設に修正 (名前に法人格が書かれているため)", storeId: c.storeId, changes: [{ field: "type", before: "individual", after: "corporate" }] });
  }
  for (const f of plan.fields) {
    const c = live.get(f.id) as unknown as Record<string, unknown> & Customer;
    if (!c) continue;
    const changes = Object.entries(f.set).map(([field, after]) => ({ field, before: c[field] ?? null, after }));
    Object.assign(c, f.set);
    c.updatedAt = opts.now;
    opts.audit({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `登録項目を修正 (${f.reason})`, storeId: c.storeId, changes });
  }
  for (const b of plan.brands) {
    const c = live.get(b.id);
    if (!c) continue;
    const old = c.tags.filter((t) => t.startsWith(BRAND_TAG));
    const name = b.tag.slice(BRAND_TAG.length).split("/")[0];
    c.tags = [...c.tags.filter((t) => !(t.startsWith(BRAND_TAG) && t.slice(BRAND_TAG.length).split("/")[0] === name)), b.tag];
    c.updatedAt = opts.now;
    opts.audit({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `請求書に明記する事業名「${name}」を登録`, storeId: c.storeId, changes: [{ field: "brands", before: old.join(", ") || null, after: c.tags.filter((t) => t.startsWith(BRAND_TAG)).join(", ") }] });
  }

  // 6. お客様が確かめた売上の訂正: 二重登録の取り消し (記録は残す = 削除済み・取消。予定などは残す受注へ)・売上の店舗
  let cancelled = 0;
  for (const d of plan.duplicates) {
    const r = orders.get(d.removeId);
    const k = orders.get(d.keepId);
    if (!r || !k || r.deleted) continue;
    const moved = repoint(db, new Map([[r.id, k.id]]), "orders");
    const prev = r.status;
    r.deleted = { at: opts.now, by: opts.userId, reason: d.reason.slice(0, 200), prevStatus: prev, caseId: r.id };
    r.status = "cancelled";
    r.updatedAt = opts.now;
    r.progressNotes.push({ id: opts.newId("pn"), at: opts.now, userId: opts.userId, kind: "change", body: `${k.number} と同じ売上の二重登録のため取り消しました (${d.reason})` });
    k.progressNotes.push({ id: opts.newId("pn"), at: opts.now, userId: opts.userId, kind: "change", body: `同じ売上の二重登録 ${r.number} を取り消しました${moved ? `。${r.number} の予定などをこの受注に移しました` : ""} (${d.reason})` });
    k.updatedAt = opts.now;
    cancelled++;
    opts.audit({
      action: "delete",
      entity: "order",
      entityId: r.id,
      entityLabel: r.number,
      summary: `二重登録の取り消し: ${k.number} と同じ売上 (売上日 ${r.salesDate ?? "-"}・${r.total.toLocaleString("ja-JP")} 円)${moved ? `。予定など ${moved} 件は ${k.number} に移しました` : ""} (${d.reason})`,
      storeId: r.storeId,
      changes: [{ field: "status", before: prev, after: "削除済み" }, { field: "mergeInto", before: null, after: k.id }],
    });
  }
  const storeName = (id: string) => db.stores.find((x) => x.id === id)?.name ?? id;
  let storeFixes = 0;
  for (const x of plan.stores) {
    const o = orders.get(x.orderId);
    if (!o || o.storeId !== x.from) continue;
    o.storeId = x.to;
    o.updatedAt = opts.now;
    let events = 0;
    for (const e of db.schedule) {
      if (e.orderId !== o.id || e.storeId !== x.from) continue;
      e.storeId = x.to;
      e.updatedAt = opts.now;
      events++;
    }
    o.progressNotes.push({ id: opts.newId("pn"), at: opts.now, userId: opts.userId, kind: "change", body: `売上の店舗を ${storeName(x.from)} から ${storeName(x.to)} に訂正しました (${x.reason})` });
    storeFixes++;
    opts.audit({
      action: "update",
      entity: "order",
      entityId: o.id,
      entityLabel: o.number,
      summary: `売上の店舗を ${storeName(x.from)} から ${storeName(x.to)} に訂正${events ? ` (予定 ${events} 件も)` : ""} (${x.reason})`,
      storeId: x.to,
      changes: [{ field: "storeId", before: x.from, after: x.to }],
    });
  }

  // 変更履歴: 受注 (付け替え・施工場所・金額)・まとめて消した伝票の受注・統合した顧客
  const kindOf = (c: Customer | undefined) => (c && !isCompany(c) ? "お客様" : "法人");
  let movedOrders = 0;
  let totals = 0;
  for (const o of db.orders) {
    const old = before.get(o.id);
    if (!old || (old.customerId === o.customerId && old.site === (o.siteAddress ?? "") && old.total === o.total)) continue;
    const from = oldCustomers.get(old.customerId);
    const to = live.get(o.customerId);
    const amountsChanged = JSON.stringify(old.amounts ?? null) !== JSON.stringify(o.amounts ?? null);
    const changes = [
      ...(old.customerId !== o.customerId ? [{ field: "customerId", before: old.customerId, after: o.customerId }] : []),
      ...(old.site !== (o.siteAddress ?? "") ? [{ field: "siteAddress", before: old.site || null, after: o.siteAddress || null }] : []),
      ...(old.total !== o.total ? [{ field: "total", before: old.total, after: o.total }] : []),
      ...(old.total !== o.total && amountsChanged ? [{ field: "amounts", before: old.amounts ?? null, after: o.amounts ?? null }] : []),
    ];
    if (old.customerId !== o.customerId) movedOrders++;
    if (old.total !== o.total) totals++;
    const parts = [
      ...(old.customerId !== o.customerId ? [`${kindOf(to)}の重複の統合: お客様を ${from?.code ?? ""} ${from?.name ?? ""} から ${to?.code ?? ""} ${to?.name ?? ""} に付け替え`] : []),
      ...(old.total !== o.total ? [`同じ売上の 2 件を 1 件にまとめ、金額をお客様が確かめた ${o.total.toLocaleString("ja-JP")} 円に訂正 (前は ${old.total.toLocaleString("ja-JP")} 円)`] : []),
    ];
    opts.audit({
      action: "update",
      entity: "order",
      entityId: o.id,
      entityLabel: o.number,
      summary: parts.join("。") || "施工場所に伝票の現場の名前・住所を入れました",
      storeId: o.storeId,
      changes,
    });
  }
  let duplicateAmount = 0;
  for (const [id, into] of removedInto) {
    const old = before.get(id);
    const main = orders.get(into);
    duplicateAmount += old?.total ?? 0;
    opts.audit({
      action: "delete",
      entity: "order",
      entityId: id,
      entityLabel: old?.number ?? id,
      summary: `同じ売上が売上台帳と販売管理ソフトの伝票の 2 件になっていたため、${main?.number ?? into} にまとめました (売上日 ${old?.salesDate ?? "-"}・${(old?.total ?? 0).toLocaleString("ja-JP")} 円。伝票の明細・施工場所・施工担当は ${main?.number ?? into} に移しました)`,
      storeId: main?.storeId,
      changes: [{ field: "mergeInto", before: null, after: into }, { field: "deletedRecord", before: { number: old?.number, customerId: old?.customerId, total: old?.total, salesDate: old?.salesDate, siteAddress: old?.site }, after: null }],
    });
  }
  // 統合の統合 (A → B → C) は最後のお客様へ
  const finalOf = (id: string) => {
    let cur = id;
    for (let i = 0; i < 10 && mergedInto.has(cur); i++) cur = mergedInto.get(cur)!;
    return cur;
  };
  const received = new Map<string, string[]>();
  for (const id of mergedInto.keys()) {
    const old = oldCustomers.get(id)!;
    const toId = finalOf(id);
    const to = live.get(toId);
    const row = plan.merges.find((m) => m.fromId === id);
    (received.get(toId) ?? received.set(toId, []).get(toId)!).push(`${old.code} ${old.name}`);
    opts.audit({
      action: "delete",
      entity: "customer",
      entityId: id,
      entityLabel: `${old.code} ${old.name}`,
      summary: `${kindOf(to)}の重複の統合: すべての記録を ${to?.code ?? ""} ${to?.name ?? ""} に移して削除${row ? ` (${row.reason})` : " (同じ売上が両方の顧客にあるため)"}`,
      storeId: old.storeId,
      changes: [{ field: "mergeInto", before: null, after: toId }, { field: "deletedRecord", before: customerSnapshot(old), after: null }],
    });
  }
  for (const [toId, list] of received) {
    const to = live.get(toId);
    if (!to) continue;
    opts.audit({
      action: "update",
      entity: "customer",
      entityId: to.id,
      entityLabel: `${to.code} ${to.name}`,
      summary: `${kindOf(to)}の重複の統合: ${list.length} 件の顧客 (${list.slice(0, 8).join("、")}${list.length > 8 ? ` ほか ${list.length - 8} 件` : ""}) をこのお客様にまとめました`,
      storeId: to.storeId,
      changes: [{ field: "mergedFrom", before: null, after: list.join("、") }],
    });
  }
  const result: CorporateMergeResult = { duplicateOrders: removedInto.size, duplicateAmount, movedOrders, mergedCustomers: mergedInto.size, targets: received.size, sites, types, fields: plan.fields.length, brands: plan.brands.length, totals, cancelled, stores: storeFixes };
  opts.audit({
    action: "import",
    entity: "data",
    entityId: "corporate-merge",
    entityLabel: "法人の顧客の重複の統合",
    summary: `法人の顧客の重複を統合: ${result.mergedCustomers} 件の顧客を ${result.targets} 社にまとめ、受注 ${result.movedOrders} 件のお客様を付け替え。同じ売上が 2 件になっていた ${result.duplicateOrders} 件 (${result.duplicateAmount.toLocaleString("ja-JP")} 円) を 1 件に。施工場所 ${result.sites} 件・種別 ${result.types} 件・登録項目 ${result.fields} 件を修正${result.totals || result.cancelled || result.stores ? `。お客様の確認で 金額 ${result.totals} 件・二重登録の取り消し ${result.cancelled} 件・売上の店舗 ${result.stores} 件を訂正` : ""}`,
  });
  return result;
}

/** 計画の一覧 (CSV。お客様に確かめていただく) */
export function corporateMergeCsv(db: Database, plan: CorporateMergePlan): string {
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const c = new Map(db.customers.map((x) => [x.id, x]));
  const o = new Map(db.orders.map((x) => [x.id, x]));
  const rows: unknown[][] = [["区分", "統合・修正する顧客", "今の住所・地区", "統合先・修正後", "受注番号 (残る売上)", "まとめる伝票の受注", "売上日", "金額 (残る)", "金額 (まとめる)", "現場", "根拠"]];
  const label = (id: string) => `${c.get(id)?.code ?? ""} ${c.get(id)?.name ?? ""}`.trim();
  for (const m of plan.relink.moves) rows.push(["受注の付け替え", label(m.fromId), c.get(m.fromId)?.address || c.get(m.fromId)?.area, label(m.toId), m.orderNumber, "", m.salesDate, m.total, "", o.get(m.orderId)?.siteAddress, `伝票№${m.slipNos.join("・")} の得意先`]);
  for (const p of [...plan.pairs, ...plan.confirmed, ...plan.merges.flatMap((m) => m.pairs)]) {
    const l = p.ledgerIds.map((x) => o.get(x)!);
    const s = p.slipOrderIds.map((x) => o.get(x)!);
    rows.push(["同じ売上を 1 件に", label(l[0].customerId), c.get(l[0].customerId)?.address || c.get(l[0].customerId)?.area, label(s[0].customerId), l.map((x) => x.number).join(" "), s.map((x) => x.number).join(" "), l[0].salesDate, p.total ?? p.ledgerTotal, p.slipTotal, uniq(s.map((x) => x.siteAddress)).join("・"), p.total !== undefined ? `${p.reason} (正しい金額 ${p.total}。台帳は ${p.ledgerTotal})` : p.reason]);
  }
  for (const d of plan.duplicates) {
    const r = o.get(d.removeId)!;
    const k = o.get(d.keepId)!;
    rows.push(["二重登録の取り消し", label(r.customerId), c.get(r.customerId)?.address, label(k.customerId), k.number, r.number, r.salesDate, k.total, r.total, r.siteAddress, d.reason]);
  }
  for (const x of plan.stores) {
    const r = o.get(x.orderId)!;
    const name = (id: string) => db.stores.find((s) => s.id === id)?.name ?? id;
    rows.push(["売上の店舗", label(r.customerId), c.get(r.customerId)?.address, `${name(x.from)} → ${name(x.to)}`, r.number, "", r.salesDate, r.total, "", r.siteAddress, x.reason]);
  }
  for (const m of plan.merges) rows.push(["顧客の統合", label(m.fromId), c.get(m.fromId)?.address || c.get(m.fromId)?.area, label(m.toId), "", "", "", "", "", m.site ?? "", m.reason]);
  for (const s of plan.sites) rows.push(["施工場所", label(o.get(s.orderId)!.customerId), s.before, s.after, o.get(s.orderId)!.number, "", o.get(s.orderId)!.salesDate, o.get(s.orderId)!.total, "", s.after, "伝票の施工場所"]);
  for (const id of plan.types) rows.push(["種別", label(id), c.get(id)?.address, "法人・施設", "", "", "", "", "", "", "名前に法人格"]);
  for (const f of plan.fields) rows.push(["登録項目", label(f.id), c.get(f.id)?.address, Object.entries(f.set).map(([k, v]) => `${k} = ${v || "(空)"}`).join(" / "), "", "", "", "", "", "", f.reason]);
  for (const b of plan.brands) rows.push(["事業名", label(b.id), "", b.tag, "", "", "", "", "", "", "請求書に明記"]);
  for (const x of plan.left) rows.push(["そのまま (要確認)", "", "", "", x.ledger, x.slip, "", "", "", "", x.reason]);
  return `﻿${rows.map((r) => r.map(esc).join(",")).join("\r\n")}\r\n`;
}
