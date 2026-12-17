import type { Database, PurchaseAccountSplit, PurchaseInvoice, StoreId, SupplierBillRow } from "@/lib/db/types";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { readPlan, readVendors } from "@/lib/promo-plan/model";
import { nameScore } from "./inbox";
import { apportion, itemFromPo, storeOfAddressee, storeOfName, type SuggestItem } from "./learn";
import { accountOfWords, followsNeighbor, lineMemoryKey, readAccountWords, readLineMemory } from "./account-words";

/**
 * 請求書の明細ごとの店舗・科目の振り分け (請求書の受信箱。お客様のご要望 2026-12-17「■2」)
 * ------------------------------------------------------------
 * 1 枚の請求書に複数の店舗・科目の仕入が混ざるため、明細ごとに店舗と科目を決め、「店舗 × 科目」の内訳 (請求金額を明細の金額の割合で分けた額) を作る。
 * 明細ごとの決め方 (上が先):
 *   店舗 = 人が選んだ店舗 → 明細に書かれた店舗名 → 明細の当社の発注番号 (発注書の案件の店舗) → 前に人が選んだ店舗 (仕入先 × 品名) → 以前の同じ品名の店舗
 *          → 仕入先の振り分けの行 (買掛一覧の「店舗 × 科目」) で 1 つに決まる店舗 → 請求書の宛名の店舗 (行の中にあれば) → 前回までいつも同じ店舗
 *   科目 = 人が選んだ科目 → 発注番号・区分の科目 → 前に人が選んだ科目 → 以前の同じ品名の科目 → 品名の言葉 (対応表。仕入先の行があればその中の科目)
 *          → 仕入先の行で 1 つに決まる科目 → 前回までいつも同じ科目
 *   送料・手数料・値引きの行は、同じ請求書の前 (なければ後) の明細と同じ店舗・科目
 * チラシの印刷・ポスティングの業者 (年間チラシ計画の業者と同じ名前の仕入先) で、明細から店舗が分からない広告宣伝費は、
 *   年間チラシ計画のその期間の配布の行 (按分 = 本部按分 / 店舗別 = その店舗) の部数の割合で分ける。1 つの行き先に決まらなければ「推定」(人が確かめる)
 * 決まらない明細は undecided (人がその明細の店舗・科目だけを選ぶ)
 */

export interface AllocLine {
  index: number;
  name: string;
  amount: number;
  storeId?: StoreId;
  account?: string;
  storeWhy?: string;
  accountWhy?: string;
  decided: boolean;
}

export interface PlanShare {
  storeId: StoreId;
  copies: number;
  label: string;
}

export interface BillAllocation {
  lines: AllocLine[];
  /** 内訳 (complete のときだけ。合計 = 請求金額) */
  splits: PurchaseAccountSplit[];
  /** 一番大きい内訳の店舗・科目 (決まっていなければ空) */
  storeId?: StoreId;
  account?: string;
  complete: boolean;
  /** 店舗・科目の決まらない明細の番号 */
  undecided: number[];
  /** 年間チラシ計画の部数から分けた推定 (人が確かめる) */
  estimated?: { shares: PlanShare[] };
  /** 金額の問題 (値引きの行だけの店舗・金額のない明細など) */
  problem?: string;
  /** 仕入先の振り分けの行 */
  rows: SupplierBillRow[];
  reason: string;
}

export interface AllocInput {
  supplierId?: string;
  items: (SuggestItem & { siteName?: string })[];
  amount?: number;
  addressee?: string;
  invoiceDate?: string;
  /** 人が選んだ明細の店舗・科目 (明細の番号 → 値) */
  overrides?: Record<string, { storeId?: string; account?: string }>;
}

type AllocDb = Pick<Database, "purchases" | "stores" | "suppliers" | "settings"> & Partial<Pick<Database, "purchaseOrders" | "orders" | "customers" | "materials">>;

const AD_RE = /広告|宣伝|販促|販売促進/;
const itemKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s　()（）・\-‐ー]/g, "").slice(0, 40);
const lineAmount = (i: SuggestItem) => i.amount ?? (i.qty !== undefined && i.unitPrice !== undefined ? Math.round(i.qty * i.unitPrice) : 0);
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

/** 仕入先の振り分けの行 (店舗・科目の正しいものだけ) */
export function supplierBillRows(db: Pick<Database, "suppliers" | "stores">, supplierId: string | undefined): SupplierBillRow[] {
  const s = supplierId ? db.suppliers.find((x) => x.id === supplierId) : undefined;
  const ids = new Set(db.stores.map((x) => x.id));
  return (s?.payProfile?.billRows ?? []).filter((r) => r && ids.has(r.storeId) && typeof r.account === "string" && r.account);
}

/** 材料マスタ (畳表・畳縁・畳床など) の名前 → 畳材料 (明細の品名に材料の名前があれば畳材料。2 文字以上の名前・「・」で区切った名前) */
function materialKeys(db: AllocDb): { key: string; name: string }[] {
  const out: { key: string; name: string }[] = [];
  for (const m of db.materials ?? []) {
    if (!m.active || m.deletedAt || !["omote", "chem_omote", "heri", "doko"].includes(m.kind)) continue;
    for (const part of m.name.replace(/[(（][^)）]*[)）]/g, " ").split(/[・/／、,\s]+/)) {
      const key = part.normalize("NFKC").toLowerCase().replace(/[\s　]/g, "");
      if (key.length >= 2 && !/^\d+$/.test(key) && !out.some((x) => x.key === key)) out.push({ key, name: part.trim() });
    }
  }
  return out.sort((a, b) => b.key.length - a.key.length);
}

/** 明細の現場名 (「松井様邸」「中林邸」) → 案件の店舗 (お客様の名字が同じ受注が、請求日の 180 日前〜15 日後に 1 つの店舗だけにあるとき) */
export function storeOfSite(db: AllocDb, siteName: string | undefined, invoiceDate: string | undefined): StoreId | undefined {
  const site = (siteName ?? "").normalize("NFKC").replace(/[\s　]/g, "").replace(/(様邸|様宅|邸|様|宅|さん|殿)$/, "");
  if (site.length < 2 || !db.orders?.length || !db.customers?.length) return undefined;
  const ref = invoiceDate ? Date.parse(`${invoiceDate}T00:00:00Z`) : Date.now();
  const custIds = new Set(db.customers.filter((c) => c.name.normalize("NFKC").replace(/[\s　]/g, "").startsWith(site)).map((c) => c.id));
  if (!custIds.size) return undefined;
  const stores = new Set<string>();
  for (const o of db.orders) {
    if (!custIds.has(o.customerId) || o.status === "cancelled" || (o as { deleted?: unknown }).deleted) continue;
    const day = Date.parse(`${(o.salesDate ?? o.contractDate ?? o.createdAt ?? "").slice(0, 10)}T00:00:00Z`);
    if (!Number.isFinite(day) || day < ref - 180 * 86400000 || day > ref + 15 * 86400000) continue;
    stores.add(o.storeId);
  }
  return stores.size === 1 ? [...stores][0] : undefined;
}

/** 内訳の店舗の呼び名 (本部の広告宣伝費は「本部按分」) */
export function splitStoreLabel(db: Pick<Database, "stores">, storeId: StoreId, account?: string, alloc?: boolean): string {
  const st = db.stores.find((s) => s.id === storeId);
  if (st?.kind === "hq" && (alloc || AD_RE.test(account ?? ""))) return "本部按分";
  return st?.shortName || st?.name || storeId;
}

/**
 * 年間チラシ計画の配布の行 (この仕入先 = チラシの業者、請求日までの期間)。行き先は 按分 = 本部 / 店舗別 = その店舗。
 * 期間 = 前回の請求日の翌日〜今回の請求日 (前回がなければ 45 日前から)
 */
export function planShares(db: AllocDb, supplierId: string | undefined, invoiceDate: string | undefined): PlanShare[] | undefined {
  if (!supplierId || !invoiceDate) return undefined;
  const sup = db.suppliers.find((s) => s.id === supplierId);
  if (!sup) return undefined;
  const vendor = readVendors(db).find((v) => nameScore(v.name, sup.name) >= 0.8);
  if (!vendor) return undefined;
  const prev = (db.purchases as PurchaseInvoice[]).filter((p) => p.supplierId === supplierId && p.status !== "rejected" && !isOpeningPurchase(p) && p.invoiceDate < invoiceDate).map((p) => p.invoiceDate).sort().pop();
  const from = prev ?? new Date(Date.parse(`${invoiceDate}T00:00:00Z`) - 45 * 86400000).toISOString().slice(0, 10);
  const y = Number(invoiceDate.slice(0, 4));
  const hq = db.stores.find((s) => s.kind === "hq")?.id ?? "hq";
  const out = new Map<string, PlanShare>();
  for (const fy of [y - 1, y]) {
    for (const l of readPlan(db, fy).lines) {
      if (l.vendorId !== vendor.id || !(l.date > from && l.date <= invoiceDate) || !(l.copies > 0)) continue;
      const storeId = l.alloc === "store" ? l.storeId : hq;
      const label = l.alloc === "store" ? db.stores.find((s) => s.id === l.storeId)?.shortName ?? l.storeId : "本部按分";
      const cur = out.get(storeId) ?? { storeId, copies: 0, label };
      cur.copies += l.copies;
      out.set(storeId, cur);
    }
  }
  return out.size ? [...out.values()] : undefined;
}

export function allocateBill(db: AllocDb, input: AllocInput): BillAllocation {
  const supplierId = input.supplierId;
  const rows = supplierBillRows(db, supplierId);
  const rowAccounts = uniq(rows.map((r) => r.account));
  const past = supplierId ? (db.purchases as PurchaseInvoice[]).filter((p) => p.supplierId === supplierId && p.status !== "rejected" && !isOpeningPurchase(p)).sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate)) : [];
  const memory = new Map<string, { storeId: StoreId; account: string }>();
  for (const p of [...past].reverse()) {
    if (p.splits && p.splits.length > 1) continue;
    for (const it of p.items ?? []) memory.set(itemKey(it.name), { storeId: p.splits?.[0]?.storeId ?? p.storeId, account: p.splits?.[0]?.account ?? p.account ?? "仕入高" });
  }
  const lineMem = readLineMemory(db);
  const words = readAccountWords(db);
  // 前回までいつも同じ店舗・科目 (内訳に分けていない仕入請求書が 1 通以上で、すべて同じ)
  const single = past.filter((p) => !(p.splits && p.splits.length > 1));
  const pastStores = uniq(single.map((p) => p.splits?.[0]?.storeId ?? p.storeId));
  const pastAccounts = uniq(single.map((p) => p.splits?.[0]?.account ?? p.account ?? "仕入高"));
  const steady = single.length > 0 && single.length === past.length;
  const addresseeStore = storeOfAddressee(db.stores, input.addressee);
  const items = input.items.length ? input.items : [{ name: "(請求書の合計)", amount: input.amount }];
  const mats = materialKeys(db);
  // チラシの業者 (年間チラシ計画の業者と同じ名前の仕入先): 科目は広告宣伝費
  const supName = supplierId ? db.suppliers.find((s) => s.id === supplierId)?.name : undefined;
  const promoVendor = supName ? readVendors(db).some((v) => nameScore(v.name, supName) >= 0.8) : false;
  const allowed = (a: string) => !rowAccounts.length || rowAccounts.includes(a);

  const lines: AllocLine[] = items.map((it, index) => {
    const ov = input.overrides?.[String(index)];
    const po = supplierId ? itemFromPo(db, supplierId, it) : {};
    const mem = supplierId ? lineMem[lineMemoryKey(supplierId, it.name)] : undefined;
    const old = memory.get(itemKey(it.name));
    let storeId: StoreId | undefined;
    let storeWhy: string | undefined;
    let account: string | undefined;
    let accountWhy: string | undefined;
    const setStore = (v: string | undefined, why: string) => {
      if (!storeId && v && db.stores.some((s) => s.id === v)) [storeId, storeWhy] = [v, why];
    };
    const setAccount = (v: string | undefined, why: string) => {
      if (!account && v) [account, accountWhy] = [v, why];
    };
    setStore(ov?.storeId, "選択");
    setStore(storeOfName(db.stores, it.storeName), "明細の店舗名");
    setStore(po.storeId, `発注番号${po.po ? ` ${po.po}` : ""}`);
    if (!storeId && it.siteName) setStore(storeOfSite(db, it.siteName, input.invoiceDate), `現場「${it.siteName.slice(0, 12)}」の案件`);
    setStore(mem?.storeId, "前に選んだ店舗");
    setStore(old?.storeId, "以前の同じ品名");
    setAccount(ov?.account, "選択");
    setAccount(po.account, po.po ? `発注番号 ${po.po}` : "明細の区分");
    setAccount(mem?.account, "前に選んだ科目");
    setAccount(old?.account, "以前の同じ品名");
    if (!account && !followsNeighbor(it.name)) {
      const w = accountOfWords(words, `${it.name} ${(it as { spec?: string }).spec ?? ""}`, rowAccounts);
      if (w) setAccount(w.account, `品名「${w.word}」`);
    }
    if (!account && !followsNeighbor(it.name) && allowed("畳材料")) {
      const n = `${it.name} ${(it as { spec?: string }).spec ?? ""}`.normalize("NFKC").toLowerCase().replace(/[\s　]/g, "");
      const m = mats.find((x) => n.includes(x.key));
      if (m) setAccount("畳材料", `材料マスタ「${m.name}」`);
    }
    if (!account && promoVendor && allowed("広告宣伝費")) setAccount("広告宣伝費", "チラシの業者");
    if (rows.length) {
      if (!account) {
        const a = uniq(rows.filter((r) => !storeId || r.storeId === storeId).map((r) => r.account));
        if (a.length === 1) setAccount(a[0], "仕入先の振り分け");
      }
      if (!storeId) {
        const s = uniq(rows.filter((r) => !account || r.account === account).map((r) => r.storeId));
        if (s.length === 1) setStore(s[0], "仕入先の振り分け");
        else if (addresseeStore && s.includes(addresseeStore)) setStore(addresseeStore, "宛名の店舗");
      }
      if (!account && storeId) {
        const a = uniq(rows.filter((r) => r.storeId === storeId).map((r) => r.account));
        if (a.length === 1) setAccount(a[0], "仕入先の振り分け");
      }
      // 同じ店舗に科目が 2 つ以上: 買掛一覧の仕入の 75% 以上を占める科目 (主な科目) にする (送料・手数料の行は前の明細に合わせるので除く)
      if (!account && !followsNeighbor(it.name)) {
        const cand = rows.filter((r) => !storeId || r.storeId === storeId);
        const sum = cand.reduce((x, r) => x + (r.share ?? 0), 0);
        const byAcc = new Map<string, number>();
        for (const r of cand) byAcc.set(r.account, (byAcc.get(r.account) ?? 0) + (r.share ?? 0));
        const top = [...byAcc.entries()].sort((x, y) => y[1] - x[1])[0];
        if (top && sum > 0 && top[1] / sum >= 0.75) setAccount(top[0], `仕入先の主な科目 (買掛一覧の ${Math.round((top[1] / sum) * 100)}%)`);
      }
      if (!storeId && account) {
        const s2 = uniq(rows.filter((r) => r.account === account).map((r) => r.storeId));
        if (s2.length === 1) setStore(s2[0], "仕入先の振り分け");
        else if (addresseeStore && s2.includes(addresseeStore)) setStore(addresseeStore, "宛名の店舗");
      }
    } else {
      if (!storeId && addresseeStore) setStore(addresseeStore, "宛名の店舗");
      if (!storeId && steady && pastStores.length === 1) setStore(pastStores[0], "前回までと同じ店舗");
      if (!account && steady && pastAccounts.length === 1 && !followsNeighbor(it.name)) setAccount(pastAccounts[0], "前回までと同じ科目");
    }
    return { index, name: it.name, amount: lineAmount(it), storeId, account, storeWhy, accountWhy, decided: false };
  });

  // 送料・手数料・値引き: 同じ請求書の前 (なければ後) の明細に合わせる (同じ現場・店舗名の明細を優先)
  for (const l of lines) {
    if (!followsNeighbor(l.name) || (l.storeId && l.account)) continue;
    const it = items[l.index] as { siteName?: string; storeName?: string };
    const others = lines.filter((x) => x !== l && x.storeId && x.account && !followsNeighbor(x.name));
    const same = others.filter((x) => (it.siteName && (items[x.index] as { siteName?: string }).siteName === it.siteName) || (it.storeName && (items[x.index] as { storeName?: string }).storeName === it.storeName));
    const pick = (same.length ? same : others).filter((x) => x.index < l.index).pop() ?? (same.length ? same : others).find((x) => x.index > l.index);
    if (!pick) continue;
    if (!l.storeId) [l.storeId, l.storeWhy] = [pick.storeId, "前の明細と同じ"];
    if (!l.account) [l.account, l.accountWhy] = [pick.account, "前の明細と同じ"];
  }

  // チラシの業者の広告宣伝費: 明細から店舗が分からなければ、年間チラシ計画の配布の行で決める
  let estimated: BillAllocation["estimated"];
  const adOnly = lines.every((l) => (l.account ? AD_RE.test(l.account) : rowAccounts.length > 0 && rowAccounts.every((a) => AD_RE.test(a))));
  const explicitStore = lines.some((l) => l.storeWhy && /選択|明細の店舗名|発注番号/.test(l.storeWhy));
  const shares = adOnly && !explicitStore ? planShares(db, supplierId, input.invoiceDate) : undefined;
  if (shares) {
    const adAccount = lines.find((l) => l.account)?.account ?? rowAccounts[0] ?? "広告宣伝費";
    if (shares.length === 1) {
      for (const l of lines) {
        [l.storeId, l.storeWhy] = [shares[0].storeId, `年間チラシ計画 (${shares[0].label})`];
        if (!l.account) [l.account, l.accountWhy] = [adAccount, "年間チラシ計画"];
      }
    } else {
      estimated = { shares };
      for (const l of lines) {
        [l.storeId, l.storeWhy] = [undefined, `年間チラシ計画の部数で分ける (${shares.map((s) => `${s.label} ${s.copies.toLocaleString("ja-JP")} 部`).join("・")})`];
        if (!l.account) [l.account, l.accountWhy] = [adAccount, "年間チラシ計画"];
      }
    }
  }

  for (const l of lines) l.decided = Boolean((l.storeId || estimated) && l.account);
  const undecided = lines.filter((l) => !l.decided).map((l) => l.index);
  const total = input.amount;
  let splits: PurchaseAccountSplit[] = [];
  let problem: string | undefined;
  if (total === undefined || !(total > 0)) problem = "請求金額を読み取れていません";
  else if (!undecided.length) {
    if (estimated) {
      const account = lines[0].account!;
      const parts = apportion(total, estimated.shares.map((s) => s.copies));
      splits = estimated.shares.map((s, i) => ({ storeId: s.storeId, account, amount: parts[i] })).filter((s) => s.amount !== 0);
    } else {
      const group = new Map<string, number>();
      for (const l of lines) group.set(`${l.storeId}|${l.account}`, (group.get(`${l.storeId}|${l.account}`) ?? 0) + l.amount);
      const entries = [...group.entries()];
      if (entries.length === 1) splits = [{ storeId: entries[0][0].split("|")[0], account: entries[0][0].split("|").slice(1).join("|"), amount: total }];
      else if (entries.some(([, v]) => v <= 0)) problem = "値引き・調整の行の店舗・科目を確かめてください (その店舗・科目の金額がマイナスになります)";
      else {
        const parts = apportion(total, entries.map(([, v]) => v));
        splits = entries.map(([k], i) => ({ storeId: k.split("|")[0], account: k.split("|").slice(1).join("|"), amount: parts[i] })).filter((s) => s.amount !== 0);
      }
    }
    splits.sort((a, b) => b.amount - a.amount);
  }
  const complete = !undecided.length && !problem && splits.length > 0;
  const head = splits[0] ?? (() => {
    const d = lines.filter((l) => l.storeId && l.account).sort((a, b) => b.amount - a.amount)[0];
    return d ? { storeId: d.storeId!, account: d.account! } : undefined;
  })();
  const label = (s: { storeId: StoreId; account: string }) => `${splitStoreLabel(db, s.storeId, s.account, rows.find((r) => r.storeId === s.storeId && r.account === s.account)?.alloc)} ${s.account}`;
  const whys = uniq(lines.flatMap((l) => [l.storeWhy, l.accountWhy]).filter((w): w is string => Boolean(w) && w !== "選択").map((w) => w.replace(/「.*」/, "").replace(/ \(.*\)$/, "").replace(/ PO-.*$/, "")));
  const reason = complete
    ? `${splits.length > 1 ? `明細ごとに ${splits.map(label).join(" / ")} に分けました` : `${label(splits[0])}`}${estimated ? " (年間チラシ計画の部数の割合。確かめてください)" : ""}${whys.length ? ` (${whys.join("・")}から)` : ""}`
    : problem
      ? problem
      : `店舗・科目の決まらない明細が ${undecided.length} 行あります`;
  return { lines, splits, ...(head ? { storeId: head.storeId, account: head.account } : {}), complete, undecided, ...(estimated ? { estimated } : {}), ...(problem ? { problem } : {}), rows, reason };
}
