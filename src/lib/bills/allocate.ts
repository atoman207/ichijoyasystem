import type { Database, PurchaseAccountSplit, PurchaseInvoice, StoreId, SupplierBillRow } from "@/lib/db/types";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { readVendors } from "@/lib/promo-plan/model";
import { AD_ACCOUNT_RE, HQ_SHARE_RE, isAdAccount, STORE_OWN_RE } from "@/lib/ad-account";
import { nameScore } from "./inbox";
import { apportion, itemFromPo, storeOfAddressee, storeOfName, supplierUsualAccount, type SuggestItem } from "./learn";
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
 * 広告宣伝費 (お客様のご指示 2026-12-18「■3」): 原則としてすべて本部按分 (本部 + 広告宣伝費。デザインも)。
 *   請求書の明細に「店舗独自」(独自・店舗負担) と書かれた明細だけ、その店舗の店舗独自経費 (店舗は明細の店舗名・明細の文の店舗名)。
 *   店舗名だけ書かれた明細 (配布エリアの店舗) は本部按分のまま。「独自」と書かれていても店舗が分からなければ人が選ぶ。
 *   明細の見出しの行 (金額のない「合志店 独自分」「本部按分」) は、次の見出しまでの明細に当てる。各店舗への按分の計算は税理士事務所が行うので、システムでは分けない
 *   (以前の「年間チラシ計画の部数で分ける」推定はやめた)。人が選んだ店舗は、明細の品名に店舗名があるときだけ次から覚えた店舗を使う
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

/** 本部の行を「本部按分」と呼ぶ科目 (広告宣伝費と販売促進費) */
const AD_RE = /広告|宣伝|販促|販売促進/;
export { isAdAccount, STORE_OWN_RE };

/** 明細の文の中の店舗 (本部以外。名前・略称のどれか 1 店舗だけが書かれているとき) */
export function storeInText(stores: Pick<Database["stores"][number], "id" | "name" | "shortName" | "kind">[], text: string | undefined): StoreId | undefined {
  const t = (text ?? "").normalize("NFKC").replace(/[\s　]/g, "");
  if (!t) return undefined;
  const hits = stores.filter((s) => s.kind !== "hq" && [s.name, s.shortName, (s.shortName || s.name).replace(/店$/, "")].some((n) => n && n.normalize("NFKC").replace(/[\s　]/g, "").length >= 2 && t.includes(n.normalize("NFKC").replace(/[\s　]/g, ""))));
  return hits.length === 1 ? hits[0].id : undefined;
}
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
  const usual = supplierId ? supplierUsualAccount(db.suppliers.find((s) => s.id === supplierId)) : undefined;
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
      const text = `${it.name} ${(it as { spec?: string }).spec ?? ""}`;
      // 仕入先の行にない科目は使わない。ただし広告宣伝費の言葉 (チラシ・ポスティング・デザインなど) は、行になくても使う (印刷会社の請求書のチラシ)
      const w = accountOfWords(words, text, rowAccounts) ?? (() => {
        const x = accountOfWords(words, text);
        return x && AD_ACCOUNT_RE.test(x.account) ? x : undefined;
      })();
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
    if (!account && !past.length && usual && !followsNeighbor(it.name)) setAccount(usual, "仕入先のいつもの勘定科目");
    return { index, name: it.name, amount: lineAmount(it), storeId, account, storeWhy, accountWhy, decided: false };
  });

  // 広告宣伝費: 原則すべて本部按分。明細に「店舗独自」と書かれた明細だけその店舗 (金額のない見出しの行は次の見出しまでの明細に当てる)
  const hqId = db.stores.find((s) => s.kind === "hq")?.id;
  let section: { own: boolean; storeId?: StoreId } | undefined;
  for (const l of lines) {
    const it = items[l.index] as { name: string; spec?: string; storeName?: string };
    const text = `${it.storeName ?? ""} ${it.name} ${it.spec ?? ""}`.normalize("NFKC");
    const own = STORE_OWN_RE.test(text);
    const shared = !own && HQ_SHARE_RE.test(text);
    const lineStore = own ? (storeOfName(db.stores, it.storeName) ?? storeInText(db.stores, text)) : undefined;
    if (!l.amount && (own || shared)) {
      section = own ? { own: true, storeId: lineStore } : { own: false };
      continue;
    }
    if (!hqId || !isAdAccount(l.account) || l.storeWhy === "選択" || followsNeighbor(l.name)) continue;
    const ctx = own ? { own: true, storeId: lineStore } : shared ? { own: false } : section;
    if (ctx?.own) {
      if (ctx.storeId && ctx.storeId !== hqId) [l.storeId, l.storeWhy] = [ctx.storeId, "明細の「店舗独自」"];
      else [l.storeId, l.storeWhy] = [undefined, "「店舗独自」と書かれていますが、どの店舗か分かりません"];
      continue;
    }
    // 前に人が店舗を選んだ同じ品名で、品名にその店舗名がある明細 (「合志店追加分 B4 チラシ」など) は、その店舗
    const mem = supplierId ? lineMem[lineMemoryKey(supplierId, it.name)] : undefined;
    if (mem && mem.storeId !== hqId && isAdAccount(mem.account) && storeInText(db.stores, it.name) === mem.storeId) {
      [l.storeId, l.storeWhy] = [mem.storeId, "前に選んだ店舗 (品名の店舗)"];
      continue;
    }
    [l.storeId, l.storeWhy] = [hqId, "広告宣伝費は本部按分"];
  }

  // 送料・手数料・値引き: 同じ請求書の前 (なければ後) の明細に合わせる (同じ現場・店舗名の明細を優先)。広告宣伝費の明細に付いた行は、その明細の店舗 (本部按分・店舗独自) に合わせる
  for (const l of lines) {
    if (!followsNeighbor(l.name) || l.storeWhy === "選択") continue;
    const it = items[l.index] as { siteName?: string; storeName?: string };
    const others = lines.filter((x) => x !== l && x.storeId && x.account && !followsNeighbor(x.name));
    const same = others.filter((x) => (it.siteName && (items[x.index] as { siteName?: string }).siteName === it.siteName) || (it.storeName && (items[x.index] as { storeName?: string }).storeName === it.storeName));
    const pick = (same.length ? same : others).filter((x) => x.index < l.index).pop() ?? (same.length ? same : others).find((x) => x.index > l.index);
    if (!pick) {
      if (hqId && isAdAccount(l.account)) [l.storeId, l.storeWhy] = [hqId, "広告宣伝費は本部按分"];
      continue;
    }
    const adPick = isAdAccount(pick.account) && (!l.account || isAdAccount(l.account));
    if (l.storeId && l.account && !adPick) continue;
    if (!l.storeId || adPick) [l.storeId, l.storeWhy] = [pick.storeId, "前の明細と同じ"];
    if (!l.account) [l.account, l.accountWhy] = [pick.account, "前の明細と同じ"];
  }

  // 金額のない行 (見出し・注記) は内訳に入らないので、店舗・科目が決まらなくても構わない
  for (const l of lines) l.decided = Boolean(l.storeId && l.account) || l.amount === 0;
  const undecided = lines.filter((l) => !l.decided).map((l) => l.index);
  const total = input.amount;
  let splits: PurchaseAccountSplit[] = [];
  let problem: string | undefined;
  if (total === undefined || !(total > 0)) problem = "請求金額を読み取れていません";
  else if (!undecided.length) {
    const group = new Map<string, number>();
    for (const l of lines.filter((x) => x.storeId && x.account && x.amount !== 0)) group.set(`${l.storeId}|${l.account}`, (group.get(`${l.storeId}|${l.account}`) ?? 0) + l.amount);
    const entries = [...group.entries()];
    if (!entries.length) problem = "明細の金額を読み取れていません";
    else if (entries.length === 1) splits = [{ storeId: entries[0][0].split("|")[0], account: entries[0][0].split("|").slice(1).join("|"), amount: total }];
    else if (entries.some(([, v]) => v <= 0)) problem = "値引き・調整の行の店舗・科目を確かめてください (その店舗・科目の金額がマイナスになります)";
    else {
      const parts = apportion(total, entries.map(([, v]) => v));
      splits = entries.map(([k], i) => ({ storeId: k.split("|")[0], account: k.split("|").slice(1).join("|"), amount: parts[i] })).filter((s) => s.amount !== 0);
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
    ? `${splits.length > 1 ? `明細ごとに ${splits.map(label).join(" / ")} に分けました` : `${label(splits[0])}`}${whys.length ? ` (${whys.join("・")}から)` : ""}`
    : problem
      ? problem
      : `店舗・科目の決まらない明細が ${undecided.length} 行あります`;
  return { lines, splits, ...(head ? { storeId: head.storeId, account: head.account } : {}), complete, undecided, ...(problem ? { problem } : {}), rows, reason };
}
