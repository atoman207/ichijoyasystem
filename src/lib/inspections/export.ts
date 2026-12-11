import type { XCell, XSheet } from "@/lib/xlsx-write";
import type { InspectionCall, InspectionPhone } from "@/lib/db/types";
import { INSPECTION_RESULT, INSPECTION_STATUS, jstDay, jstTime, type InspectionCampaign, periodText } from "./model";
import { answeredRate, bookedRate, type CallStat, type InspectionStats } from "./stats";

/**
 * 点検電話の Excel・CSV (点検電話 → 集計 の「Excel」「CSV」。/api/inspections)。
 * シート = 電話の一覧 (過去の点検リストと同じ並び + 結果) / 店舗別 / 担当者別 / 日ごと (テレアポ結果入力シートの形)。値は画面と同じ (inspectionStats)
 */

export interface InspectionSheetNames {
  store: (id: string) => string;
  user: (id: string) => string;
  /** 一覧の電話番号 (お客様の今の登録) */
  phones: (c: InspectionCall) => InspectionPhone[];
  /** 点検の予定の日 (あれば) */
  eventDate: (c: InspectionCall) => string | undefined;
}

const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF1FB", align: "center", wrap: true });
const T = (v: string | number | null | undefined): XCell => ({ v: v ?? "", border: true });
const N = (v: number | null | undefined): XCell => ({ v: v ?? "", border: true, align: "right" });
const P = (v: number | null): XCell => ({ v: v === null ? "" : `${v.toFixed(1)}%`, border: true, align: "right" });
const ymd = (d?: string) => (d ? d.replaceAll("-", "/") : "");

export const STAT_HEADERS = ["電話件数", "出た件数", "つながった率", "点検", "受注", "点検・受注率", "留守電", "つながらない", "つながった", "特に対応なし"];

export function statCells(s: CallStat): XCell[] {
  return [N(s.calls), N(s.answered), P(answeredRate(s)), N(s.inspection), N(s.order), P(bookedRate(s)), N(s.voicemail), N(s.noAnswer), N(s.connected), N(s.none)];
}

/** 電話の一覧の 1 行 (CSV と Excel で共通) */
export function callListRow(c: InspectionCall, n: InspectionSheetNames): (string | number)[] {
  const phones = n.phones(c);
  const last = c.attempts[c.attempts.length - 1];
  return [
    n.store(c.storeId),
    c.name,
    c.address ?? "",
    c.postalCode ?? "",
    ymd(c.lastSaleDate),
    ymd(c.firstSaleDate),
    phones[0]?.number ?? "",
    phones[1]?.number ?? "",
    INSPECTION_STATUS[c.status].label,
    c.attempts.length,
    last ? `${ymd(jstDay(last.at))} ${jstTime(last.at)}` : "",
    last ? INSPECTION_RESULT[last.result].label : "",
    last ? n.user(last.by) : "",
    ymd(n.eventDate(c)),
    c.visit ? (c.visit.result === "done" ? "伺った" : "伺えなかった") : "",
    c.attempts.map((a) => a.note).filter(Boolean).join(" / "),
    c.note ?? "",
  ];
}

export const CALL_LIST_HEADERS = ["店舗", "得意先名", "住所", "郵便番号", "最新売上年月日", "初回売上年月日", "電話1", "電話2", "状態", "電話の回数", "かけた日", "反応", "電話した人", "点検の予定", "点検", "内容", "備考"];

export function inspectionSheets(campaign: InspectionCampaign | undefined, calls: InspectionCall[], stats: InspectionStats, names: InspectionSheetNames, today: string, range: { from?: string; to?: string }): XSheet[] {
  const title = `点検電話 ${campaign?.name ?? ""}`.trim();
  const sub = [
    campaign ? `施工時期 ${periodText(campaign.salesFrom, campaign.salesTo)}` : "",
    range.from || range.to ? `電話した日 ${periodText(range.from, range.to)}` : "",
    "出た件数 = お客様と話せた電話 (つながった・点検・受注・特に対応なし)、つながった率 = 出た件数 ÷ 電話件数、点検・受注率 = (点検 + 受注) ÷ 出た件数",
    `出力 ${ymd(today)}`,
  ]
    .filter(Boolean)
    .join("・");

  const list: XSheet = {
    name: "電話の一覧",
    rows: [[{ v: title, bold: true, size: 14 }], [{ v: sub, size: 9 }], [], CALL_LIST_HEADERS.map(H), ...calls.map((c) => callListRow(c, names).map((v) => T(v)))],
    widths: [8, 16, 30, 10, 12, 12, 14, 14, 8, 6, 16, 20, 10, 12, 10, 30, 30],
    page: { paper: 9, orientation: "landscape", fitToWidth: true },
  };

  const storeIds = [...stats.byStore.keys()];
  const byStore: XSheet = {
    name: "店舗別",
    rows: [
      [{ v: `${title} 店舗別`, bold: true, size: 14 }],
      [{ v: sub, size: 9 }],
      [],
      ["店舗", ...STAT_HEADERS, "対象", "未対応", "かけ直し", "済み", "点検の予定", "伺った"].map(H),
      ...storeIds.map((id) => {
        const c = stats.countsByStore.get(id);
        return [T(names.store(id)), ...statCells(stats.byStore.get(id)!), N(c?.targets), N(c?.todo), N(c?.retry), N(c?.done), N(c?.booked), N(c?.visited)];
      }),
      [T("合計"), ...statCells(stats.total), N(stats.counts.targets), N(stats.counts.todo), N(stats.counts.retry), N(stats.counts.done), N(stats.counts.booked), N(stats.counts.visited)],
    ],
    widths: [12, ...STAT_HEADERS.map(() => 10), 8, 8, 8, 8, 10, 8],
  };

  const byUser: XSheet = {
    name: "担当者別",
    rows: [
      [{ v: `${title} 担当者別`, bold: true, size: 14 }],
      [{ v: `${sub}・点検の予定・伺った = 予定表の「点検の電話をした人」`, size: 9 }],
      [],
      ["電話した人", ...STAT_HEADERS, "点検の予定", "伺った"].map(H),
      ...[...stats.byUser.entries()].map(([id, s]) => {
        const v = stats.visitsByUser.get(id);
        return [T(names.user(id)), ...statCells(s), N(v?.booked ?? 0), N(v?.visited ?? 0)];
      }),
    ],
    widths: [14, ...STAT_HEADERS.map(() => 10), 10, 8],
  };

  const byDay: XSheet = {
    name: "日ごと",
    rows: [
      [{ v: `${title} 日ごと`, bold: true, size: 14 }],
      [{ v: sub, size: 9 }],
      [],
      ["日付", "店舗", "電話した人", ...STAT_HEADERS].map(H),
      ...stats.byDay.map((r) => [T(ymd(r.day)), T(names.store(r.storeId)), T(names.user(r.userId)), ...statCells(r.stat)]),
    ],
    widths: [12, 10, 14, ...STAT_HEADERS.map(() => 10)],
  };

  return [list, byStore, byUser, byDay];
}
