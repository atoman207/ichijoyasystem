import { backupAvailable, backupDir, backupDisk, backupHistory, listBackupDays, listBackups, listChatbotBackups, readBackupStatus, storageBackupStats, type BackupStatus } from "@/lib/backup";
import type { BackupLogRow } from "@/lib/backup-sets";
import { storageStats } from "@/lib/storage";
import { runBackupNow } from "@/lib/actions/backup";
import { fmtDateTime } from "@/lib/format";
import { Badge, Card, CardHeader } from "@/components/ui";
import { BackupAutoRefresh, BackupButton } from "./BackupControls";
import { BackupDownloadPanel } from "./BackupDownloadPanel";

const mb = (n?: number) => (n == null ? "-" : n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function StatusBadge({ s }: { s: BackupStatus }) {
  if (s.status === "running") return <Badge tone="accent" dot={false}>実行中</Badge>;
  return s.status === "ok" ? <Badge tone="good" dot={false}>成功</Badge> : <Badge tone="critical" dot={false}>失敗</Badge>;
}

const triggerLabel = (s: BackupStatus) => (s.trigger === "manual" ? `手動${s.by ? ` (${s.by})` : ""}` : "自動 (毎日 3:30)");

const dl = (q: string) => `/api/backups/download?${q}`;
const LINK = "font-medium text-accent hover:underline";

/**
 * 設定 → データ管理: バックアップ (管理者)。保存先はすべてこの VPS。
 * ファイルはダウンロードして社外にも保管できる (api/backups/download)。downloadBlocked = ダウンロードできない理由 (初期パスワードのままなど)。
 * 日付を選ぶとその日のデータベース一式 (ZIP) のダウンロードがすぐに始まる (BackupDownloadPanel)。downloads = ダウンロードの記録 (変更履歴から)、me = 見ている管理者の名前
 */
export async function BackupCard({ downloadBlocked, downloads = [], me = "" }: { downloadBlocked?: string; downloads?: BackupLogRow[]; me?: string } = {}) {
  const avail = backupAvailable();
  const status = readBackupStatus();
  const running = status?.status === "running";
  const files = listBackups();
  const days = listBackupDays();
  const chatbot = listChatbotBackups()[0];
  const stored = storageBackupStats();
  const history = backupHistory(6);
  const disk = backupDisk();
  const stats = await storageStats();
  return (
    <Card className="@2xl:col-span-2">
      <CardHeader
        title="バックアップ"
        description="データベース・添付ファイル・写真・チャットボットを、このサーバー (VPS) に保存します。毎日 3:30 に自動で実行し、管理者はいつでも実行できます。"
      />
      <BackupAutoRefresh running={running} />
      <div className="flex flex-wrap items-center gap-3">
        <form action={runBackupNow}>
          <BackupButton disabled={!avail.ok || running} label={running ? "実行中…" : "今すぐバックアップ"} />
        </form>
        {status ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
            <StatusBadge s={status} />
            <span>
              {running ? `${fmtDateTime(status.startedAt ?? status.at)} から実行中 (${triggerLabel(status)})` : `最後: ${fmtDateTime(status.at)} · ${triggerLabel(status)}${status.seconds != null ? ` · ${status.seconds} 秒` : ""}`}
            </span>
          </div>
        ) : (
          <span className="text-xs text-ink-3">まだバックアップの記録がありません。</span>
        )}
      </div>
      {!avail.ok && <p className="mt-2 text-xs text-warn-ink">{avail.reason}</p>}
      {status && !running && status.message && <p className={`mt-2 text-xs ${status.status === "ok" ? "text-ink-2" : "text-critical-ink"}`}>{status.message}</p>}

      <BackupDownloadPanel days={days} log={downloads} me={me} blocked={downloadBlocked} />

      <div className="mt-4 grid grid-cols-1 gap-4 @3xl:grid-cols-2">
        <details className="text-xs">
          <summary className="mb-1 cursor-pointer font-medium text-ink">業務データ (.dump) を 1 つずつダウンロード ({files.length} 件)</summary>
          {files.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-subtle text-ink-2">
                    <th className="px-2 py-1.5 text-left font-medium">日時</th>
                    <th className="px-2 py-1.5 text-left font-medium">種類</th>
                    <th className="px-2 py-1.5 text-right font-medium">大きさ</th>
                    <th className="px-2 py-1.5 text-right font-medium">社外に保管</th>
                  </tr>
                </thead>
                <tbody>
                  {files.slice(0, 8).map((f) => (
                    <tr key={f.name} className="border-t border-line">
                      <td className="px-2 py-1.5 tnum">{fmtDateTime(f.at)}</td>
                      <td className="px-2 py-1.5">{f.manual ? "手動" : "自動"}</td>
                      <td className="px-2 py-1.5 text-right tnum">{mb(f.bytes)}</td>
                      <td className="px-2 py-1.5 text-right">{downloadBlocked ? <span className="text-ink-3">-</span> : <a href={dl(`kind=db&name=${encodeURIComponent(f.name)}`)} download className={LINK}>ダウンロード</a>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-ink-3">まだありません。</p>
          )}
          <p className="mt-1 text-[11px] text-ink-3">自動は 14 日分、手動は 30 日分を残します。ふだんは上の「日付を選んでダウンロード」(データベース一式) をお使いください。</p>
        </details>
        <div className="space-y-2 text-xs text-ink-2">
          <div>
            <div className="font-medium text-ink">保存先 (この VPS)</div>
            <div className="break-all">{backupDir()}/db (データベース) · /storage (添付ファイル・写真) · /chatbot</div>
            {disk && <div>ディスクの空き {mb(disk.freeBytes)} / {mb(disk.totalBytes)}</div>}
          </div>
          <div>
            <div className="font-medium text-ink">添付ファイル・写真の保存先 (この VPS)</div>
            <div className="break-all">{stats.dir} · {stats.files.toLocaleString("ja-JP")} ファイル · {mb(stats.bytes)}{stats.writable ? "" : " · 書き込めません"}</div>
            <div className="text-[11px] text-ink-3">Supabase には台帳の文字とファイルのパスだけを保存しています。</div>
          </div>
          {history.length > 0 && (
            <div>
              <div className="font-medium text-ink">最近の実行</div>
              <ul className="mt-0.5 space-y-0.5">
                {history.map((h) => (
                  <li key={`${h.startedAt}-${h.at}`} className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge s={h} />
                    <span className="tnum">{fmtDateTime(h.at)}</span>
                    <span className="text-ink-3">{triggerLabel(h)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <div className="mt-4 rounded-xl border border-line bg-subtle/60 px-4 py-3 text-xs text-ink-2">
        <div className="font-medium text-ink">バックアップを社外にも保管する (ダウンロード)</div>
        <p className="mt-0.5 text-[11px] text-ink-3">このサーバー (VPS) が故障すると、ここにあるバックアップも失われます。定期的に (例: 週に 1 回) ダウンロードして、会社のパソコン・外付けディスク・クラウドなど別の場所に保管してください。</p>
        {downloadBlocked ? (
          <p className="mt-2 text-warn-ink">
            {downloadBlocked} <a href="/profile#password" className={LINK}>パスワードを変更する</a>
          </p>
        ) : (
          <ul className="mt-2 space-y-1">
            <li>データベース一式: 上の「日付を選んでダウンロード」で日付を選ぶ (最新のものを保管すれば十分です)</li>
            <li>
              添付ファイル・写真・顔写真 (一式): {stored ? `${stored.files.toLocaleString("ja-JP")} ファイル · ${mb(stored.bytes)} · ` : ""}
              {stored ? <a href={dl("kind=files")} download className={LINK}>まとめてダウンロード (tar.gz)</a> : <span className="text-ink-3">まだありません</span>}
            </li>
            <li>
              チャットボット (最新): {chatbot ? <>{fmtDateTime(chatbot.at)} · {mb(chatbot.bytes)} · <a href={dl(`kind=chatbot&name=${encodeURIComponent(chatbot.name)}`)} download className={LINK}>ダウンロード</a></> : <span className="text-ink-3">まだありません</span>}
            </li>
          </ul>
        )}
        <p className="mt-2 text-[11px] text-ink-3">
          ファイルにはお客様の個人情報がすべて含まれます。パスワードや鍵で守られた場所に保管し、メールに添付しないでください。ダウンロードはだれが何を取ったか変更履歴に残ります。
          データベースは pg_dump の形式 (.dump) で、復元はシステムの管理担当が行います。
        </p>
      </div>
    </Card>
  );
}
