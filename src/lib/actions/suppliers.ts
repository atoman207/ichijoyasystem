"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { BookAs, Database, PayPlanSection, Supplier, SupplierPayProfile } from "@/lib/db/types";
import { canEditSuppliers } from "@/lib/auth/permissions";
import { BILL_CYCLE_LABEL, BILL_VIA_LABEL, BOOK_AS_LABEL, PAY_PLAN_SECTION_LABEL, PURCHASE_ACCOUNTS, PURCHASE_PAY_METHOD_LABEL, SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { fixedLinesText, parseFixedLines } from "@/lib/payables/fixed-lines";
import { cleanBillUrl, parseSenders } from "@/lib/bills/senders";
import { fieldLabel } from "@/lib/field-labels";
import { choice, fail, numField, requireActionUser, str, withMsg } from "./guards";
import { kanaForSave } from "@/lib/kana";
import { bankLabel, bankProblems, cleanBank } from "@/lib/payables/zengin";

const FIELDS: (keyof Supplier)[] = ["name", "formalName", "kana", "kind", "category", "contactName", "phone", "fax", "email", "postalCode", "address", "paymentTerms", "closingDay", "payMonthOffset", "payDay", "bankInfo", "registrationNumber", "lineId", "chatworkRoomId", "notes", "active", "payMethod"];

const PROFILE_KEYS: Exclude<keyof SupplierPayProfile, "bank" | "fixedLines" | "bankFeeBearer" | "billSenders">[] = ["code", "cycle", "arriveDay", "baseMonth", "via", "viaNote", "billUrl", "feeBearer", "fee", "nonInvoice", "bookAs", "planGroup", "planOrder"];

/** フォームの取引先の項目 */
function readSupplier(formData: FormData, back: string, stores: Database["stores"] = getDb().stores): Omit<Supplier, "id" | "createdAt" | "updatedAt"> {
  const name = str(formData, "name");
  if (!name) fail(back, "名前を入力してください。");
  const day = (key: string): number | undefined => {
    const raw = str(formData, key);
    if (!raw) return undefined;
    const n = Math.round(numField(formData, key));
    if (n < 1 || n > 31) fail(back, "締め日・支払日は 1〜31 (31 = 末日) で入力してください。");
    return n;
  };
  const offsetRaw = str(formData, "payMonthOffset");
  const payMonthOffset = offsetRaw === "" ? undefined : Number(offsetRaw);
  if (payMonthOffset !== undefined && ![0, 1, 2, 3].includes(payMonthOffset)) fail(back, "支払月を選んでください。");
  const payDay = day("payDay");
  if ((payMonthOffset === undefined) !== (payDay === undefined)) fail(back, "支払月と支払日は両方を入力してください (都度払いのときは両方を空欄にし、支払条件に「都度払い」と書きます)。");
  const reg = str(formData, "registrationNumber").normalize("NFKC").replace(/[\s-]/g, "").toUpperCase();
  if (reg && !/^T\d{13}$/.test(reg)) fail(back, "登録番号は T と 13 桁の数字で入力してください。");
  const lineId = str(formData, "lineId");
  if (lineId && !/^U[0-9a-f]{32}$/.test(lineId)) fail(back, "LINE のユーザー ID は U で始まる 33 文字です (Messaging API の Webhook で分かる ID)。");
  const room = str(formData, "chatworkRoomId");
  if (room && !/^\d+$/.test(room)) fail(back, "Chatwork のルーム ID は数字です (ルームの URL の rid の後ろの数字)。");
  // 支払の管理の設定 (請求書の届き方・いつもの時期・手数料の負担・計上の区分。経理の第 1 段階 2026-12-03)
  const pick = <T extends string>(key: string, table: Record<string, unknown>): T | undefined => (Object.prototype.hasOwnProperty.call(table, str(formData, key)) ? (str(formData, key) as T) : undefined);
  const int = (key: string, min: number, max: number, label: string): number | undefined => {
    const raw = str(formData, key);
    if (!raw) return undefined;
    const n = Math.round(numField(formData, key));
    if (n < min || n > max) fail(back, `${label}は ${min}〜${max} で入力してください。`);
    return n;
  };
  // 毎月定額の支払 (請求書なし。src/lib/payables/fixed-lines.ts)
  const fixed = parseFixedLines(str(formData, "fixedLines"), PURCHASE_ACCOUNTS, stores);
  if (fixed.bad.length) fail(back, `毎月定額の支払の行を確かめてください (「名前, 金額, 勘定科目[, 店舗]」。勘定科目は仕入請求書の科目から): ${fixed.bad.slice(0, 3).join(" / ")}`);
  // 請求書・領収書を送ってくるアドレスと取得するページ (src/lib/bills/senders.ts)
  const senders = parseSenders(str(formData, "billSenders"));
  if (senders.bad.length) fail(back, `請求書を送ってくるメールアドレスを確かめてください (1 行 1 件。ドメインだけなら「@example.co.jp」): ${senders.bad.slice(0, 3).join(" / ")}`);
  const billUrlRaw = str(formData, "billUrl");
  const billUrl = cleanBillUrl(billUrlRaw);
  if (billUrlRaw.trim() && !billUrl) fail(back, "請求書を取得するページは https:// で始まる URL を入れてください (ログイン ID・パスワードは入れないでください)。");
  const profile: SupplierPayProfile = {
    code: str(formData, "supplierCode").normalize("NFKC").trim().slice(0, 10) || undefined,
    cycle: pick<NonNullable<SupplierPayProfile["cycle"]>>("cycle", BILL_CYCLE_LABEL),
    arriveDay: int("arriveDay", 1, 31, "請求書が届く日"),
    baseMonth: int("baseMonth", 1, 12, "基準の月"),
    via: pick<NonNullable<SupplierPayProfile["via"]>>("via", BILL_VIA_LABEL),
    viaNote: str(formData, "viaNote").slice(0, 200) || undefined,
    billSenders: senders.senders.length ? senders.senders : undefined,
    billUrl,
    feeBearer: pick<"ours" | "theirs">("feeBearer", { ours: 1, theirs: 1 }),
    fee: int("fee", 0, 10000, "振込手数料"),
    nonInvoice: formData.get("nonInvoice") === "on" || undefined,
    bookAs: pick<BookAs>("bookAs", BOOK_AS_LABEL),
    planGroup: pick<PayPlanSection>("planGroup", PAY_PLAN_SECTION_LABEL),
    planOrder: int("planOrder", 1, 999, "支払予定表の並び"),
    fixedLines: fixed.lines.length ? fixed.lines : undefined,
    bank: cleanBank({ bankCode: str(formData, "bankCode"), bankName: str(formData, "bankName"), branchCode: str(formData, "branchCode"), branchName: str(formData, "branchName"), type: str(formData, "accountType"), number: str(formData, "accountNumber"), holder: str(formData, "accountHolder") }),
  };
  // 総合振込のファイルに使う口座: 入れるなら全部 (銀行・支店のコード・口座番号・名義のカナ) を確かめる
  if (profile.bank) {
    const problems = bankProblems(profile.bank);
    if (problems.length) fail(back, `総合振込の振込先の口座を確かめてください (${problems.join("・")})。使わないときは、口座の欄をすべて空にしてください。`);
  }
  const payProfile = Object.values(profile).some((v) => v !== undefined) ? (JSON.parse(JSON.stringify(profile)) as SupplierPayProfile) : undefined;
  return {
    name: name.slice(0, 100),
    formalName: str(formData, "formalName").replace(/\s+/g, " ").slice(0, 120) || undefined,
    kana: kanaForSave(str(formData, "kana")) || undefined,
    kind: choice(formData, "kind", SUPPLIER_KIND_LABEL, "supplier"),
    category: str(formData, "category") || "未分類",
    contactName: str(formData, "contactName") || undefined,
    phone: str(formData, "phone") || undefined,
    fax: str(formData, "fax") || undefined,
    email: str(formData, "email") || undefined,
    postalCode: str(formData, "postalCode") || undefined,
    address: str(formData, "address") || undefined,
    paymentTerms: str(formData, "paymentTerms"),
    closingDay: day("closingDay") ?? 31,
    payMonthOffset,
    payDay,
    bankInfo: str(formData, "bankInfo") || undefined,
    registrationNumber: reg || undefined,
    lineId: lineId || undefined,
    chatworkRoomId: room || undefined,
    notes: str(formData, "notes") || undefined,
    // いつもの支払方法 (総合振込・都度振込・口座振替など。空 = 未設定)。買掛一覧の絞り込みと会計データの出力に使う
    payMethod: (str(formData, "payMethod") && Object.prototype.hasOwnProperty.call(PURCHASE_PAY_METHOD_LABEL, str(formData, "payMethod")) ? str(formData, "payMethod") : undefined) as Supplier["payMethod"],
    payProfile,
    // チェックボックス (on) と、外したときの hidden (off) の両方が届く。on があれば取引中
    active: formData.has("active") ? formData.getAll("active").map(String).includes("on") : true,
  };
}

/** 同じ取引先コードを 2 社に付けない (買掛一覧の並び・Excel からの引き継ぎが仕入先を取り違えないように) */
function codeTaken(db: Pick<Database, "suppliers">, id: string | undefined, code: string | undefined, back: string) {
  const other = code ? db.suppliers.find((x) => x.id !== id && x.payProfile?.code === code) : undefined;
  if (other) fail(back, `取引先コード ${code} は「${other.name}」に付いています。`);
}

export async function createSupplier(formData: FormData) {
  const user = await requireActionUser();
  const back = "/suppliers";
  if (!canEditSuppliers(user)) fail(back, "仕入先・協力業者の登録は本部・管理者が行います。");
  const s0 = readSupplier(formData, back);
  const id = newId("sup");
  await mutate((db) => {
    if (db.suppliers.some((s) => s.name === s0.name)) fail(back, `「${s0.name}」はすでに登録されています。`);
    codeTaken(db, undefined, s0.payProfile?.code, back);
    const now = nowIso();
    db.suppliers.push({ id, ...s0, createdAt: now, updatedAt: now });
    addAudit(db, { userId: user.id, action: "create", entity: "supplier", entityId: id, entityLabel: s0.name, summary: `${SUPPLIER_KIND_LABEL[s0.kind ?? "supplier"]}を登録 (${s0.name})`, storeId: "hq" });
  });
  revalidatePath("/suppliers");
  redirect(withMsg(`/suppliers/${id}`, `${SUPPLIER_KIND_LABEL[s0.kind ?? "supplier"]}を登録しました。`));
}

export async function updateSupplier(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/suppliers/${id}`;
  if (!canEditSuppliers(user)) fail(back, "仕入先・協力業者の変更は本部・管理者が行います。");
  const next = readSupplier(formData, back);
  await mutate((db) => {
    const s = db.suppliers.find((x) => x.id === id);
    if (!s) fail("/suppliers", "取引先が見つかりません。");
    if (db.suppliers.some((x) => x.id !== id && x.name === next.name)) fail(back, `「${next.name}」は別の取引先として登録されています。`);
    codeTaken(db, id, next.payProfile?.code, back);
    const before = { ...s };
    Object.assign(s, next);
    // 画面にない項目 (銀行の受取人マスタの手数料区分の写し) は残す
    if (before.payProfile?.bankFeeBearer) s.payProfile = { ...(s.payProfile ?? {}), bankFeeBearer: before.payProfile.bankFeeBearer };
    const changes = diffChanges(before, s, FIELDS);
    for (const k of PROFILE_KEYS) if ((before.payProfile?.[k] ?? "") !== (s.payProfile?.[k] ?? "")) changes.push({ field: `payProfile.${k}`, before: before.payProfile?.[k], after: s.payProfile?.[k] });
    if ((before.payProfile?.billSenders ?? []).join("\n") !== (s.payProfile?.billSenders ?? []).join("\n")) changes.push({ field: "payProfile.billSenders", before: (before.payProfile?.billSenders ?? []).join("・") || "(なし)", after: (s.payProfile?.billSenders ?? []).join("・") || "(なし)" });
    if (fixedLinesText(before.payProfile?.fixedLines) !== fixedLinesText(s.payProfile?.fixedLines)) changes.push({ field: "payProfile.fixedLines", before: fixedLinesText(before.payProfile?.fixedLines) || "(なし)", after: fixedLinesText(s.payProfile?.fixedLines) || "(なし)" });
    const bankText = (p: SupplierPayProfile | undefined) => (p?.bank ? bankLabel(p.bank) : "");
    if (bankText(before.payProfile) !== bankText(s.payProfile)) changes.push({ field: "payProfile.bank", before: bankText(before.payProfile), after: bankText(s.payProfile) });
    if (!changes.length) fail(back, "変更はありませんでした。");
    s.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: id, entityLabel: s.name, summary: `取引先の情報を変更 (${changes.map((c) => fieldLabel("supplier", c.field)).join("・")})`, storeId: "hq", changes });
  });
  revalidatePath("/suppliers");
  revalidatePath(back);
  redirect(withMsg(back, "取引先の情報を変更しました。"));
}
