import "server-only";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import { FAX_LINES_ID, faxLines, lineLabel, type FaxLine } from "./lines";

/** 店舗の FAX 番号を保存する (画面の「番号の台帳」と開発担当の手直し /api/cron/data-fix?task=fax-lines で共通。変更履歴を残す) */
export async function writeFaxLines(userId: string, lines: FaxLine[]): Promise<string> {
  return mutate((db) => {
    const before = faxLines(db);
    const label = (ls: FaxLine[]) => ls.map((l) => `${db.stores.find((s) => s.id === l.storeId)?.name ?? l.storeId} ${lineLabel(l)}`).join("・") || "(なし)";
    if (JSON.stringify(before) === JSON.stringify(lines)) return "変更はありませんでした";
    const now = nowIso();
    const value = { lines: lines.map((l) => ({ storeId: l.storeId, number: l.number, ...(l.written ? { written: l.written } : {}) })) };
    const i = db.settings.findIndex((s) => s.id === FAX_LINES_ID);
    if (i >= 0) db.settings[i] = { ...db.settings[i], value, updatedBy: userId, updatedAt: now };
    else db.settings.push({ id: FAX_LINES_ID, value, updatedBy: userId, updatedAt: now });
    addAudit(db, { userId, action: "update", entity: "settings", entityId: FAX_LINES_ID, entityLabel: "店舗の FAX 番号", summary: `店舗の FAX 番号を変更 (${label(lines)})`, changes: [{ field: "lines", before: label(before), after: label(lines) }] });
    return `店舗の FAX 番号を保存しました (${lines.length} 件)`;
  });
}
