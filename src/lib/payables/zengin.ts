/**
 * 全銀協の形式の総合振込ファイル (お客様のご要望 2026-12-03)
 * ------------------------------------------------------------
 * 肥後銀行の「給与振込・総合振込のデータ作成基準」(公開資料) のとおり: 1 レコード 120 桁・ヘッダー (1) / データ (2) / トレーラ (8) / エンド (9)。
 * 文字は半角の数字・英大文字・カナ・一部の記号だけ (半角カナは 1 文字 1 バイト)。
 * - ※印の項目 (取引銀行名・支店名・依頼人の預金種目と口座番号・振込先銀行名と支店名・手形交換所番号・顧客コード 2) は省略 (スペース) できる
 * - 読みがカナでない銀行名・支店名はスペースで出す (省略できる項目のため)。受取人名・会社名はカナにできない文字があれば出力しない
 * - コード区分 (JIS = 0) と改行は、銀行の取り込みに合わせて設定で選べる
 * このファイルは画面・API・テストから使う (サーバー専用の import をしない)。口座番号などの値はコードに書かない
 */

export type AccountType = "1" | "2" | "4" | "9";
export const ACCOUNT_TYPE_LABEL: Record<AccountType, string> = { "1": "普通", "2": "当座", "4": "貯蓄", "9": "その他" };

/** 振込先の口座 (仕入先の payProfile.bank) */
export interface PayeeBank {
  bankCode: string;
  bankName?: string;
  branchCode: string;
  branchName?: string;
  type: AccountType;
  number: string;
  /** 口座名義 (カナ) */
  holder: string;
}

/** 振込元 (一畳屋) の設定 (settings の id = bulk_transfer_sender) */
export interface TransferSender {
  /** 会社コード (委託者コード。銀行が指定する 10 桁) */
  clientCode: string;
  /** 会社名 (カナ) */
  clientName: string;
  bankCode: string;
  bankName?: string;
  branchCode: string;
  branchName?: string;
  /** 空 = 省略 (スペース) */
  type?: "" | "1" | "2" | "9";
  number?: string;
  /** コード区分: 0 = JIS / 1 = EBCDIC */
  codeKind: "0" | "1";
  newline: "crlf" | "none";
}

export interface ZenginPayment {
  bank: PayeeBank;
  amount: number;
}

const HALF: Record<string, string> = {};
{
  const full = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワンァィゥェォャュョッー";
  const half = "ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝｱｲｳｴｵﾔﾕﾖﾂ-";
  [...full].forEach((c, i) => (HALF[c] = [...half][i]));
  const dakuten = "ガギグゲゴザジズゼゾダヂヅデドバビブベボ";
  const base = "ｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾊﾋﾌﾍﾎ";
  [...dakuten].forEach((c, i) => (HALF[c] = `${[...base][i]}ﾞ`));
  [..."パピプペポ"].forEach((c, i) => (HALF[c] = `${[..."ﾊﾋﾌﾍﾎ"][i]}ﾟ`));
  Object.assign(HALF, { ヴ: "ｳﾞ", ヲ: "ｵ", ヮ: "ﾜ", ヵ: "ｶ", ヶ: "ｹ", "・": ".", "「": "｢", "」": "｣", "゛": "ﾞ", "゜": "ﾟ", "、": ",", "。": "." });
}
/** 使える文字: 数字・英大文字・半角カナ・( ) - . , / ｢ ｣ \ とスペース */
const ALLOWED = /^[0-9A-Z()\-.,/\\｢｣ｱ-ﾝﾞﾟ ]$/;

/** 全銀の文字 (半角) にする。できない文字は bad に残す */
export function toZenginText(input: string | undefined | null): { text: string; bad: string[] } {
  const src = (input ?? "")
    .normalize("NFKC")
    .toUpperCase()
    // ひらがな → カタカナ
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    // ハイフン・ダッシュのゆれ
    .replace(/[‐‑‒–—―−ｰ]/g, "-")
    .replace(/゙/g, "゛")
    .replace(/゚/g, "゜")
    .replace(/\s+/g, " ")
    .trim();
  let text = "";
  const bad: string[] = [];
  for (const c of src) {
    const h = HALF[c] ?? c;
    if ([...h].every((x) => ALLOWED.test(x))) text += h;
    else if (!bad.includes(c)) bad.push(c);
  }
  return { text, bad };
}

const len = (s: string) => [...s].length;
/** 文字の項目 (左詰め・残りスペース。長いものは切る) */
const C = (s: string, n: number) => [...s].slice(0, n).join("").padEnd(n, " ");
/** 数字の項目 (右詰め・上位桁は 0) */
const N = (s: string | number, n: number) => {
  const t = String(s);
  if (!/^\d*$/.test(t) || t.length > n) throw new Error(`全銀の数字の項目が ${n} 桁に収まりません: ${t}`);
  return t.padStart(n, "0");
};
/** 省略できる名前の項目 (カナにできなければスペース) */
const optional = (s: string | undefined, n: number) => {
  const r = toZenginText(s);
  return C(r.bad.length ? "" : r.text, n);
};

const digits = (v: string | undefined | null) => (v ?? "").normalize("NFKC").replace(/[\s-]/g, "");

/** 入力された口座をそろえる (全角の数字・空白・ハイフンを直し、口座番号は 7 桁に) */
export function cleanBank(b: Partial<Record<keyof PayeeBank, string>>): PayeeBank | undefined {
  const out = { bankCode: digits(b.bankCode), bankName: (b.bankName ?? "").trim().slice(0, 40) || undefined, branchCode: digits(b.branchCode), branchName: (b.branchName ?? "").trim().slice(0, 40) || undefined, type: (["1", "2", "4", "9"].includes(b.type ?? "") ? b.type : "1") as AccountType, number: digits(b.number), holder: toHolder(b.holder) };
  if (!out.bankCode && !out.branchCode && !out.number && !out.holder && !out.bankName && !out.branchName) return undefined;
  if (/^\d{1,7}$/.test(out.number)) out.number = out.number.padStart(7, "0");
  if (/^\d{1,3}$/.test(out.branchCode)) out.branchCode = out.branchCode.padStart(3, "0");
  if (/^\d{1,4}$/.test(out.bankCode)) out.bankCode = out.bankCode.padStart(4, "0");
  return out;
}
/** 名義は、全銀の文字にできるものは半角にそろえて持つ (できない文字は入力のまま = 確かめで知らせる) */
function toHolder(v: string | undefined): string {
  const r = toZenginText(v);
  return r.bad.length ? (v ?? "").trim().slice(0, 100) : r.text;
}

/** 口座の不備 (空なら使える) */
export function bankProblems(b: PayeeBank | undefined): string[] {
  if (!b) return ["振込先の口座が未登録"];
  const out: string[] = [];
  if (!/^\d{4}$/.test(b.bankCode)) out.push("銀行コード (4 桁)");
  if (!/^\d{3}$/.test(b.branchCode)) out.push("支店コード (3 桁)");
  if (!/^\d{7}$/.test(b.number) || /^0+$/.test(b.number)) out.push("口座番号 (7 桁まで)");
  const h = toZenginText(b.holder);
  if (h.bad.length) out.push(`口座名義に使えない文字 (${h.bad.join("")})`);
  else if (!h.text) out.push("口座名義 (カナ)");
  return out;
}

/** 振込元の設定の不備 */
export function senderProblems(s: TransferSender | undefined): string[] {
  if (!s) return ["振込元の設定が未登録"];
  const out: string[] = [];
  if (!/^\d{10}$/.test(s.clientCode)) out.push("会社コード (10 桁)");
  const name = toZenginText(s.clientName);
  if (name.bad.length) out.push(`会社名に使えない文字 (${name.bad.join("")})`);
  else if (!name.text) out.push("会社名 (カナ)");
  if (!/^\d{4}$/.test(s.bankCode)) out.push("取引銀行の番号 (4 桁)");
  if (!/^\d{3}$/.test(s.branchCode)) out.push("取引支店の番号 (3 桁)");
  if (s.number && !/^\d{7}$/.test(s.number)) out.push("口座番号 (7 桁まで)");
  if (s.number && !s.type) out.push("預金種目");
  if (s.type && !s.number) out.push("口座番号");
  return out;
}

/** 口座の表示 (画面・確認用) */
export function bankLabel(b: PayeeBank | undefined): string {
  if (!b) return "未登録";
  return `${b.bankCode} ${b.bankName ?? ""} / ${b.branchCode} ${b.branchName ?? ""} / ${ACCOUNT_TYPE_LABEL[b.type]} ${b.number} / ${b.holder}`.replace(/ +/g, " ");
}

/** 名義が 30 文字を超える (ファイルには先頭の 30 文字を出す) */
export const holderTruncated = (b: PayeeBank) => len(toZenginText(b.holder).text) > 30;

export const sameBank = (a: PayeeBank | undefined, b: PayeeBank | undefined): boolean => Boolean(a && b) && a!.bankCode === b!.bankCode && a!.branchCode === b!.branchCode && a!.type === b!.type && a!.number === b!.number && toZenginText(a!.holder).text === toZenginText(b!.holder).text;

/** 120 桁のレコードの並び。不備があれば error */
export function zenginRecords(sender: TransferSender, date: string, payments: ZenginPayment[]): { records?: string[]; total: number; error?: string } {
  const total = payments.reduce((a, p) => a + p.amount, 0);
  const sp = senderProblems(sender);
  if (sp.length) return { total, error: `振込元の設定を確かめてください (${sp.join("・")})。` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { total, error: "振込指定日が正しくありません。" };
  if (!payments.length) return { total, error: "振込先がありません。" };
  if (payments.length > 999_999 || total > 999_999_999_999) return { total, error: "件数・合計金額が 1 つのファイルに入りません。" };
  for (const p of payments) {
    const bp = bankProblems(p.bank);
    if (bp.length) return { total, error: `振込先の口座を確かめてください (${p.bank?.holder ?? ""}: ${bp.join("・")})。` };
    if (!Number.isInteger(p.amount) || p.amount <= 0 || p.amount > 9_999_999_999) return { total, error: `振込金額が正しくありません (${p.bank.holder}: ${p.amount})。` };
  }
  const header = `1${"21"}${sender.codeKind}${N(sender.clientCode, 10)}${C(toZenginText(sender.clientName).text, 40)}${date.slice(5, 7)}${date.slice(8, 10)}${N(sender.bankCode, 4)}${optional(sender.bankName, 15)}${N(sender.branchCode, 3)}${optional(sender.branchName, 15)}${sender.type || " "}${sender.number ? N(sender.number, 7) : " ".repeat(7)}${" ".repeat(17)}`;
  const data = payments.map(
    (p) => `2${N(p.bank.bankCode, 4)}${optional(p.bank.bankName, 15)}${N(p.bank.branchCode, 3)}${optional(p.bank.branchName, 15)}${" ".repeat(4)}${p.bank.type}${N(p.bank.number, 7)}${C(toZenginText(p.bank.holder).text, 30)}${N(p.amount, 10)}0${"0".repeat(10)}${"0".repeat(10)}${" ".repeat(9)}`,
  );
  const trailer = `8${N(payments.length, 6)}${N(total, 12)}${" ".repeat(101)}`;
  const end = `9${" ".repeat(119)}`;
  const records = [header, ...data, trailer, end];
  const wrong = records.findIndex((r) => len(r) !== 120);
  if (wrong >= 0) return { total, error: `${wrong + 1} 行目が 120 桁になりません。` };
  return { records, total };
}

/** ファイルの中身 (半角カナは Shift_JIS の 1 バイト) */
export function zenginBytes(records: string[], newline: TransferSender["newline"]): Uint8Array {
  const text = newline === "crlf" ? records.map((r) => `${r}\r\n`).join("") : records.join("");
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xff61 && c <= 0xff9f) out[i] = 0xa1 + (c - 0xff61);
    else if (c < 0x80) out[i] = c;
    else throw new Error("全銀の文字ではありません。");
  }
  return out;
}

/** 選んだ請求書の、仕入先 1 社の振込額 (支払予定表と同じ計算: 請求額 − 相殺 + 調整 − 先方負担の手数料)。画面とサーバーで共通 */
export function transferAmount(c: { offset: number; add: number; fee: number; feeBearer: "ours" | "theirs" }, invoiced: number): number {
  const before = invoiced - c.offset + c.add;
  return c.feeBearer === "theirs" && before > 0 ? before - c.fee : before;
}
