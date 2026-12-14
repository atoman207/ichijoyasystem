/**
 * 帳票を送るときの文面 (お客様のご要望 2026-12-13「■3」。import なし = 画面・サーバー・テストで共通)
 * ------------------------------------------------------------
 * 帳票の種類と内容 (番号・件名・金額・有効期限・支払期限) から、メールの件名と本文・LINE のメッセージ・FAX 送付状 (頭紙) の
 * 件名と本文を作る。どれも送る前に画面で直せる。LINE の PDF のリンクと有効期限は、送るときにサーバーが最後に足す
 */

export type SendDocKind = "quote" | "invoice" | "delivery" | "receipt";

export const SEND_DOC_LABEL: Record<SendDocKind, string> = {
  quote: "御見積書",
  invoice: "ご請求書",
  delivery: "納品書",
  receipt: "領収書",
};

/** 番号の呼び方 (本文の項目) */
const NUMBER_LABEL: Record<SendDocKind, string> = {
  quote: "見積番号",
  invoice: "請求番号",
  delivery: "納品番号",
  receipt: "領収書番号",
};

/** 金額の呼び方 (本文の項目) */
const AMOUNT_LABEL: Record<SendDocKind, string> = {
  quote: "お見積金額",
  invoice: "ご請求金額",
  delivery: "合計金額",
  receipt: "領収金額",
};

export interface DocTextInput {
  kind: SendDocKind;
  number: string;
  /** 件名 (例: 畳表替え・襖張替え) */
  title?: string;
  /** 税込の合計 */
  total: number;
  /** 宛名 (敬称つき。例: 山田 太郎 様 / 株式会社○○ 御中) */
  addressee: string;
  /** 法人・施設の先方の担当者 (例: 工事部 山田 様) */
  personName?: string;
  companyName: string;
  storeName?: string;
  /** 送る社員の名前 */
  staffName?: string;
  postalCode?: string;
  address?: string;
  tel?: string;
  fax?: string;
  email?: string;
  /** 見積の有効期限 (YYYY-MM-DD) */
  validUntil?: string;
  /** 請求書の支払期限 (YYYY-MM-DD) */
  dueDate?: string;
  /** 前払いの請求書 (納品・施工の前に送る。src/lib/prepay.ts) */
  prepay?: boolean;
}

export interface DocTexts {
  label: string;
  mailSubject: string;
  mailBody: string;
  lineBody: string;
  coverSubject: string;
  coverBody: string;
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;

/** 2027-01-12 → 2027年1月12日 */
export function jpDate(s?: string): string {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s ?? "");
  return m ? `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日` : "";
}

/** 名乗り (例: 株式会社一畳屋 合志店の山田でございます) */
function selfIntro(i: DocTextInput): string {
  const who = [i.companyName, i.storeName].filter(Boolean).join(" ");
  return i.staffName ? `${who}の${i.staffName}でございます。` : `${who}でございます。`;
}

/** 署名 (メール) */
export function mailSignature(i: Pick<DocTextInput, "companyName" | "storeName" | "staffName" | "postalCode" | "address" | "tel" | "fax" | "email">): string {
  const rule = "――――――――――――――――――――";
  const lines = [
    rule,
    [i.companyName, i.storeName].filter(Boolean).join(" "),
    i.staffName ? `担当：${i.staffName}` : "",
    [i.postalCode ? `〒${i.postalCode}` : "", i.address ?? ""].filter(Boolean).join(" "),
    [i.tel ? `TEL ${i.tel}` : "", i.fax ? `FAX ${i.fax}` : ""].filter(Boolean).join(" ／ "),
    i.email ? `Mail ${i.email}` : "",
    rule,
  ];
  return lines.filter(Boolean).join("\n");
}

/** 本文の項目 (番号・件名・金額・期限) */
function detailLines(i: DocTextInput): string[] {
  const out = [`　${NUMBER_LABEL[i.kind]}：${i.number}`];
  if (i.title?.trim()) out.push(`　件名：${i.title.trim()}`);
  out.push(`　${AMOUNT_LABEL[i.kind]}：${yen(i.total)} (税込)`);
  if (i.kind === "quote" && i.validUntil) out.push(`　有効期限：${jpDate(i.validUntil)}`);
  if (i.kind === "invoice" && i.dueDate) out.push(`　お支払期限：${jpDate(i.dueDate)}`);
  return out;
}

/** 種類ごとの書き出し (お礼) と、送る帳票の案内 */
function leadOf(kind: SendDocKind, prepay = false): { thanks: string; send: string; close: string } {
  if (kind === "invoice" && prepay)
    return {
      thanks: "このたびはご用命いただき、誠にありがとうございます。",
      send: "お支払いは前払いにてお願いしておりますので、下記のとおりご請求書をお送りいたします。",
      close: "お振込先は、ご請求書に記載しております。お支払期限までにお手続きくださいますよう、お願い申し上げます。ご入金を確認いたしましたら、納品・施工を進めさせていただきます。",
    };
  switch (kind) {
    case "quote":
      return { thanks: "このたびはお見積りのご依頼をいただき、誠にありがとうございます。", send: "下記のとおり御見積書をお送りいたします。", close: "ご不明な点やご要望がございましたら、お気軽にお問い合わせください。" };
    case "invoice":
      return { thanks: "このたびはご用命いただき、誠にありがとうございました。", send: "下記のとおりご請求書をお送りいたします。", close: "お振込先は、ご請求書に記載しております。お支払期限までにお手続きくださいますよう、よろしくお願い申し上げます。" };
    case "delivery":
      return { thanks: "このたびはご用命いただき、誠にありがとうございました。", send: "下記のとおり納品書をお送りいたします。", close: "ご不明な点がございましたら、お気軽にお問い合わせください。" };
    case "receipt":
      return { thanks: "このたびはお支払いいただき、誠にありがとうございました。", send: "下記のとおり領収書をお送りいたします。", close: "今後ともどうぞよろしくお願い申し上げます。" };
  }
}

export function docSendTexts(i: DocTextInput): DocTexts {
  const label = SEND_DOC_LABEL[i.kind];
  const lead = leadOf(i.kind, i.prepay);
  const head = [i.addressee, i.personName].filter((x) => x && x.trim()).join("\n");
  const company = i.companyName || "株式会社一畳屋";
  const mailBody = [
    head,
    "",
    "いつも大変お世話になっております。",
    selfIntro({ ...i, companyName: company }),
    "",
    lead.thanks,
    `${lead.send}添付の PDF をご確認ください。`,
    "",
    ...detailLines(i),
    "",
    lead.close,
    "何卒よろしくお願い申し上げます。",
    "",
    mailSignature({ ...i, companyName: company }),
  ].join("\n");
  const lineBody = [
    head,
    "",
    "いつもお世話になっております。",
    selfIntro({ ...i, companyName: company }),
    lead.thanks,
    `${lead.send}下記のリンクから PDF をご覧いただけます。`,
    "",
    ...detailLines(i).map((l) => l.replace(/^　/, "・")),
    "",
    lead.close,
    "よろしくお願いいたします。",
    [company, i.storeName].filter(Boolean).join(" ") + (i.tel ? ` (TEL ${i.tel})` : ""),
  ].join("\n");
  const coverBody = ["いつも大変お世話になっております。", lead.thanks, `${lead.send}ご査収のほど、よろしくお願い申し上げます。`, lead.close].join("\n");
  return {
    label,
    mailSubject: `${label}のご送付 (${i.number}) ／ ${company}`,
    mailBody,
    lineBody,
    coverSubject: `${label}送付のご案内`,
    coverBody,
  };
}

/**
 * FAX 送付状の件名・本文の初期値 (送る帳票の種類ごと。帳票のない送信 = 資料・写真だけは「資料送付のご案内」)。
 * 種類の違う帳票をまとめて送るときは「書類送付のご案内」
 */
export function coverDefaults(kinds: SendDocKind[]): { subject: string; body: string } {
  const set = [...new Set(kinds)];
  if (set.length === 1) {
    const t = docSendTexts({ kind: set[0], number: "", total: 0, addressee: "", companyName: "" });
    return { subject: t.coverSubject, body: t.coverBody };
  }
  if (set.length > 1) {
    return { subject: "書類送付のご案内", body: "いつも大変お世話になっております。\n下記のとおり書類をお送りいたします。\nご査収のほど、よろしくお願い申し上げます。\nご不明な点がございましたら、お気軽にお問い合わせください。" };
  }
  return { subject: "資料送付のご案内", body: "いつも大変お世話になっております。\n下記のとおり資料をお送りいたします。\nご確認のほど、よろしくお願いいたします。" };
}
