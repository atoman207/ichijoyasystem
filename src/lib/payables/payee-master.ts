import type { Supplier } from "@/lib/db/types";
import { toZenginText, type AccountType, type PayeeBank, type TransferSender } from "./zengin";

/**
 * 銀行の受取人マスタ (総合振込の振込先の一覧) の取込 (お客様の資料 2026-12-05「受取人マスタ・依頼人マスタ」)
 * ------------------------------------------------------------
 * 肥後銀行のインターネットバンキングの「受取人マスタデータ一覧」(PDF を pdftotext -layout で文字にしたもの) を読み、
 * 仕入先の振込先の口座 (payProfile.bank) に入れる。
 * - 1 件 = 3 行: ① 受取人カナ名称・金融機関 (コード + カナ)・預金種目・口座番号・振込指定区分・手数料区分・コード１・コード２・グループ指定 ② No. ③ 受取人漢字名称 (ないこともある)・支店 (コード + カナ)
 * - 仕入先との対応は名前で決める (コード１は買掛一覧の取引先コードと別の番号のため使わない):
 *   漢字名称 (株式会社などを外す) が仕入先の名前と同じ・どちらかが含む / カナ名称 (カ) ユ) などと「〇〇(エイ」(営業所) を外す) が仕入先の名前・読みの半角カナと同じ・3 文字以上で始まりが同じ
 *   人が選んだ対応 (map: カナ名称 → 取引先コードか仕入先の ID) が優先。1 つの仕入先に口座が 2 つ以上当たるときは決めない (要確認)
 * - 書き込むのは空の項目だけ: 口座 (bank)・振込手数料の負担 (feeBearer)・読み (kana)。手数料の額 (fee) と人が入れた値は変えない
 * - 銀行に登録された手数料区分は bankFeeBearer に残す (支払の管理 → 総合振込の「振込手数料の負担の確認」で、仕入先の負担と違うものを出す)
 * - 依頼人マスタ (振込元) は文字の読めない PDF のため、値を受け取って bulk_transfer_sender にする (senderFromInput)
 * このファイルは画面・API・テストから使う (サーバー専用の import をしない)。口座番号などの値はコードに書かない
 */

export interface PayeeRow {
  /** 一覧の何件目 (1 から) */
  no: number;
  /** 受取人カナ名称 (半角。銀行の登録のまま) */
  kana: string;
  /** 受取人漢字名称 (ないことがある) */
  kanji?: string;
  bankCode: string;
  bankName?: string;
  branchCode: string;
  branchName?: string;
  type: AccountType;
  number: string;
  /** 振込指定区分 (電信振込・文書振込) */
  kind?: string;
  feeBearer: "ours" | "theirs";
  code1?: string;
}

const TYPE: Record<string, AccountType> = { 普通預金: "1", 普通: "1", 当座預金: "2", 当座: "2", 貯蓄預金: "4", 貯蓄: "4" };

const REC = /^\s*(\S.*?)\s{2,}(\d{4})\s+(\S+)\s+(普通預金|当座預金|貯蓄預金|普通|当座|貯蓄)\s+(\d{6,8})\s+(\S*振込)\s+(当方負担|先方負担)(?:\s+(\d{10})\s+(\d{10}))?\s+(\d{8})?\s*$/;
const BRANCH = /^\s*(?:(\S.*?)\s{2,})?(\d{3})\s+(\S+)\s*$/;

/** 受取人マスタの文字 (pdftotext -layout) を読む */
export function readPayeeMaster(text: string): { rows: PayeeRow[]; problems: string[] } {
  const lines = (text ?? "").replace(/[‐-―−]/g, "-").split(/\r?\n/);
  const rows: PayeeRow[] = [];
  const problems: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(REC);
    if (!m) continue;
    let branch: RegExpMatchArray | null = null;
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      if (/^\s*\d+\s*$/.test(lines[j]) || REC.test(lines[j])) continue;
      branch = lines[j].match(BRANCH);
      if (branch) break;
    }
    const kana = m[1].trim();
    if (!branch) {
      problems.push(`${kana}: 支店の行が読めません`);
      continue;
    }
    rows.push({
      no: rows.length + 1,
      kana,
      kanji: branch[1]?.trim() || undefined,
      bankCode: m[2],
      bankName: m[3],
      branchCode: branch[2],
      branchName: branch[3],
      type: TYPE[m[4]] ?? "1",
      number: m[5].padStart(7, "0").slice(-7),
      kind: m[6],
      feeBearer: m[7] === "先方負担" ? "theirs" : "ours",
      code1: m[8] && Number(m[8]) ? String(Number(m[8])) : undefined,
    });
  }
  if (!rows.length) problems.push("受取人マスタの行が見つかりません (銀行の「受取人マスタデータ一覧」の PDF を選んでください)");
  return { rows, problems };
}

/** 法人の略号 (カ) ユ) など)・営業所 (〇〇(エイ)・株式会社などを外した半角カナ (空白なし) */
export function payeeKanaKey(kana: string): string {
  let s = toZenginText(kana).text;
  s = s
    .replace(/^\(?(?:ｶ|ﾕ|ｲ|ｼ|ｼﾔ|ｻﾞｲ|ﾄﾞｸ|ｺﾞ|ｶﾞｸ|ｼﾕｳ|ﾉｳ|ｷﾞﾖ|ﾒ|ｺﾞｳ|ｾｲ)\)\s*/, "")
    .replace(/\s*\((?:ｶ|ﾕ|ｶﾌﾞ|ﾕｳ)\)?$/, "")
    .replace(/\s+\S*\(ｴｲ\)?$/, "")
    .replace(/ｶﾌﾞｼｷｶﾞｲｼﾔ|ﾕｳｹﾞﾝｶﾞｲｼﾔ|ｺﾞｳﾄﾞｳｶﾞｲｼﾔ/g, "")
    .replace(/ﾀﾞｲﾋﾖｳｼﾔ.*$/, "");
  return s.replace(/[\s.]/g, "");
}

/** 漢字の名前の比べ方 (全角・半角・株式会社などのゆれを外す) */
export function payeeNameKey(name: string): string {
  return (name ?? "")
    .normalize("NFKC")
    .replace(/\(株\)|\(有\)|\(合\)|株式会社|有限会社|合同会社|㈱|㈲/g, "")
    .replace(/\([^)]*\)$/, "")
    .replace(/[\s　・.,\-−‐]/g, "")
    .toUpperCase();
}

/** 仕入先の名前・読みのカナのキー (カタカナ・ひらがな・英数字だけの名前。漢字の名前は読みがなければ空) */
function supplierKanaKeys(s: Pick<Supplier, "name" | "kana">): string[] {
  const out = new Set<string>();
  const add = (v: string | undefined) => {
    if (!v) return;
    const base = v.normalize("NFKC").replace(/\([^)]*\)/g, " ").replace(/株式会社|有限会社|\(株\)|\(有\)/g, "");
    const z = toZenginText(base);
    if (!z.bad.length) {
      const k = z.text.replace(/[\s.]/g, "");
      if (k.length >= 2) out.add(k);
    } else {
      // 先頭のカタカナ (3 文字以上。例「カセガワ内装」→ カセガワ)
      const head = base.match(/^[ァ-ヴー]{3,}/)?.[0];
      if (head) out.add(`^${toZenginText(head).text}`);
    }
  };
  add(s.kana);
  add(s.name);
  // かっこの中の別の名前 (例「イケヒコ(ピソコモド)」)
  for (const m of (s.name ?? "").normalize("NFKC").matchAll(/\(([^)]+)\)/g)) add(m[1]);
  return [...out];
}

/** カナの当たり方の強さ: 3 = 同じ / 2 = 始まりが同じ (3 文字以上) / 1 = 漢字の名前の先頭のカタカナ (「カセガワ内装」) / 0 = なし */
function kanaScore(key: string, payee: string): number {
  if (!payee) return 0;
  if (key.startsWith("^")) return payee.startsWith(key.slice(1)) ? 1 : 0;
  if (key === payee) return 3;
  return key.length >= 3 && payee.length >= 3 && (payee.startsWith(key) || key.startsWith(payee)) ? 2 : 0;
}

/** 漢字の名前の当たり方の強さ: 3 = 同じ / 2 = どちらかが含む / 0 = なし */
function nameScore(supplierName: string, kanji: string | undefined): number {
  if (!kanji) return 0;
  const a = payeeNameKey(supplierName);
  const b = payeeNameKey(kanji);
  if (!a || !b) return 0;
  if (a === b) return 3;
  return Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a)) ? 2 : 0;
}

export const OWN_ACCOUNT_KANA = "ｲﾁｼﾞﾖｳﾔ";

export interface PayeeSupplierPlan {
  supplierId: string;
  name: string;
  code?: string;
  /** fill = 口座を入れる / same = 登録済みと同じ / differs = 登録済みの口座と違う (変えない) / ambiguous = 口座が 2 つ以上 (決めない) / none = 見つからない */
  action: "fill" | "same" | "differs" | "ambiguous" | "none";
  payees: PayeeRow[];
  /** 銀行の登録の手数料区分 (口座が 1 つに決まったとき) */
  bankFeeBearer?: "ours" | "theirs";
  /** システムの振込手数料の負担 */
  feeBearer?: "ours" | "theirs";
  /** 空の項目に入れるもの */
  fills: string[];
  /** 人が選んだ対応で決めた */
  manual?: boolean;
}

export interface PayeeMasterPlan {
  rows: PayeeRow[];
  suppliers: PayeeSupplierPlan[];
  /** 仕入先に当たらなかった口座 (自社の口座を除く) */
  unmatched: PayeeRow[];
  own: number;
  problems: string[];
}

const sameBank = (a: PayeeBank | undefined, b: PayeeRow) =>
  Boolean(a) && a!.bankCode === b.bankCode && a!.branchCode === b.branchCode && a!.number.padStart(7, "0") === b.number && a!.type === b.type;

export function bankOfPayee(p: PayeeRow): PayeeBank {
  return { bankCode: p.bankCode, bankName: p.bankName, branchCode: p.branchCode, branchName: p.branchName, type: p.type, number: p.number, holder: p.kana };
}

/** カナ名称 (半角・全角どちらでも) の照合の印 */
export const payeeMapKey = (kana: string) => toZenginText(kana).text.replace(/\s+/g, "");

/**
 * 計画 (何も書かない)。map = カナ名称 → 取引先コードか仕入先の ID (人が選んだ対応。"-" = どの仕入先にも当てない)。
 * 対象は有効な仕入先 (支払方法が総合振込・都度振込・未設定)
 */
export function planPayeeMaster(suppliers: Supplier[], rows: PayeeRow[], map: Record<string, string> = {}): PayeeMasterPlan {
  const problems: string[] = [];
  const targets = suppliers.filter((s) => s.active !== false && (!s.payMethod || s.payMethod === "bulk_transfer" || s.payMethod === "transfer"));
  const byCode = new Map(targets.filter((s) => s.payProfile?.code).map((s) => [s.payProfile!.code!, s]));
  const byId = new Map(targets.map((s) => [s.id, s]));
  const manualKey = new Map(Object.entries(map).map(([k, v]) => [payeeMapKey(k), String(v).trim()]));
  const assigned = new Map<string, PayeeRow[]>();
  const manualOf = new Set<string>();
  const unmatched: PayeeRow[] = [];
  let own = 0;
  for (const p of rows) {
    const key = payeeKanaKey(p.kana);
    const forced = manualKey.get(payeeMapKey(p.kana));
    if (forced !== undefined) {
      if (forced === "-" || forced === "") {
        unmatched.push(p);
        continue;
      }
      const s = byCode.get(forced) ?? byId.get(forced);
      if (!s) {
        problems.push(`${p.kana}: 指定の取引先コード・仕入先「${forced}」が見つかりません`);
        unmatched.push(p);
        continue;
      }
      (assigned.get(s.id) ?? assigned.set(s.id, []).get(s.id)!).push(p);
      manualOf.add(s.id);
      continue;
    }
    if (key === OWN_ACCOUNT_KANA) {
      own++;
      continue;
    }
    // いちばん強く当たった仕入先が 1 つのときだけ (「インテリア ミキ」と「インテリア拓飾」の先頭のカタカナより、名前が同じほうを選ぶ)
    const scored = targets.map((s) => ({ s, score: Math.max(nameScore(s.name, p.kanji), ...supplierKanaKeys(s).map((k) => kanaScore(k, key)), 0) })).filter((x) => x.score > 0);
    const best = Math.max(0, ...scored.map((x) => x.score));
    const hits = scored.filter((x) => x.score === best).map((x) => x.s);
    if (hits.length === 1) (assigned.get(hits[0].id) ?? assigned.set(hits[0].id, []).get(hits[0].id)!).push(p);
    else unmatched.push(p);
  }
  const out: PayeeSupplierPlan[] = [];
  for (const s of targets) {
    const payees = assigned.get(s.id) ?? [];
    // 人が選んだ口座があれば、名前で当たった口座より優先
    const list = manualOf.has(s.id) ? payees.filter((p) => manualKey.has(payeeMapKey(p.kana))) : payees;
    const pp = s.payProfile ?? {};
    const base = { supplierId: s.id, name: s.name, code: pp.code, payees: list, feeBearer: pp.feeBearer, manual: manualOf.has(s.id) || undefined };
    if (!list.length) {
      if (s.payMethod === "bulk_transfer" && !pp.bank) out.push({ ...base, action: "none", fills: [] });
      continue;
    }
    if (list.length > 1) {
      out.push({ ...base, action: "ambiguous", fills: [] });
      continue;
    }
    const p = list[0];
    const fills: string[] = [];
    if (!pp.bank) fills.push("口座");
    if (!pp.feeBearer) fills.push("振込手数料の負担");
    // 人が選んだ対応は、口座の名義 (代表者のお名前など) が会社名と違うことがあるので、読みには入れない
    if (!s.kana && !manualOf.has(s.id)) fills.push("読み");
    const action = !pp.bank ? "fill" : sameBank(pp.bank, p) ? "same" : "differs";
    out.push({ ...base, action, bankFeeBearer: p.feeBearer, fills: action === "differs" ? fills.filter((f) => f !== "口座") : fills });
  }
  return { rows, suppliers: out, unmatched, own, problems };
}

/** 半角カナの名前を全角カタカナに (仕入先の読みの欄。法人の略号は外す) */
export function payeeKanaReading(kana: string): string {
  return payeeKanaKey(kana).normalize("NFKC").replace(/-/g, "ー");
}

/**
 * 計画どおりに書く (同じ db で計画し直したものを渡す)。空の項目だけ入れ、銀行の手数料区分は bankFeeBearer に残す。
 * 戻り値 = 変えた仕入先と、変えた項目
 */
export function applyPayeeMaster(suppliers: Supplier[], plan: PayeeMasterPlan, now: string): { supplier: Supplier; fills: string[]; before: Partial<Supplier["payProfile"]> & { kana?: string } }[] {
  const changed: { supplier: Supplier; fills: string[]; before: Partial<Supplier["payProfile"]> & { kana?: string } }[] = [];
  for (const sp of plan.suppliers) {
    if (sp.payees.length !== 1 || (sp.action !== "fill" && sp.action !== "same" && sp.action !== "differs")) continue;
    const s = suppliers.find((x) => x.id === sp.supplierId);
    if (!s) continue;
    const p = sp.payees[0];
    const pp = { ...(s.payProfile ?? {}) };
    const before = { bank: pp.bank, feeBearer: pp.feeBearer, bankFeeBearer: pp.bankFeeBearer, kana: s.kana };
    const fills: string[] = [];
    if (!pp.bank) {
      pp.bank = bankOfPayee(p);
      fills.push("口座");
    }
    if (!pp.feeBearer) {
      pp.feeBearer = p.feeBearer;
      fills.push("振込手数料の負担");
    }
    if (pp.bankFeeBearer !== p.feeBearer) {
      pp.bankFeeBearer = p.feeBearer;
      fills.push("銀行の登録の手数料区分");
    }
    if (!s.kana && !sp.manual) {
      const k = payeeKanaReading(p.kana);
      if (k) {
        s.kana = k;
        fills.push("読み");
      }
    }
    if (!fills.length) continue;
    s.payProfile = pp;
    s.updatedAt = now;
    changed.push({ supplier: s, fills, before });
  }
  return changed;
}

/** 振込手数料の負担の確認 (総合振込の仕入先): 未設定・銀行の登録と違う・口座が未登録 */
export interface FeeCheckRow {
  supplierId: string;
  name: string;
  code?: string;
  feeBearer?: "ours" | "theirs";
  bankFeeBearer?: "ours" | "theirs";
  reason: "unset" | "differs" | "no_bank";
}

export function feeChecks(suppliers: Supplier[]): FeeCheckRow[] {
  const out: FeeCheckRow[] = [];
  for (const s of suppliers) {
    if (s.active === false || s.payMethod !== "bulk_transfer") continue;
    const pp = s.payProfile ?? {};
    const base = { supplierId: s.id, name: s.name, code: pp.code, feeBearer: pp.feeBearer, bankFeeBearer: pp.bankFeeBearer };
    if (!pp.bank) out.push({ ...base, reason: "no_bank" });
    else if (!pp.feeBearer) out.push({ ...base, reason: "unset" });
    else if (pp.bankFeeBearer && pp.bankFeeBearer !== pp.feeBearer) out.push({ ...base, reason: "differs" });
  }
  const order = { differs: 0, unset: 1, no_bank: 2 } as const;
  return out.sort((a, b) => order[a.reason] - order[b.reason] || (Number(a.code) || 999) - (Number(b.code) || 999));
}

export const FEE_CHECK_LABEL: Record<FeeCheckRow["reason"], string> = {
  differs: "銀行の登録と違う",
  unset: "負担が未設定",
  no_bank: "振込先の口座が未登録",
};

/** 依頼人マスタの値 → 振込元の設定 (値の確かめは zengin.ts の senderProblems) */
export function senderFromInput(v: Partial<TransferSender> & { type?: string }, prev?: TransferSender): TransferSender {
  const t = String(v.type ?? prev?.type ?? "");
  return {
    clientCode: String(v.clientCode ?? prev?.clientCode ?? "").replace(/\D/g, ""),
    clientName: toZenginText(String(v.clientName ?? prev?.clientName ?? "")).text,
    bankCode: String(v.bankCode ?? prev?.bankCode ?? "").replace(/\D/g, ""),
    bankName: v.bankName !== undefined ? toZenginText(v.bankName).text || undefined : prev?.bankName,
    branchCode: String(v.branchCode ?? prev?.branchCode ?? "").replace(/\D/g, ""),
    branchName: v.branchName !== undefined ? toZenginText(v.branchName).text || undefined : prev?.branchName,
    type: t === "1" || t === "2" || t === "9" ? t : "",
    number: v.number !== undefined ? String(v.number).replace(/\D/g, "") || undefined : prev?.number,
    codeKind: (v.codeKind ?? prev?.codeKind) === "1" ? "1" : "0",
    newline: (v.newline ?? prev?.newline) === "none" ? "none" : "crlf",
  };
}
