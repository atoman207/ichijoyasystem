import "server-only";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { BACKUP_PARTS, VAPID_FILE, backupRunLabel, backupSetFileName, groupBackupDays, groupBackupRuns, isBackupDate, isStamp, type BackupDay, type BackupFileInfo, type BackupRun } from "@/lib/backup-sets";
import { zipStream, zipTooLarge, type ZipEntryResult, type ZipFileEntry } from "@/lib/zip-stream";

/**
 * バックアップ (このサーバー = VPS に保存する)
 * ------------------------------------------------------------
 * 実行するのは deploy/backup.sh (毎日 3:30 の自動実行と同じもの): データベース (pg_dump)・添付ファイル・写真・
 * チャットボットを /var/backups/ichijoya に保存する。管理者は 設定 → データ管理 からいつでも実行できる。
 * 画面は結果のファイル (backup-status.json・backup-history.jsonl) とバックアップのフォルダーを読むだけ
 */

const env = (k: string) => (process.env[k] ?? "").trim();

export function backupDir(): string {
  return env("BACKUP_DIR") || "/var/backups/ichijoya";
}

function statusFile(): string {
  return env("BACKUP_STATUS_FILE") || "/var/lib/ichijoya/backup-status.json";
}

function historyFile(): string {
  return path.join(path.dirname(statusFile()), "backup-history.jsonl");
}

function scriptPath(): string {
  return path.join(process.cwd(), "deploy", "backup.sh");
}

export interface BackupStatus {
  at: string;
  startedAt?: string;
  status: "ok" | "failed" | "running";
  trigger?: "auto" | "manual";
  by?: string;
  pid?: number;
  dbFile?: string;
  dbBytes?: number;
  files?: number;
  filesBytes?: number;
  kept?: number;
  diskUsed?: string;
  seconds?: number;
  message?: string;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function alive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 最後のバックアップ (実行中ならその状態)。実行中のまま止まったもの (再起動など) は失敗として扱う */
export function readBackupStatus(): BackupStatus | null {
  const s = readJson<BackupStatus>(statusFile());
  if (!s) return null;
  if (s.status === "running" && !alive(s.pid)) return { ...s, status: "failed", message: "途中で止まりました (サーバーの再起動など)。もう一度実行してください" };
  return s;
}

/** 最近の実行結果 (新しい順) */
export function backupHistory(limit = 10): BackupStatus[] {
  try {
    const lines = fs.readFileSync(historyFile(), "utf8").trim().split("\n").filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => {
        try {
          return JSON.parse(l) as BackupStatus;
        } catch {
          return null;
        }
      })
      .filter((x): x is BackupStatus => Boolean(x));
  } catch {
    return [];
  }
}

export interface BackupFile {
  name: string;
  bytes: number;
  at: string;
  manual: boolean;
}

/** 保存してあるデータベースのバックアップ (新しい順) */
export function listBackups(): BackupFile[] {
  const dir = path.join(backupDir(), "db");
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => /^ichijoya-.*\.dump$/.test(n))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, bytes: st.size, at: st.mtime.toISOString(), manual: name.endsWith("-manual.dump") };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
  } catch {
    return [];
  }
}

/** 保存してあるチャットボットのバックアップ (新しい順) */
export function listChatbotBackups(): BackupFile[] {
  const dir = path.join(backupDir(), "chatbot");
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => /^chatbot-[\w-]+\.sqlite$/.test(n))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        return { name, bytes: st.size, at: st.mtime.toISOString(), manual: false };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
  } catch {
    return [];
  }
}

/** 添付ファイル・写真のバックアップ (storage/) のファイル数と大きさ */
export function storageBackupStats(): { files: number; bytes: number } | null {
  const root = path.join(backupDir(), "storage");
  if (!fs.existsSync(root)) return null;
  let files = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        files += 1;
        bytes += fs.statSync(p).size;
      }
    }
  };
  try {
    walk(root);
    return { files, bytes };
  } catch {
    return null;
  }
}

/**
 * ダウンロードできるバックアップのファイル (データベース・チャットボット)。
 * 一覧にある名前と完全に一致するものだけを返す (../ などでほかのファイルを指定されないように)
 */
export function backupFileFor(kind: "db" | "chatbot", name: string): { path: string; name: string; bytes: number } | null {
  const f = (kind === "db" ? listBackups() : listChatbotBackups()).find((x) => x.name === name);
  // バックアップの保存先 (BACKUP_DIR) はアプリの外。ビルドのファイルの追跡 (トレース) の対象にしない
  return f ? { path: path.join(/*turbopackIgnore: true*/ backupDir(), kind, f.name), name: f.name, bytes: f.bytes } : null;
}

/** 添付ファイル・写真のバックアップ (storage/) 一式を tar.gz にして流す (その場で作る。サーバーには残さない) */
export function storageArchive(): { stream: NodeJS.ReadableStream; name: string } | null {
  const dir = path.join(backupDir(), "storage");
  if (!fs.existsSync(dir)) return null;
  const child = spawn("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "ignore"] });
  const d = new Date(Date.now() + 9 * 3600_000).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return { stream: child.stdout, name: `ichijoya-files-${d}.tar.gz` };
}

// ---- 日付を選んでダウンロード (データベース一式を 1 つの ZIP に。src/lib/backup-sets.ts) ----

function filesIn(folder: "db" | "chatbot"): BackupFileInfo[] {
  const dir = path.join(backupDir(), folder);
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && BACKUP_PARTS.some((d) => d.folder === folder && d.re.test(e.name)))
      .map((e) => ({ name: e.name, bytes: fs.statSync(path.join(dir, e.name)).size }));
  } catch {
    return [];
  }
}

/** 保存してあるバックアップを日付ごとに (新しい日付から) */
export function listBackupDays(): BackupDay[] {
  return groupBackupDays(groupBackupRuns({ db: filesIn("db"), chatbot: filesIn("chatbot") }));
}

/** 実行の印 (20261211-033001) か日付 (2026-12-11 = その日のいちばん新しい実行) → 実行。一覧にあるものだけ */
export function findBackupRun(q: { stamp?: string | null; date?: string | null }): BackupRun | null {
  const days = listBackupDays();
  if (q.stamp && isStamp(q.stamp)) return days.flatMap((d) => d.runs).find((r) => r.stamp === q.stamp) ?? null;
  if (q.date && isBackupDate(q.date)) return days.find((d) => d.date === q.date)?.pick ?? null;
  return null;
}

const mbText = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** ZIP に入れる説明 (README.txt。Windows のメモ帳で読めるように BOM・CRLF) */
function readmeText(run: BackupRun, by: string, results: ZipEntryResult[], site: string): Buffer {
  const now = new Date(Date.now() + 9 * 3600_000).toISOString().replace("T", " ").slice(0, 16);
  const notes = new Map<string, string>(BACKUP_PARTS.map((d) => [d.label, d.note]));
  const lines = [
    "一畳屋 統合業務システム データベースのバックアップ",
    "",
    `バックアップの日時: ${backupRunLabel(run)}`,
    `ダウンロード: ${now} (日本時間) ${by}`,
    ...(site ? [`システム: ${site}`] : []),
    "",
    "■ 中身",
    ...run.parts.flatMap((p) => {
      const r = results.find((x) => x.name === p.name);
      return [`・${p.name}  ${p.label}  ${mbText(r?.bytes ?? p.bytes)}`, `    ${notes.get(p.label) ?? ""}`, ...(r ? [`    SHA-256: ${r.sha256}`] : [])];
    }),
    ...(results.some((r) => r.name === VAPID_FILE) ? [`・${VAPID_FILE}  プッシュ通知の鍵 (ダウンロードした時点のもの)`] : []),
    ...(run.complete ? [] : ["", "※ この回は業務データ (.dump) のバックアップに失敗しています。別の日時のバックアップもあわせて保管してください。"]),
    "",
    "■ 保管のしかた",
    "・お客様の個人情報がすべて含まれます。パスワードや鍵で守られた場所 (会社のパソコンの決まったフォルダー・外付けディスク・クラウドなど) に保管してください。",
    "・メールに添付したり、社外の人に渡したりしないでください。",
    "・添付ファイル・写真は別のダウンロード (設定 → データ管理 の「添付ファイル・写真・顔写真 (一式)」) です。",
    "",
    "■ 復元",
    "・復元 (このファイルからシステムを元に戻すこと) は、システムの管理担当が行います。このファイルを渡してご依頼ください。",
    "・.dump は PostgreSQL のデータベースの形式 (pg_dump のカスタム形式)、.sqlite は SQLite のデータベースです。",
    "・SHA-256 は、ファイルが壊れていないかを確かめるための値です。",
    "",
  ];
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join("\r\n"), "utf8")]);
}

/**
 * 1 回の実行のデータベース一式を ZIP にして流す (その場で作る。サーバーには残さない)。
 * .dump はもとから圧縮されているのでそのまま、.sqlite は圧縮する。最後に README.txt (中身・大きさ・SHA-256・保管のしかた)
 */
export function backupSetArchive(run: BackupRun, opts: { by: string; site?: string }): { stream: Readable; name: string } | { error: string } {
  const root = backupDir();
  const entries: ZipFileEntry[] = [];
  let total = 0;
  for (const p of run.parts) {
    // 一覧 (listBackupDays) にあるファイル名だけ。保存先 (BACKUP_DIR) はアプリの外なのでビルドのトレースの対象にしない
    const file = path.join(/*turbopackIgnore: true*/ root, p.folder, p.name);
    if (!fs.existsSync(file)) return { error: "バックアップのファイルが見つかりません (古いものは自動で削除されます)。日付を選び直してください。" };
    total += p.bytes;
    entries.push({ name: p.name, path: file, store: p.kind === "db", mtime: new Date(run.at) });
  }
  const vapid = path.join(/*turbopackIgnore: true*/ root, "chatbot", VAPID_FILE);
  if (fs.existsSync(vapid)) entries.push({ name: VAPID_FILE, path: vapid, store: true });
  if (zipTooLarge(total)) return { error: "バックアップが大きすぎるため、1 つの ZIP にできません。システムの管理担当にご相談ください。" };
  const results: ZipEntryResult[] = [];
  entries.push({ name: "README.txt", data: () => readmeText(run, opts.by, results, opts.site ?? ""), mtime: new Date() });
  return { stream: zipStream(entries, { level: 6, results }), name: backupSetFileName(run.stamp) };
}

/** ディスクの空き (バックアップの保存先) */
export function backupDisk(): { freeBytes: number; totalBytes: number } | null {
  try {
    const st = fs.statfsSync(fs.existsSync(backupDir()) ? backupDir() : "/");
    return { freeBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize };
  } catch {
    return null;
  }
}

/** このサーバーでバックアップを実行できるか (VPS の設定ファイル・スクリプト・保存先がそろっているか) */
export function backupAvailable(): { ok: true } | { ok: false; reason: string } {
  if (env("VERCEL") === "1") return { ok: false, reason: "Vercel では実行できません (サーバー = VPS でのみ使えます)" };
  if (!fs.existsSync(scriptPath())) return { ok: false, reason: "バックアップのスクリプト (deploy/backup.sh) が見つかりません" };
  try {
    fs.accessSync("/etc/ichijoya/ichijoya.env", fs.constants.R_OK);
  } catch {
    return { ok: false, reason: "サーバーの設定ファイル (/etc/ichijoya/ichijoya.env) を読めません (VPS でのみ使えます)" };
  }
  try {
    fs.mkdirSync(backupDir(), { recursive: true });
    fs.accessSync(backupDir(), fs.constants.W_OK);
  } catch {
    return { ok: false, reason: `保存先 ${backupDir()} に書き込めません` };
  }
  return { ok: true };
}

/** バックアップを始める (終わるのを待たない。結果は状態のファイルに出る) */
export function startBackup(byName: string): { ok: true } | { ok: false; error: string } {
  const avail = backupAvailable();
  if (!avail.ok) return { ok: false, error: avail.reason };
  const cur = readBackupStatus();
  if (cur?.status === "running") return { ok: false, error: "バックアップを実行中です。終わるまでお待ちください。" };
  let out: number | "ignore" = "ignore";
  try {
    fs.mkdirSync("/var/log/ichijoya", { recursive: true });
    out = fs.openSync("/var/log/ichijoya/backup.log", "a");
  } catch {
    out = "ignore";
  }
  try {
    const child = spawn("bash", [scriptPath(), "--manual", byName.replace(/[\r\n]/g, " ").slice(0, 60)], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" },
    });
    child.on("error", (err) => console.error("[backup] failed to start:", err.message));
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `バックアップを開始できませんでした: ${(err as Error).message}` };
  } finally {
    if (typeof out === "number") fs.closeSync(out);
  }
}
