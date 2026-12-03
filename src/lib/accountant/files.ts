import type { Database } from "@/lib/db/types";

/**
 * 税理士へ渡す資料のうち、システムの外の資料 (金融機関の明細の PDF など) の置き場 (月ごと。経理の第 1 段階 2026-12-03)
 * 本体は storage.ts の accountant/<月>/、台帳は settings の id = accountant_files:<YYYY-MM>。見られるのは本部スタッフ・管理者だけ
 */

export const ACCOUNTANT_FILES_PREFIX = "accountant_files:";
export const ACCOUNTANT_EXPORTS_ID = "accountant_exports";

export interface AccountantFile {
  id: string;
  name: string;
  /** 資料の種類 (銀行の明細など) */
  kind: string;
  size: number;
  key: string;
  by: string;
  at: string;
}

export const ACCOUNTANT_FILE_KINDS = ["銀行の明細", "クレジットカードの明細", "領収書・請求書の写し", "その他"] as const;
export const ACCOUNTANT_FILE_EXT = /\.(pdf|xlsx|xls|csv|jpg|jpeg|png|zip|txt|docx)$/i;
export const ACCOUNTANT_FILE_MAX = 4 * 1024 * 1024;

/** 給与台帳はシステムに取り込まず、一括出力にも入れない (お客様のご指示 2026-12-03: 従来どおり税理士事務所へ個別にメールで送る) */
export const PAYROLL_REFUSAL = "給与台帳はシステムに登録しません。税理士事務所へ個別にメールでお送りください。";
export function isPayrollLedger(f: { kind?: string; name: string }): boolean {
  return f.kind === "給与台帳" || /(給与|給料|賃金).{0,10}台帳|台帳.{0,10}(給与|給料|賃金)/.test(f.name.normalize("NFKC"));
}

export function accountantFiles(settings: Database["settings"] | undefined, month: string): AccountantFile[] {
  const v = (settings ?? []).find((s) => s.id === `${ACCOUNTANT_FILES_PREFIX}${month}`)?.value as { files?: AccountantFile[] } | undefined;
  return Array.isArray(v?.files) ? v!.files.filter((f) => f && typeof f.key === "string") : [];
}

/** 出力の記録 (だれが・いつ・どの月を) */
export interface AccountantExport {
  month: string;
  by: string;
  at: string;
  files: number;
}
export function accountantExports(settings: Database["settings"] | undefined): AccountantExport[] {
  const v = (settings ?? []).find((s) => s.id === ACCOUNTANT_EXPORTS_ID)?.value as { list?: AccountantExport[] } | undefined;
  return Array.isArray(v?.list) ? v!.list : [];
}
