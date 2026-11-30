import type { Database } from "@/lib/db/types";
import type { CostingSheet } from "@/lib/costing/store";
import { makerDocsOf, makerTerms, type MakerDoc, type MakerSearch } from "./store";
import type { PresentUse } from "./partno";

/** 画面に渡す商品資料 (取り込んだ資料・最近の検索・見積の原価の行のメーカー・品番・メーカーの利用条件) */
export interface MakerDocView extends MakerDoc {
  href: string;
  pdf: boolean;
  exists: boolean;
}

export interface MakerPanelData {
  docs: MakerDocView[];
  searches: (MakerSearch & { byName: string })[];
  /** 原価の行のうち メーカー・品番 のあるもの (重ならないように) */
  lines: { id: string; maker: string; partNo: string; name: string }[];
  makers: { name: string; aliases: string[]; present: PresentUse; domains: string[]; termsUrl?: string; note?: string }[];
}

export function docsView(db: Pick<Database, "attachments" | "settings">, costingId: string): MakerDocView[] {
  const atts = new Set(db.attachments.map((a) => a.id));
  return makerDocsOf(db, costingId).docs.map((d) => ({ ...d, href: `/api/attachments/${d.attachmentId}`, pdf: d.contentType === "application/pdf", exists: atts.has(d.attachmentId) }));
}

export function makerPanelData(db: Database, sheet: CostingSheet): MakerPanelData {
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const rec = makerDocsOf(db, sheet.id);
  const seen = new Set<string>();
  const lines = sheet.state.lines
    .filter((l) => l.partNo || l.maker)
    .map((l) => ({ id: l.id, maker: l.maker ?? "", partNo: l.partNo ?? "", name: l.name }))
    .filter((l) => {
      const k = `${l.maker}|${l.partNo}|${l.partNo ? "" : l.name}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 40);
  return {
    docs: docsView(db, sheet.id),
    searches: rec.searches.slice(0, 5).map((s) => ({ ...s, byName: users.get(s.by) ?? "" })),
    lines,
    makers: makerTerms(db).map((m) => ({ name: m.name, aliases: m.aliases, present: m.present, domains: m.domains, termsUrl: m.termsUrl, note: m.note })),
  };
}
