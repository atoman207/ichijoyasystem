import type { Database, Delivery, FaxMessage, PurchaseOrder, Supplier } from "@/lib/db/types";

/**
 * 仕入先ごとの発注書の送り方 (お客様のご選択 2026-12-02「クラウド FAX を中心にメールも組み合わせ、仕入先ごとに送信方法を選べるように」。
 * FAX 連携の第 1 段階「仕入先ごとの送り方 (FAX／メール／両方) の登録」。2026-12-09 から LINE でも送れる)
 * ------------------------------------------------------------
 * settings の id = po_send_methods (表・列は増やさない) の methods = 仕入先 ID → { via, by, at }。
 * 登録がなければ仕入先の登録から推定する (FAX 番号があれば FAX・メールだけならメール・LINE だけなら LINE。
 * FAX を中心にするお客様のご選択のとおり、FAX とメールの両方があれば FAX)。
 * 発注書の画面はこの送り方の欄を先に出す (ほかの送り方もそのまま使える)。import は型だけ (画面・サーバー・テストで共通)
 */
export const SEND_METHODS_ID = "po_send_methods";

export type PoSendVia = "fax" | "mail" | "fax_mail" | "line";
/** 発注書の画面の送信の欄 */
export type PoChannel = "fax" | "mail" | "line";

export const PO_SEND_VIAS: PoSendVia[] = ["fax", "mail", "fax_mail", "line"];

export const PO_SEND_VIA_LABEL: Record<PoSendVia, string> = {
  fax: "FAX",
  mail: "メール",
  fax_mail: "FAX とメールの両方",
  line: "LINE",
};

export const PO_CHANNEL_LABEL: Record<PoChannel, string> = { fax: "FAX", mail: "メール", line: "LINE" };

export interface SendMethodEntry {
  via: PoSendVia;
  /** 登録した社員・日時 */
  by?: string;
  at?: string;
}

export interface SupplierSendMethod {
  via: PoSendVia;
  /** set = 登録した送り方 / auto = 仕入先の登録 (FAX・メール・LINE) から推定 */
  source: "set" | "auto";
}

export const isPoSendVia = (v: unknown): v is PoSendVia => typeof v === "string" && (PO_SEND_VIAS as string[]).includes(v);

/** 登録した送り方 (仕入先 ID → 送り方)。壊れた値は読まない */
export function readSendMethods(db: Partial<Pick<Database, "settings">>): Record<string, SendMethodEntry> {
  const raw = (db.settings ?? []).find((s) => s.id === SEND_METHODS_ID)?.value as { methods?: unknown } | undefined;
  const out: Record<string, SendMethodEntry> = {};
  if (!raw || !raw.methods || typeof raw.methods !== "object") return out;
  for (const [id, v] of Object.entries(raw.methods as Record<string, unknown>)) {
    if (!id || !v || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    if (!isPoSendVia(r.via)) continue;
    out[id] = { via: r.via, ...(typeof r.by === "string" ? { by: r.by } : {}), ...(typeof r.at === "string" ? { at: r.at } : {}) };
  }
  return out;
}

export function writeSendMethods(db: Pick<Database, "settings">, methods: Record<string, SendMethodEntry>, userId: string, now: string) {
  const value = { methods, updatedBy: userId, updatedAt: now };
  const row = db.settings.find((s) => s.id === SEND_METHODS_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: SEND_METHODS_ID, value, updatedBy: userId, updatedAt: now });
}

/** 仕入先の登録から推定する送り方 (FAX を中心に。どれもなければ undefined。hasLine = 1 対 1 の LINE か、ひも付けた LINE グループがある) */
export function inferSendVia(s: Pick<Supplier, "fax" | "email" | "lineId">, hasLine = Boolean(s.lineId?.trim())): PoSendVia | undefined {
  if (s.fax?.trim()) return "fax";
  if (s.email?.trim()) return "mail";
  if (hasLine) return "line";
  return undefined;
}

/** 仕入先の送り方 (登録 → 推定。どちらもなければ undefined) */
export function sendMethodOf(db: Partial<Pick<Database, "settings">>, supplier: Pick<Supplier, "id" | "fax" | "email" | "lineId"> | undefined, opts: { methods?: Record<string, SendMethodEntry>; hasLine?: boolean } = {}): SupplierSendMethod | undefined {
  if (!supplier) return undefined;
  const set = (opts.methods ?? readSendMethods(db))[supplier.id];
  if (set) return { via: set.via, source: "set" };
  const auto = inferSendVia(supplier, opts.hasLine);
  return auto ? { via: auto, source: "auto" } : undefined;
}

/** 送り方で使う送信の欄 */
export function channelsOf(via: PoSendVia | undefined): PoChannel[] {
  if (via === "fax_mail") return ["fax", "mail"];
  if (via === "fax" || via === "mail" || via === "line") return [via];
  return [];
}

/** 発注書の画面の送信の欄の並び (いつもの送り方が先。ほかは FAX → メール → LINE) */
export function channelOrder(via: PoSendVia | undefined): PoChannel[] {
  const first = channelsOf(via);
  return [...first, ...(["fax", "mail", "line"] as PoChannel[]).filter((c) => !first.includes(c))];
}

/** 送り方に必要な連絡先が仕入先に登録されているか (足りないものの文。LINE はグループでもよいので hasLine を渡す) */
export function sendMethodProblems(via: PoSendVia | undefined, s: Pick<Supplier, "fax" | "email" | "lineId">, hasLine = Boolean(s.lineId)): string[] {
  const out: string[] = [];
  const ch = channelsOf(via);
  if (ch.includes("fax") && !s.fax?.trim()) out.push("FAX 番号が未登録です");
  if (ch.includes("mail") && !s.email?.trim()) out.push("メールアドレスが未登録です");
  if (ch.includes("line") && !hasLine) out.push("LINE が未登録です (発注のトークの連携番号で登録)");
  return out;
}

/**
 * 発注書が送れなかったか (FAX 連携の第 1 段階「送信の結果を材料発注に反映 (送れなかったら赤で表示)」)。
 * まだ送信済みでない発注書 (下書き・発行済み・訂正のあと) の最後の送信の操作が、FAX の失敗・届いたか不明、LINE・メールの失敗・設定なしのとき。
 * 送信中・送信の操作がないときは undefined
 */
export type PoSendTrouble = "failed" | "unknown";

export const PO_SEND_TROUBLE_LABEL: Record<PoSendTrouble, string> = { failed: "送れませんでした", unknown: "届いたか確認が必要です" };

export function poSendTrouble(
  po: Pick<PurchaseOrder, "id" | "status" | "version">,
  faxes: readonly Pick<FaxMessage, "purchaseOrderId" | "direction" | "status" | "at" | "poVersion">[],
  deliveries: readonly Pick<Delivery, "relatedType" | "relatedId" | "status" | "createdAt">[],
): PoSendTrouble | undefined {
  if (po.status !== "draft" && po.status !== "issued") return undefined;
  const tries: { at: string; trouble?: PoSendTrouble }[] = [];
  for (const f of faxes) {
    if (f.purchaseOrderId !== po.id || f.direction !== "outbound") continue;
    if (f.poVersion !== undefined && f.poVersion !== po.version) continue;
    tries.push({ at: f.at, trouble: f.status === "failed" ? "failed" : f.status === "unknown" ? "unknown" : undefined });
  }
  for (const d of deliveries) {
    if (d.relatedType !== "purchase_order" || d.relatedId !== po.id) continue;
    tries.push({ at: d.createdAt, trouble: d.status === "sent" ? undefined : "failed" });
  }
  if (!tries.length) return undefined;
  tries.sort((a, b) => b.at.localeCompare(a.at));
  return tries[0].trouble;
}
