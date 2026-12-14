import type { KnowledgeEntry, KnowledgeMeeting, KnowledgeVisibility, MeetingKind, MeetingTask } from "@/lib/db/types";
import { countHits, findTerms, hasAllTerms, hitSnippet } from "@/lib/text-find";

/**
 * 議事録 (2026-12-11。画面 /minutes)
 * ------------------------------------------------------------
 * 1 回の会議 = 社内資料 1 件 (分類「議事録・決定事項」・日付 recordDate = 会議の日・項目は KnowledgeEntry.meeting)。
 * 本文 (body) は項目から作る (AI アシスタントが「いつ・どんな話をしたか」を日付つきで答えられるように)。
 * 8,000 文字より長い会議は部分に分け、同じ meeting.key でつなぐ。
 * 過去の議事録 (資料庫の「議事録.xlsx」) は会議ごとの節から取り込む (groupMinutesChunks。registry/promote.ts の minutes の指定)。
 * import は型と text-find.ts だけ (画面・サーバー・テストで共通)
 */

export const MINUTES_CATEGORY = "議事録・決定事項";
/** 1 件の社内資料の本文の長さ (registry/promote.ts の KNOWLEDGE_ENTRY_MAX と同じ) */
export const MINUTES_ENTRY_MAX = 8000;

export const MEETING_KINDS: MeetingKind[] = ["general", "managers", "store", "training", "other"];
export const MEETING_KIND_LABEL: Record<MeetingKind, string> = { general: "全体会議", managers: "店長会議", store: "店舗会議", training: "研修", other: "その他" };

/** 会議の種類 (会議名から) */
export function meetingKindOf(name: string): MeetingKind {
  const n = name.normalize("NFKC");
  if (/全体会議|全社会議/.test(n)) return "general";
  if (/店長会議/.test(n)) return "managers";
  if (/研修/.test(n)) return "training";
  if (/店舗会議|^(合志|中央|西|玉名)店/.test(n)) return "store";
  return "other";
}

function iso(y: number, m: number, d: number): string | undefined {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return undefined;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return undefined;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 文の中の最初の日付 (2026-07-01 / 2026年7月1日 / 2026.7.1 / 2026/7/1) */
export function parseDateText(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const t = s.normalize("NFKC");
  const m = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/.exec(t);
  return m ? iso(+m[1], +m[2], +m[3]) : undefined;
}

/** 見出しの日付 (2026.7.1 / 2023.1/5 / 2026.1.28～30 / 2025.1.14～1.16)。2026-07-01 のような書き方は見出しにしない (宿題の期限など) */
const HEADING_DATE = /(\d{4})\s*\.\s*(\d{1,2})\s*[./]\s*(\d{1,2})(?:\s*[～~〜]\s*(?:(\d{1,2})\s*[./]\s*)?(\d{1,2}))?/;

/** 会議の見出し (「全体会議　2026.7.1」)。日付のない見出しは null */
export function parseMeetingHeading(heading: string): { name: string; date: string; endDate?: string; note?: string } | null {
  const h = heading.normalize("NFKC").replace(/\s+/g, " ").trim();
  const m = HEADING_DATE.exec(h);
  if (!m) return null;
  const date = iso(+m[1], +m[2], +m[3]);
  if (!date) return null;
  const endDate = m[5] ? iso(+m[1], m[4] ? +m[4] : +m[2], +m[5]) : undefined;
  const before = h.slice(0, m.index).trim().replace(/[\s:：、,]+$/, "");
  const after = h.slice(m.index + m[0].length).trim();
  // 日付が先の見出し (「2021.7.2 全体会議」) は、後ろの言葉が会議名
  const name = before || (after && !/^→/.test(after) ? after : "会議");
  const note = before || /^→/.test(after) ? after || undefined : undefined;
  return { name, date, ...(endDate && endDate > date ? { endDate } : {}), ...(note ? { note } : {}) };
}

/** 画面・タイトルの日付 (2026.7.1 / 2026.1.28～30) */
export function meetingDateLabel(date?: string, endDate?: string): string {
  if (!date) return "";
  const [y, m, d] = date.split("-").map(Number);
  const head = `${y}.${m}.${d}`;
  if (!endDate || endDate <= date) return head;
  const [y2, m2, d2] = endDate.split("-").map(Number);
  if (y2 !== y) return `${head}～${y2}.${m2}.${d2}`;
  return m2 === m ? `${head}～${d2}` : `${head}～${m2}.${d2}`;
}

/** 社内資料のタイトル (議事録「全体会議　2026.7.1」 (1/2)) */
export function minutesTitle(m: Pick<KnowledgeMeeting, "name" | "date" | "endDate"> & { part?: number; parts?: number }): string {
  const label = meetingDateLabel(m.date, m.endDate);
  const parts = m.parts ?? 1;
  return `議事録「${m.name}${label ? `　${label}` : ""}」${parts > 1 ? ` (${m.part ?? 1}/${parts})` : ""}`.slice(0, 200);
}

export function minutesTags(kind: MeetingKind): string[] {
  return ["議事録", MEETING_KIND_LABEL[kind]];
}

/** 議事録の項目 (1 回の会議) */
export interface MeetingFields {
  name: string;
  date?: string;
  endDate?: string;
  kind: MeetingKind;
  place?: string;
  attendees?: string;
  agenda?: string;
  decisions?: string;
  tasks?: MeetingTask[];
  text?: string;
}

export function cleanTasks(tasks: MeetingTask[] | undefined): MeetingTask[] {
  const out: MeetingTask[] = [];
  for (const t of tasks ?? []) {
    const task = (t.task ?? "").trim().slice(0, 300);
    if (!task) continue;
    const owner = (t.owner ?? "").trim().slice(0, 60);
    const due = (t.due ?? "").trim().slice(0, 60);
    out.push({ task, ...(owner ? { owner } : {}), ...(due ? { due } : {}) });
    if (out.length >= 50) break;
  }
  return out;
}

export function taskLine(t: MeetingTask): string {
  const extra = [t.owner ? `担当: ${t.owner}` : "", t.due ? `期限: ${t.due}` : ""].filter(Boolean).join("・");
  return `・${t.task}${extra ? ` (${extra})` : ""}`;
}

function jaDate(date?: string, endDate?: string): string {
  if (!date) return "";
  const [y, m, d] = date.split("-").map(Number);
  const head = `${y}年${m}月${d}日`;
  if (!endDate || endDate <= date) return head;
  const [y2, m2, d2] = endDate.split("-").map(Number);
  return `${head}～${y2 !== y ? `${y2}年` : ""}${m2 !== m || y2 !== y ? `${m2}月` : ""}${d2}日`;
}

/** 本文の頭の項目 (会議名・日付・種類・場所・参加者・議題・決定事項・宿題) */
export function minutesHeader(f: MeetingFields): string {
  const lines = [`会議名: ${f.name}`];
  if (f.date) lines.push(`日付: ${jaDate(f.date, f.endDate)}`);
  lines.push(`種類: ${MEETING_KIND_LABEL[f.kind]}`);
  if (f.place?.trim()) lines.push(`場所: ${f.place.trim()}`);
  if (f.attendees?.trim()) lines.push(`参加者: ${f.attendees.trim()}`);
  const blocks: string[] = [lines.join("\n")];
  if (f.agenda?.trim()) blocks.push(`■ 議題\n${f.agenda.trim()}`);
  if (f.decisions?.trim()) blocks.push(`■ 決定事項\n${f.decisions.trim()}`);
  const tasks = cleanTasks(f.tasks);
  if (tasks.length) blocks.push(`■ 宿題 (担当・期限)\n${tasks.map(taskLine).join("\n")}`);
  return blocks.join("\n\n");
}

/** 長い文を改行のところで分ける (最初の部分は firstRoom 文字まで・あとは room 文字まで) */
export function splitText(text: string, firstRoom: number, room: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  let cap = Math.max(500, firstRoom);
  while (rest) {
    if (rest.length <= cap) {
      out.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("\n", cap);
    if (cut < cap / 2) cut = cap;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
    cap = room;
    if (out.length >= 40) {
      out[out.length - 1] += `\n${rest}`;
      break;
    }
  }
  return out.length ? out : [""];
}

export interface MinutesPartDraft {
  title: string;
  body: string;
  recordDate?: string;
  tags: string[];
  meeting: KnowledgeMeeting;
}

/** 1 回の会議の社内資料 (長い会議は部分に分ける)。key = 部分をつなぐ印 */
export function minutesParts(f: MeetingFields, key: string, origin?: string): MinutesPartDraft[] {
  const header = minutesHeader(f);
  const text = (f.text ?? "").trim();
  const headLen = header.length + "\n\n■ 内容\n".length;
  const pieces = text ? splitText(text, MINUTES_ENTRY_MAX - headLen - 40, MINUTES_ENTRY_MAX - 120) : [""];
  const parts = pieces.length;
  const tasks = cleanTasks(f.tasks);
  return pieces.map((piece, i) => {
    const part = i + 1;
    const meeting: KnowledgeMeeting = {
      key,
      name: f.name,
      ...(f.date ? { date: f.date } : {}),
      ...(f.endDate ? { endDate: f.endDate } : {}),
      kind: f.kind,
      ...(f.place?.trim() ? { place: f.place.trim() } : {}),
      ...(f.attendees?.trim() ? { attendees: f.attendees.trim() } : {}),
      ...(part === 1 && f.agenda?.trim() ? { agenda: f.agenda.trim() } : {}),
      ...(part === 1 && f.decisions?.trim() ? { decisions: f.decisions.trim() } : {}),
      ...(part === 1 && tasks.length ? { tasks } : {}),
      ...(piece ? { text: piece } : {}),
      part,
      parts,
      ...(origin ? { origin } : {}),
    };
    const title = minutesTitle({ ...meeting, part, parts });
    const body = part === 1 ? `${header}${piece ? `\n\n■ 内容\n${piece}` : ""}` : `${minutesTitle({ ...meeting, part: 1, parts: 1 })} の続き (${part}/${parts})\n\n${piece}`;
    return { title, body, ...(f.date ? { recordDate: f.date } : {}), tags: minutesTags(f.kind), meeting };
  });
}

/* ================================================================== */
/* 資料庫の議事録から取り込む                                              */
/* ================================================================== */

export interface MinutesChunkLike {
  seq: number;
  section: string;
  part: number;
  body: string;
  recordDate?: string;
  visibility: KnowledgeVisibility;
}

export interface ImportedMeeting extends MeetingFields {
  /** 最初の節の番号 (社内資料の取込元 material:<資料>#<番号>) */
  firstSeq: number;
  seqs: number[];
  /** 元の見出し */
  heading: string;
  visibility: KnowledgeVisibility;
}

const VIS_RANK: Record<KnowledgeVisibility, number> = { all: 0, manager: 1, hq: 2, admin: 3 };
const narrower = (a: KnowledgeVisibility, b: KnowledgeVisibility): KnowledgeVisibility => (VIS_RANK[a] >= VIS_RANK[b] ? a : b);

/** まとめの形の会議の見出し (「07-01 店舗会議: 価格改定、…」) */
const SUMMARY_TITLE = /^(\d{1,2})-(\d{1,2})\s+(\S.*)$/;
const DATE_HEADING = /^日付\s*[:：]\s*(.+)$/;

/** 文の終わりにある、次の会議の見出し (見出しの行から最後まで 3 行まで) */
function tailTitle(text: string): { title: string; rest: string; moved: string } | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 3); i--) {
    const m = SUMMARY_TITLE.exec(lines[i].normalize("NFKC").trim());
    if (m) return { title: m[3].trim(), rest: lines.slice(0, i).join("\n").trimEnd(), moved: lines.slice(i + 1).join("\n").trim() };
  }
  return null;
}

function nameFromSummaryTitle(title: string): string {
  const t = title.replace(/\s+/g, " ").trim();
  const m = /^(.+?)\s*[:：]\s*(.+)$/.exec(t);
  return (m ? `${m[1]}（${m[2]}）` : t).slice(0, 120);
}

/** 本文の中の宿題 (「…［担当：店舗責任者、期限：2026-07-15］」) */
export function tasksInText(text: string): MeetingTask[] {
  const out: MeetingTask[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const m = /^[・\-\s]*(.+?)\s*[［\[]\s*担当\s*[:：]\s*([^、，,］\]]+?)\s*(?:[、，,]\s*期限\s*[:：]\s*([^］\]]+?))?\s*[］\]]\s*$/.exec(line);
    if (m) out.push({ task: m[1].trim(), owner: m[2].trim(), ...(m[3] ? { due: m[3].trim() } : {}) });
  }
  return cleanTasks(out);
}

/** 本文の中の決定事項 (「決定事項」の行のあと、次の見出しまで) */
export function decisionsInText(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let on = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^決定事項\s*[:：]?$/.test(line)) {
      on = true;
      continue;
    }
    if (on && (!line || /^(アクションアイテム|トピック\s*\d|議論の要点|\d+\.\s|【)/.test(line))) {
      on = false;
      continue;
    }
    if (on && !out.includes(`・${line.replace(/^[・\-]\s*/, "")}`)) out.push(`・${line.replace(/^[・\-]\s*/, "")}`);
  }
  return out.join("\n");
}

function attendeesInText(text: string): string | undefined {
  const m = /^参加者\s*[:：]\s*(.+)$/m.exec(text);
  return m?.[1].trim().slice(0, 300) || undefined;
}

/** 表計算に書いた議事録の文を読みやすくする: 行の先頭の空のセルの印「| 」を外し、空のセルが 4 つ以上続くところは 1 つの区切りにする */
function tidySheetText(text: string): string {
  return text
    .split("\n")
    .map((l) => l.replace(/^\|\s*/, "").replace(/(?:\s*\|){5,}\s*/g, " | ").trimEnd())
    .join("\n")
    .trim();
}

/** 見出しの行を本文から外す (最初の行が見出しと同じとき) */
function dropHeadingLine(body: string, heading: string): string {
  const lines = body.split("\n");
  const first = (lines[0] ?? "").replace(/^\|\s*/, "").normalize("NFKC").replace(/\s+/g, " ").trim();
  const h = heading.normalize("NFKC").replace(/\s+/g, " ").trim();
  return first === h ? lines.slice(1).join("\n").trim() : body.trim();
}

/**
 * 資料庫の議事録の節を会議ごとにまとめる。
 * - 「全体会議　2026.7.1」のような見出し (年.月.日) の節 = 1 回の会議 (分かれた部分はつなぐ)
 * - 「日付： 2026-07-01」の節 = まとめの形の会議 (見出しは前の節の終わりか「(はじめに)」の「07-01 店舗会議: …」)。
 *   次の会議までの節 (宿題・日付の入った文で分かれたもの) はその会議につなぐ
 * - 書き方の注意だけの「(はじめに)」は取り込まない
 */
export function groupMinutesChunks(chunks: MinutesChunkLike[]): { meetings: ImportedMeeting[]; skipped: { seq: number; section: string; reason: string }[] } {
  const meetings: (ImportedMeeting & { summary: boolean })[] = [];
  const skipped: { seq: number; section: string; reason: string }[] = [];
  let cur: (ImportedMeeting & { summary: boolean }) | null = null;
  let pendingTitle: { title: string; moved: string } | null = null;
  const sorted = [...chunks].sort((a, b) => a.seq - b.seq);
  for (const c of sorted) {
    const heading = c.section.trim();
    const body = c.body.trim();
    if (/\(はじめに\)$/.test(heading)) {
      const t = tailTitle(body);
      if (t && !t.rest.trim()) pendingTitle = { title: t.title, moved: t.moved };
      else skipped.push({ seq: c.seq, section: heading, reason: body.length < 200 ? "議事録の書き方の注意" : "会議の見出しのない文" });
      cur = null;
      continue;
    }
    if (c.part > 1 && cur && cur.heading === heading) {
      cur.text = `${cur.text}\n${body}`.trim();
      cur.seqs.push(c.seq);
      cur.visibility = narrower(cur.visibility, c.visibility);
      continue;
    }
    const dm = DATE_HEADING.exec(heading.normalize("NFKC"));
    const hd: ReturnType<typeof parseMeetingHeading> = dm ? null : parseMeetingHeading(heading);
    if (dm) {
      let title = pendingTitle;
      pendingTitle = null;
      if (!title && cur) {
        const t = tailTitle(cur.text ?? "");
        if (t) {
          cur.text = t.rest;
          title = { title: t.title, moved: t.moved };
        }
      }
      const name = title ? nameFromSummaryTitle(title.title) : "会議";
      cur = {
        name,
        date: parseDateText(dm[1]) ?? c.recordDate,
        kind: meetingKindOf(name),
        text: [title?.moved, body].filter(Boolean).join("\n"),
        firstSeq: c.seq,
        seqs: [c.seq],
        heading,
        visibility: c.visibility,
        summary: true,
      };
      meetings.push(cur);
      continue;
    }
    if (hd) {
      pendingTitle = null;
      let text = dropHeadingLine(body, heading);
      let place: string | undefined;
      if (hd.note) {
        if (/^→/.test(hd.note)) text = `${hd.note}\n${text}`.trim();
        else place = hd.note;
      }
      cur = { name: hd.name, date: hd.date, ...(hd.endDate ? { endDate: hd.endDate } : {}), kind: meetingKindOf(hd.name), ...(place ? { place } : {}), text, firstSeq: c.seq, seqs: [c.seq], heading, visibility: c.visibility, summary: false };
      meetings.push(cur);
      continue;
    }
    if (cur) {
      cur.text = `${cur.text}\n${body}`.trim();
      cur.seqs.push(c.seq);
      cur.visibility = narrower(cur.visibility, c.visibility);
      continue;
    }
    skipped.push({ seq: c.seq, section: heading, reason: "会議の見出しがない" });
  }
  for (const m of meetings) if (!m.summary) m.text = tidySheetText(m.text ?? "");
  // まとめの形の会議は、本文から参加者・決定事項・宿題を取り出す (本文はそのまま残す)
  for (const m of meetings) {
    if (!m.summary) continue;
    m.attendees = attendeesInText(m.text ?? "");
    m.decisions = decisionsInText(m.text ?? "") || undefined;
    const tasks = tasksInText(m.text ?? "");
    if (tasks.length) m.tasks = tasks;
  }
  const out: ImportedMeeting[] = meetings.map((m) => {
    const copy: Partial<typeof m> = { ...m };
    delete copy.summary;
    return copy as ImportedMeeting;
  });
  return { meetings: out, skipped };
}

/* ================================================================== */
/* 社内資料 → 会議の一覧                                                  */
/* ================================================================== */

export interface Meeting {
  key: string;
  /** 部分の社内資料 (部分の順) */
  entries: KnowledgeEntry[];
  /** 最初の部分の社内資料の ID (画面の /minutes/<ID>) */
  id: string;
  name: string;
  date?: string;
  endDate?: string;
  kind: MeetingKind;
  place?: string;
  attendees?: string;
  agenda?: string;
  decisions?: string;
  tasks: MeetingTask[];
  /** 本文 (部分をつないだもの) */
  text: string;
  visibility: KnowledgeVisibility;
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt: string;
  origin?: string;
  /** 資料庫から取り込んだ会議 (sourceRef = material:…) */
  fromMaterials: boolean;
}

/** 議事録の社内資料を会議ごとにまとめる (新しい順) */
export function meetingsOf(entries: KnowledgeEntry[]): Meeting[] {
  const by = new Map<string, KnowledgeEntry[]>();
  for (const k of entries) {
    if (!k.meeting?.key) continue;
    const list = by.get(k.meeting.key) ?? [];
    list.push(k);
    by.set(k.meeting.key, list);
  }
  const out: Meeting[] = [];
  for (const [key, list] of by) {
    list.sort((a, b) => (a.meeting!.part ?? 1) - (b.meeting!.part ?? 1));
    const first = list[0];
    const m = first.meeting!;
    out.push({
      key,
      entries: list,
      id: first.id,
      name: m.name,
      date: m.date ?? first.recordDate,
      endDate: m.endDate,
      kind: m.kind ?? meetingKindOf(m.name),
      place: m.place,
      attendees: m.attendees,
      agenda: m.agenda,
      decisions: m.decisions,
      tasks: m.tasks ?? [],
      text: list.map((k) => k.meeting?.text ?? "").filter(Boolean).join("\n"),
      visibility: list.reduce<KnowledgeVisibility>((v, k) => narrower(v, k.visibility ?? "all"), "all"),
      active: list.some((k) => k.active),
      createdBy: first.createdBy,
      createdAt: first.createdAt,
      updatedBy: list.reduce<KnowledgeEntry>((a, b) => (b.updatedAt > a.updatedAt ? b : a), first).updatedBy,
      updatedAt: list.reduce((a, k) => (k.updatedAt > a ? k.updatedAt : a), first.updatedAt),
      origin: m.origin,
      fromMaterials: Boolean(first.sourceRef?.startsWith("material:")),
    });
  }
  return out.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.updatedAt.localeCompare(a.updatedAt));
}

/** 探す文 (会議名・場所・参加者・議題・決定事項・宿題・本文) */
export function meetingSearchText(m: Meeting): string {
  return [m.name, m.place, m.attendees, m.agenda, m.decisions, m.tasks.map(taskLine).join("\n"), m.text].filter(Boolean).join("\n");
}

export function meetingYears(meetings: Meeting[]): number[] {
  return [...new Set(meetings.map((m) => Number((m.date ?? "").slice(0, 4))).filter((y) => y > 0))].sort((a, b) => b - a);
}

export interface MeetingHit {
  meeting: Meeting;
  snippet: string;
  hits: number;
}

/** 一覧の絞り込み (年・種類・言葉)。言葉があれば該当箇所と当たった数を返す (並びは新しい順のまま) */
export function searchMeetings(meetings: Meeting[], f: { q?: string; year?: number; kind?: MeetingKind }): MeetingHit[] {
  const terms = findTerms(f.q);
  const out: MeetingHit[] = [];
  for (const m of meetings) {
    if (f.year && !(m.date ?? "").startsWith(String(f.year))) continue;
    if (f.kind && m.kind !== f.kind) continue;
    const text = meetingSearchText(m);
    if (!hasAllTerms(text, terms)) continue;
    const decisions = [m.decisions, m.tasks.map(taskLine).join("\n")].filter(Boolean).join("\n");
    const snippetFrom = terms.length ? text : decisions || m.agenda || m.text;
    out.push({ meeting: m, snippet: hitSnippet(snippetFrom ?? "", terms, 60), hits: terms.length ? countHits(text, terms) : 0 });
  }
  return out;
}

/* ================================================================== */
/* メモ・録音から AI で下書き                                            */
/* ================================================================== */

export interface MinutesDraft {
  name: string;
  date: string;
  attendees: string;
  agenda: string;
  decisions: string;
  tasks: MeetingTask[];
  text: string;
}

export const MINUTES_DRAFT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "date", "attendees", "agenda", "decisions", "tasks", "text"],
  properties: {
    name: { type: "string", description: "会議名 (メモに書いてあれば。なければ空)" },
    date: { type: "string", description: "会議の日 YYYY-MM-DD (メモに書いてあれば。なければ空)" },
    attendees: { type: "string", description: "参加者 (読点で区切る。分からなければ空)" },
    agenda: { type: "string", description: "議題 (1 行 1 つ。行の頭に「・」)" },
    decisions: { type: "string", description: "決定事項 (決まったことだけ。1 行 1 つ。行の頭に「・」)" },
    tasks: {
      type: "array",
      description: "宿題 (誰が・いつまでに・何をするか)",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["task", "owner", "due"],
        properties: { task: { type: "string" }, owner: { type: "string", description: "担当 (分からなければ空)" }, due: { type: "string", description: "期限 (YYYY-MM-DD か書かれた言葉。分からなければ空)" } },
      },
    },
    text: { type: "string", description: "話し合った内容の要点 (議題ごとに見出し「【…】」と箇条書き)" },
  },
} as const;

/** AI の答えを下書きの形にそろえる (足りない値は空) */
export function cleanMinutesDraft(raw: unknown): MinutesDraft {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const s = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const tasks = Array.isArray(r.tasks) ? (r.tasks as Record<string, unknown>[]).map((t) => ({ task: s(t?.task, 300), owner: s(t?.owner, 60), due: s(t?.due, 60) })) : [];
  return {
    name: s(r.name, 120),
    date: parseDateText(s(r.date, 30)) ?? "",
    attendees: s(r.attendees, 300),
    agenda: s(r.agenda, 3000),
    decisions: s(r.decisions, 4000),
    tasks: cleanTasks(tasks),
    text: s(r.text, 20000),
  };
}
