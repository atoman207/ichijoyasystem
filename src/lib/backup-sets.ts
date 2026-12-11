/**
 * バックアップのファイルを「1 回の実行 (run)」と「日付」にまとめる (import なし。画面・ダウンロード・テストで共通)
 * ------------------------------------------------------------
 * deploy/backup.sh は 1 回の実行で同じ日時 (STAMP = YYYYMMDD-HHMMSS。サーバーの時刻 = 日本時間) のファイルを作る:
 *   db/ichijoya-<日時>[-manual など].dump   業務データ (Supabase。pg_dump のカスタム形式)
 *   chatbot/chatbot-<日時>.sqlite           チャットボット (相談の履歴・蓄えた回答)
 *   chatbot/chat-<日時>.sqlite              社内チャット (チャンネル・DM)
 *   chatbot/materials-<日時>.sqlite         データ台帳の資料庫
 *   chatbot/push-<日時>.sqlite              プッシュ通知の端末の登録
 *   chatbot/push-vapid.json                 プッシュ通知の鍵 (日時なし。いつも最新の 1 つ)
 * 管理者が日付を選ぶと、その日のいちばん新しい実行 (業務データのあるもの) を 1 つの ZIP にしてダウンロードする
 * (src/lib/backup.ts の backupSetArchive・/api/backups/download?kind=set)。
 * VPS の写し (ichijoya-data.sqlite) は Supabase から作り直せるためバックアップの対象外
 */

export type BackupPartKind = "db" | "chatbot" | "chat" | "materials" | "push";

export interface BackupPartDef {
  kind: BackupPartKind;
  folder: "db" | "chatbot";
  re: RegExp;
  label: string;
  note: string;
}

/** 並び = ZIP の中の順・画面の順 (業務データが先) */
export const BACKUP_PARTS: BackupPartDef[] = [
  { kind: "db", folder: "db", re: /^ichijoya-(\d{8}-\d{6})((?:-[\w]+)*)\.dump$/, label: "業務データ", note: "顧客・案件・見積・受注・請求・入金・予定などすべての業務データ (データベースの形式 .dump)" },
  { kind: "chatbot", folder: "chatbot", re: /^chatbot-(\d{8}-\d{6})\.sqlite$/, label: "チャットボット", note: "「質問する」の相談の履歴・蓄えた回答 (.sqlite)" },
  { kind: "chat", folder: "chatbot", re: /^chat-(\d{8}-\d{6})\.sqlite$/, label: "社内チャット", note: "チャンネル・DM のメッセージ (.sqlite)" },
  { kind: "materials", folder: "chatbot", re: /^materials-(\d{8}-\d{6})\.sqlite$/, label: "資料庫", note: "データ台帳の資料庫 (.sqlite)" },
  { kind: "push", folder: "chatbot", re: /^push-(\d{8}-\d{6})\.sqlite$/, label: "プッシュ通知", note: "プッシュ通知を受け取る端末の登録 (.sqlite)" },
];

/** プッシュ通知の鍵 (日時なし。ZIP には今の鍵を入れる) */
export const VAPID_FILE = "push-vapid.json";

export interface BackupFileInfo {
  name: string;
  bytes: number;
}

export interface BackupPart {
  kind: BackupPartKind;
  folder: "db" | "chatbot";
  name: string;
  bytes: number;
  label: string;
}

export interface BackupRun {
  /** 実行の日時の印 (20261211-033001)。ダウンロードの指定に使う */
  stamp: string;
  /** 日付 (2026-12-11。日本時間) */
  date: string;
  /** 時刻 (03:30) */
  time: string;
  /** 日時 (ISO。+09:00) */
  at: string;
  /** 手動の実行か (業務データのファイル名の -manual、または 3:30 以外の時刻) */
  manual: boolean;
  /** 業務データ (データベース) のファイルがあるか (なければ業務データのバックアップに失敗した実行) */
  complete: boolean;
  parts: BackupPart[];
  bytes: number;
}

export interface BackupDay {
  date: string;
  runs: BackupRun[];
  /** 日付を選んだときにダウンロードする実行 (業務データのある、いちばん新しい実行) */
  pick: BackupRun;
}

const STAMP_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/;

export function isStamp(s: string): boolean {
  const m = s.match(STAMP_RE);
  if (!m) return false;
  const [, y, mo, d, h, mi, se] = m.map(Number);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59 && se <= 59 && y >= 2000;
}

export function isBackupDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && isStamp(`${s.replace(/-/g, "")}-000000`);
}

function stampParts(stamp: string): { date: string; time: string; at: string } {
  const m = stamp.match(STAMP_RE)!;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  return { date, time: `${m[4]}:${m[5]}`, at: `${date}T${m[4]}:${m[5]}:${m[6]}+09:00` };
}

/** 自動の実行は毎日 3:30 (deploy/backup.sh の cron)。ファイル名に manual があれば手動 */
function isManual(stamp: string, dbSuffix: string | undefined): boolean {
  if (dbSuffix && /manual/.test(dbSuffix)) return true;
  return !stamp.slice(9).startsWith("0330");
}

/** フォルダーごとのファイル名と大きさ → 実行の一覧 (新しい順) */
export function groupBackupRuns(files: { db: BackupFileInfo[]; chatbot: BackupFileInfo[] }): BackupRun[] {
  const runs = new Map<string, { parts: BackupPart[]; dbSuffix?: string }>();
  for (const def of BACKUP_PARTS) {
    for (const f of files[def.folder]) {
      const m = f.name.match(def.re);
      if (!m || !isStamp(m[1])) continue;
      const r = runs.get(m[1]) ?? { parts: [] };
      // 同じ実行に同じ種類のファイルが 2 つあることはないが、あれば最初の 1 つ
      if (r.parts.some((p) => p.kind === def.kind)) continue;
      r.parts.push({ kind: def.kind, folder: def.folder, name: f.name, bytes: f.bytes, label: def.label });
      if (def.kind === "db") r.dbSuffix = m[2] ?? "";
      runs.set(m[1], r);
    }
  }
  const order = new Map(BACKUP_PARTS.map((d, i) => [d.kind, i]));
  return [...runs.entries()]
    .map(([stamp, r]) => {
      const parts = r.parts.sort((a, b) => (order.get(a.kind) ?? 0) - (order.get(b.kind) ?? 0));
      return {
        stamp,
        ...stampParts(stamp),
        manual: isManual(stamp, r.dbSuffix),
        complete: parts.some((p) => p.kind === "db"),
        parts,
        bytes: parts.reduce((s, p) => s + p.bytes, 0),
      };
    })
    .sort((a, b) => b.stamp.localeCompare(a.stamp));
}

/** 実行の一覧 → 日付ごと (新しい日付から)。日付を選んだときは pick をダウンロードする */
export function groupBackupDays(runs: BackupRun[]): BackupDay[] {
  const days = new Map<string, BackupRun[]>();
  for (const r of runs) days.set(r.date, [...(days.get(r.date) ?? []), r]);
  return [...days.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, list]) => {
      const sorted = [...list].sort((a, b) => b.stamp.localeCompare(a.stamp));
      return { date, runs: sorted, pick: sorted.find((r) => r.complete) ?? sorted[0] };
    });
}

/** 選んだ日付のバックアップがないとき、近い日付 (前の日・後の日) を案内する */
export function nearestBackupDays(days: BackupDay[], date: string): { before?: string; after?: string } {
  const before = days.find((d) => d.date < date)?.date;
  const after = [...days].reverse().find((d) => d.date > date)?.date;
  return { before, after };
}

/** ダウンロードのファイル名 (ichijoya-backup-20261211-033001.zip) */
export function backupSetFileName(stamp: string): string {
  return `ichijoya-backup-${stamp}.zip`;
}

/** 「2026年12月11日 3:30 (自動)」 */
export function backupRunLabel(r: Pick<BackupRun, "date" | "time" | "manual">): string {
  const [y, m, d] = r.date.split("-").map(Number);
  const [h, mi] = r.time.split(":");
  return `${y}年${m}月${d}日 ${Number(h)}:${mi} (${r.manual ? "手動" : "自動"})`;
}

// ---- ダウンロードの記録 (変更履歴の export・entityId = backup:<ファイル名> から作る) ----

export interface BackupLogRow {
  id: string;
  at: string;
  userId: string;
  userName: string;
  /** 内容 (データベース一式 / データベース / 添付ファイル・写真 (一式) など) */
  label: string;
  /** どの日のバックアップか (ファイル名から。添付ファイル一式はダウンロードした日) */
  backupDate?: string;
  file: string;
  summary: string;
}

interface AuditLike {
  id: string;
  at: string;
  userId: string;
  action: string;
  entity: string;
  entityId: string;
  entityLabel: string;
  summary: string;
}

/** ファイル名の日時の印 → 日付 (2026-12-11)。印がなければ undefined */
export function backupDateOfFile(file: string): string | undefined {
  const m = file.match(/(\d{8})-(\d{6})/);
  if (!m || !isStamp(`${m[1]}-${m[2]}`)) return undefined;
  return `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
}

/** バックアップのダウンロードの記録 (新しい順) */
export function backupDownloadLog(logs: AuditLike[], userName: (id: string) => string, limit = 20): BackupLogRow[] {
  const rows: BackupLogRow[] = [];
  for (let i = logs.length - 1; i >= 0 && rows.length < limit; i--) {
    const l = logs[i];
    if (l.action !== "export" || l.entity !== "data" || !l.entityId.startsWith("backup:")) continue;
    const file = l.entityId.slice("backup:".length);
    const label = l.entityLabel.replace(/^バックアップ\s*\(/, "").replace(/\)$/, "") || "バックアップ";
    rows.push({ id: l.id, at: l.at, userId: l.userId, userName: userName(l.userId), label, backupDate: backupDateOfFile(file), file, summary: l.summary });
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}
