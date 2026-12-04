import type { BookAs, Database, PurchasePayMethod, Supplier, SupplierKind } from "@/lib/db/types";
import { applySuppliers, latestBilledMonth, planTakeover, supplierKey, type TakeoverFile, type TkSupplierPlan } from "@/lib/payables/takeover";

/**
 * 仕入先のマスター登録 (お客様のご回答 2026-12-04「仕入先64社のマスター登録をお願いします」「要確認の23社も、ひとまず現在の表の支払条件で」
 * 「インテリアMIKI・古庄文男は、それぞれ同一取引先として」「佐野商店は登録解消」「つぼみ内装は買掛金、清家先生は未払金」
 * 「その他の買掛金・未払金の区分は、通帳の仕訳どおり」)
 * ------------------------------------------------------------
 * 表の読み取り (takeover.ts の readTakeover) のあとの内容に、お客様の回答を重ねて、仕入先だけを登録する:
 *  - aliases: 支払予定表の別の名前 → 取引先コード (その仕入先の欄と並びにし、メモに別の名前を残す)
 *  - exclude: 支払予定表にあっても登録しない名前
 *  - book: 取引先コード → 計上の区分 (買掛金・未払金)
 *  - extra: 表にない支払先 (口座振替など。取引先コードなし)
 * 以前の買掛残高 (請求書) はここでは入れない (/payables/takeover で 11 月の仕入の入った表から)。
 * 登録済みの仕入先は空の項目だけ入れる (人が直した値を変えない)。何度実行しても同じ
 */
export interface SupplierMasterSpec {
  file: TakeoverFile;
  aliases?: Record<string, string>;
  exclude?: string[];
  book?: Record<string, BookAs>;
  extra?: { name: string; category: string; payMethod: PurchasePayMethod; bookAs: BookAs; kind?: SupplierKind; paymentTerms?: string; notes?: string }[];
}

export interface SupplierMasterRow {
  code: string;
  name: string;
  action: TkSupplierPlan["action"];
  fills: string[];
  category: string;
  paymentTerms: string;
  fee?: number;
  feeBearer?: "ours" | "theirs";
  nonInvoice: boolean;
  bookAs: BookAs;
  planGroup?: string;
  planOrder?: number;
  notes?: string;
}

export interface SupplierMasterPlan {
  rows: SupplierMasterRow[];
  extra: { name: string; action: "create" | "same"; supplierId?: string; category: string; payMethod: PurchasePayMethod; bookAs: BookAs }[];
  problems: string[];
  /** 計画の中身 (書き込みに使う) */
  plan: ReturnType<typeof planTakeover>;
  notes: Map<string, string>;
}

const BOOK_VALUES = new Set<BookAs>(["payable", "accrued", "expense"]);

export function planSupplierMaster(db: Pick<Database, "suppliers" | "purchases" | "stores">, spec: SupplierMasterSpec, today: string): SupplierMasterPlan {
  const problems: string[] = [];
  const file: TakeoverFile = structuredClone(spec.file);
  const byCode = new Map(file.suppliers.map((s) => [s.code, s]));
  const exclude = new Set((spec.exclude ?? []).map(supplierKey));
  const notes = new Map<string, string>();
  for (const [alias, code] of Object.entries(spec.aliases ?? {})) {
    const s = byCode.get(code);
    if (!s) problems.push(`別の名前「${alias}」の取引先コード ${code} が表にありません`);
    else notes.set(code, `支払予定表では「${alias}」`);
  }
  // 支払予定表: 登録しない名前を外し、別の名前は仕入先の名前に置き換える (欄と並びはそのまま)
  file.plan = file.plan
    .filter((p) => !exclude.has(supplierKey(p.name)))
    .map((p) => {
      const code = spec.aliases?.[p.name];
      const s = code ? byCode.get(code) : undefined;
      return s ? { ...p, name: s.name } : p;
    });
  const month = latestBilledMonth(file) ?? file.months.at(-1) ?? today.slice(0, 7);
  const plan = planTakeover(db, file, month, today);
  for (const [code, book] of Object.entries(spec.book ?? {})) {
    if (!BOOK_VALUES.has(book)) problems.push(`取引先コード ${code}: 計上の区分「${book}」が分かりません`);
    else if (!byCode.has(code)) problems.push(`取引先コード ${code}: 計上の区分を決めましたが、表にありません`);
  }
  for (const p of plan.suppliers) {
    const book = spec.book?.[p.code];
    if (book && BOOK_VALUES.has(book)) {
      p.values.payProfile = { ...p.values.payProfile, bookAs: book };
      // 登録済みの仕入先に区分がなければ入れる (人が選んだ区分は変えない = applySuppliers が今の値を優先)
      const had = p.supplierId ? db.suppliers.find((x) => x.id === p.supplierId)?.payProfile?.bookAs : undefined;
      if (p.action === "same" && had === undefined && p.supplierId) {
        p.action = "fill";
        p.fills = [...p.fills, "計上の区分"];
      }
    }
  }
  // 仕入先に関わる注意だけ (買掛残高の注意は /payables/takeover で)
  problems.push(...plan.problems.filter((x) => /支払予定表の「|同じ名前の仕入先|取引先マスターに同じコード|取引先マスターにありません|仕入先の表が見つかりません/.test(x)));
  const extra: SupplierMasterPlan["extra"] = (spec.extra ?? []).map((x) => {
    const hit = db.suppliers.find((s) => supplierKey(s.name) === supplierKey(x.name));
    return { name: x.name, action: hit ? "same" : "create", supplierId: hit?.id, category: x.category, payMethod: x.payMethod, bookAs: x.bookAs };
  });
  const rows: SupplierMasterRow[] = plan.suppliers.map((p) => ({
    code: p.code,
    name: p.name,
    action: p.action,
    fills: p.fills,
    category: p.values.category,
    paymentTerms: p.values.paymentTerms,
    fee: p.values.payProfile.fee,
    feeBearer: p.values.payProfile.feeBearer,
    nonInvoice: Boolean(p.values.payProfile.nonInvoice),
    bookAs: p.values.payProfile.bookAs ?? "payable",
    planGroup: p.values.payProfile.planGroup,
    planOrder: p.values.payProfile.planOrder,
    notes: notes.get(p.code),
  }));
  return { rows, extra, problems: [...new Set(problems)], plan, notes };
}

/** 書き込み (mutate の中で呼ぶ)。登録した仕入先・空の項目を入れた仕入先を返す */
export function applySupplierMaster(db: Pick<Database, "suppliers">, mp: SupplierMasterPlan, spec: SupplierMasterSpec, newId: () => string, now: string): { created: Supplier[]; filled: { supplier: Supplier; fills: string[] }[] } {
  // 買掛金も区分として残す (未設定 = 支払方法から自動 にしない。お客様のご回答で決めた区分)
  for (const p of mp.plan.suppliers) if (!p.values.payProfile.bookAs) p.values.payProfile = { ...p.values.payProfile, bookAs: "payable" };
  const out = applySuppliers(db, mp.plan, newId, now);
  for (const s of [...out.created, ...out.filled.map((f) => f.supplier)]) {
    const note = s.payProfile?.code ? mp.notes.get(s.payProfile.code) : undefined;
    if (note && !(s.notes ?? "").includes(note)) s.notes = [s.notes, note].filter(Boolean).join(" / ");
  }
  for (const x of spec.extra ?? []) {
    if (db.suppliers.some((s) => supplierKey(s.name) === supplierKey(x.name))) continue;
    const s: Supplier = { id: newId(), name: x.name, kind: x.kind ?? "supplier", category: x.category, paymentTerms: x.paymentTerms ?? "", closingDay: 31, payMethod: x.payMethod, payProfile: { bookAs: x.bookAs }, ...(x.notes ? { notes: x.notes } : {}), active: true, createdAt: now, updatedAt: now };
    db.suppliers.push(s);
    out.created.push(s);
  }
  return out;
}
