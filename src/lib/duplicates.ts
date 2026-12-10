import type { Customer, Database, StoreId } from "@/lib/db/types";
import { notesPhones } from "@/lib/customer-contacts";
import { companyInAddress, companyMatcher, hasLegalForm } from "@/lib/company-name";
import { toKatakana } from "@/lib/kana";
import { addressMatch } from "@/lib/customer-match";

/**
 * 既存顧客との重複確認
 * ------------------------------------------------------------
 * 登録しようとしている内容と、全店舗の既存顧客を照合する (他店舗で登録済みのお客様も見つけるため)。
 * 一畳屋の運用では住所がいちばんの目印 (同じ氏名・電話が別住所で登録されることがある)。
 * - high: 住所+氏名、住所+電話、電話のみ (住所の入力がない／同じ)、メール、氏名+郵便番号
 * - check: 住所のみ・同じ姓+地区、電話は一致するが住所が異なる (別住所の可能性)
 *   会社 (法人) は、会社名が同じ・登録済みの会社の名前を含むお名前 (「○○ハウス 現場の名前」)・会社の事業名・住所の欄に書かれた会社名
 *   (お客様のご要望 2026-12-03「■1」: 同じ会社を案件ごとに登録しない。src/lib/company-name.ts)。
 *   表記の違う同じ会社 (英字の「WOODSTYLE」とカタカナの「ウッドスタイル」) は読み (フリガナ。カタカナだけのお名前はお名前) が同じなら check
 *   (お客様のご連絡 2026-12-10「■13」。companyKanaKey)
 * - sameName (参考): 氏名だけが一致
 * high と check があるときは、確認のうえで登録する (顧客登録・問い合わせからの登録・CSV 取込)
 */

export interface DuplicateInput {
  name: string;
  kana?: string;
  phone?: string;
  email?: string;
  postalCode?: string;
  address?: string;
  /** ほかの連絡先 (夫・姉など) の電話番号 */
  otherPhones?: string[];
}

export interface DuplicateMatch {
  id: string;
  code: string;
  name: string;
  storeId: StoreId;
  area?: string;
  address?: string;
  reasons: string[];
  /**
   * 紐付けの候補に出す一致 (お客様のご要望 2026-12-04「■1」): 電話番号・メールアドレスの一致 / 番地まで同じ住所 / 会社名 (法人) の一致。
   * 名字・氏名・町名・地区だけの一致は false (候補に出さない = linkCandidates)
   */
  exact?: boolean;
}

export interface DuplicateResult {
  high: DuplicateMatch[];
  check: DuplicateMatch[];
  sameName: DuplicateMatch[];
  sameNameTotal: number;
}

const LIMIT = 10;

/** 全角英数・半角カナを揃え、空白を除く */
export function normText(s: string | undefined): string {
  return (s ?? "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();
}

/** 氏名: 敬称 (様・さん・殿) を除く */
export function normName(s: string | undefined): string {
  return normText(s).replace(/(様|さま|さん|殿)$/u, "");
}

/** 電話番号: 数字だけ (10 桁未満は照合しない) */
export function normPhone(s: string | undefined): string {
  const d = (s ?? "").normalize("NFKC").replace(/\D/g, "");
  return d.length >= 10 ? d : "";
}

/** 住所: 都道府県・丁目などをそろえて比較用にする */
export function normAddress(s: string | undefined): string {
  return normText(s)
    .replace(/[‐‑‒–—―ー−－]/g, "-")
    .replace(/^(熊本県)/u, "")
    .replace(/(丁目|番地|番|号)/gu, "-")
    .replace(/-+$/u, "");
}

/** 住所が同じ・一方が他方を含む (短い地区名だけの誤一致を避けるため 4 文字以上) */
export function addressesRelated(a: string | undefined, b: string | undefined): boolean {
  const x = normAddress(a);
  const y = normAddress(b);
  if (x.length < 4 || y.length < 4) return false;
  if (x === y || x.startsWith(y) || y.startsWith(x)) return true;
  // 長い方に短い方が含まれる (町名・番地の抜き出し)
  const [long, short] = x.length >= y.length ? [x, y] : [y, x];
  return short.length >= 6 && long.includes(short);
}

const KANA_ONLY = /^[ァ-ヺー・ヽヾ\s　]+$/u;
/** 会社の読み (フリガナ。なければカタカナだけのお名前) を比べる形: カタカナ・空白なし・法人格の読み (カブシキガイシャ など) を除く。4 文字未満は比べない */
export function companyKanaKey(name: string | undefined, kana: string | undefined): string {
  const pick = kana?.trim() ? kana : KANA_ONLY.test(toKatakana(name ?? "").trim()) ? name : "";
  const k = toKatakana(pick ?? "")
    .replace(/[\s　・]+/g, "")
    .replace(/(カブシキガイシャ|カブシキカイシャ|ユウゲンガイシャ|ユウゲンカイシャ|ゴウドウガイシャ|ゴウドウカイシャ|イッパンシャダンホウジン|シャカイフクシホウジン|イリョウホウジン|\(カ\)|\(ユ\)|\(ド\))/gu, "");
  return k.length >= 4 && /^[ァ-ヺーヽヾ]+$/u.test(k) ? k : "";
}

/** 氏名の最初の語 (姓)。空白がなければ全体 */
function surname(name: string): string {
  const first = (name ?? "").normalize("NFKC").trim().split(/[\s　]+/)[0] ?? "";
  return normName(first);
}

export function findDuplicateCustomers(db: Pick<Database, "customers">, input: DuplicateInput, excludeId?: string): DuplicateResult {
  const name = normName(input.name);
  const phone = normPhone(input.phone);
  // 入力された電話番号 (主 + ほかの連絡先) と、既存の顧客の電話番号 (主 + ほかの連絡先) のどれかが一致すれば候補にする
  const phones = new Set([phone, ...(input.otherPhones ?? []).map(normPhone)].filter(Boolean));
  const email = normText(input.email);
  const postal = (input.postalCode ?? "").replace(/\D/g, "");
  const address = normAddress(input.address);
  const sei = surname(input.name);
  const high: DuplicateMatch[] = [];
  const check: DuplicateMatch[] = [];
  const sameName: DuplicateMatch[] = [];
  let sameNameTotal = 0;
  // 住所だけでも照合する (電話・氏名がなくても候補を出す)
  if (!name && !phones.size && !email && address.length < 4) return { high, check, sameName, sameNameTotal };

  const companyByName = companyMatcher(input.name);
  const companyByAddress = companyInAddress(input.address);
  const kanaKey = companyKanaKey(input.name, input.kana);
  const inputCompany = hasLegalForm(input.name);

  for (const c of db.customers) {
    if (c.id === excludeId) continue;
    const reasons: string[] = [];
    const cName = normName(c.name);
    const sameFullName = Boolean(name) && cName === name;
    const cAddr = normAddress(c.address);
    const addrHit = addressesRelated(address, c.address) || (address.length >= 4 && c.area && normText(c.area).length >= 2 && address.includes(normText(c.area)));
    let phoneHit = false;
    let phoneReason = "";
    if (phones.size) {
      if (phones.has(normPhone(c.phone))) {
        phoneHit = true;
        phoneReason = "電話番号が一致";
      } else {
        const hit = (c.contacts ?? []).find((x) => phones.has(normPhone(x.phone)));
        if (hit) {
          phoneHit = true;
          phoneReason = `電話番号が一致 (${hit.relation}${hit.name ? ` ${hit.name}` : ""} の番号)`;
        } else if (notesPhones(c.notes).some((p) => phones.has(normPhone(p)))) {
          // 備考に書いた電話番号 (コンパスから移行した携帯など。お客様のご要望 2026-11-29「■1」)
          phoneHit = true;
          phoneReason = "電話番号が一致 (備考に書かれた番号)";
        }
      }
    }
    const emailHit = Boolean(email && email.includes("@") && normText(c.email) === email);
    if (emailHit) reasons.push("メールアドレスが一致");
    // 番地まで同じ住所 (町名・地区だけの一致は含めない)
    const addrExact = Boolean(input.address?.trim()) && addressMatch(input.address, c.address) === "exact";
    if (sameFullName && addrHit) reasons.push("氏名と住所が一致");
    else if (addrHit && sei && (cName === sei || sameFullName)) reasons.push(`同じ姓と住所が一致`);
    else if (addrHit && address.length >= 6 && (cAddr.length >= 6 || (c.area && normText(c.area).length >= 2))) {
      // 住所だけの一致は下の check へ (ここでは reasons に入れない)
    }
    const cPostal = (c.postalCode ?? "").replace(/\D/g, "");
    if (sameFullName && postal.length === 7 && cPostal === postal) reasons.push("氏名と郵便番号が一致");

    // 電話: 住所が同じ／未入力なら high。住所が明らかに違うなら check (別住所の同じ番号の可能性)
    if (phoneHit) {
      if (address.length >= 4 && cAddr.length >= 4 && !addressesRelated(address, c.address)) {
        check.push(view(c, [`${phoneReason} (住所は異なる — 別の住所の可能性。住所で確かめてください)`], true));
        continue;
      }
      reasons.push(addrHit ? "電話番号と住所が一致" : phoneReason);
    }

    if (reasons.length) {
      high.push(view(c, reasons, phoneHit || emailHit || addrExact));
      continue;
    }

    // 会社 (法人): 同じ会社名・登録済みの会社の名前や事業名を含むお名前・住所の欄に書かれた会社名
    const company = companyByName(c) ?? companyByAddress(c);
    if (company) {
      check.unshift(view(c, [company.reason], true));
      continue;
    }
    // 表記の違う同じ会社 (英字・漢字とカタカナ): 読みが同じ (どちらかが会社のときだけ。個人の同じ読みは多いため比べない)
    if (kanaKey && (inputCompany || c.type === "corporate" || hasLegalForm(c.name)) && companyKanaKey(c.name, c.kana) === kanaKey && cName !== name) {
      check.unshift(view(c, [`読み (フリガナ) が同じ会社「${c.name}」(表記の違う同じ会社の可能性)`], true));
      continue;
    }

    // 住所のみ (氏名・電話では結びつかない)
    if (addrHit && address.length >= 6) {
      check.push(view(c, ["住所が一致 (お名前・電話も確かめてください)"], addrExact));
      continue;
    }

    // 移行した顧客 (姓だけ・住所の欄は地区名) との照合: 同じ姓 + 地区が住所に含まれる
    const area = normText(c.area);
    if (sei && cName === sei && area.length >= 2 && address.includes(area)) {
      check.push(view(c, [`同じ姓「${c.name}」で、地区「${c.area}」が住所に含まれる`]));
      continue;
    }
    if (sameFullName) {
      sameNameTotal += 1;
      if (sameName.length < LIMIT) sameName.push(view(c, ["氏名が一致 (住所も確かめてください)"]));
    }
  }
  return { high: high.slice(0, LIMIT), check: check.slice(0, LIMIT), sameName, sameNameTotal };
}

function view(c: Customer, reasons: string[], exact = false): DuplicateMatch {
  return { id: c.id, code: c.code, name: c.name, storeId: c.storeId, area: c.area, address: c.address, reasons, exact };
}

/**
 * 既存のお客様への紐付けの候補だけ (お客様のご要望 2026-12-04「■1」: 名字や町名だけの一致で別のお客様に紐付けてしまうため、
 * 候補は電話番号か番地まで同じ住所の一致だけ。メールアドレスと会社名 (法人。2026-12-03「■1」同じ会社を重複して登録しない) の一致も残す)。
 * 問い合わせ・問合せ登録の候補の表示と、新規顧客として登録するときの確認 (needsConfirmation) は、どちらもこの結果を使う (画面とサーバーをそろえる)
 */
export function linkCandidates(r: DuplicateResult): DuplicateResult {
  return { high: r.high.filter((m) => m.exact), check: r.check.filter((m) => m.exact), sameName: [], sameNameTotal: 0 };
}

/** 確認が必要な重複候補があるか (high または check) */
export function needsConfirmation(r: DuplicateResult): boolean {
  return r.high.length > 0 || r.check.length > 0;
}

/** 変更履歴・メッセージ用の候補の一覧 (例: C-00012 山田, C-00034 山田) */
export function candidateLabel(r: DuplicateResult, max = 3): string {
  const all = [...r.high, ...r.check];
  return all.slice(0, max).map((m) => `${m.code} ${m.name}`).join("、") + (all.length > max ? ` ほか ${all.length - max} 件` : "");
}

/** プルダウン用: 氏名 (コード) · 住所 */
export function customerOptionLabel(c: Pick<Customer, "name" | "code" | "address" | "area">, maxAddr = 28): string {
  const addr = (c.address || c.area || "").trim();
  return `${c.name} (${c.code})${addr ? ` · ${addr.length > maxAddr ? `${addr.slice(0, maxAddr)}…` : addr}` : ""}`;
}
