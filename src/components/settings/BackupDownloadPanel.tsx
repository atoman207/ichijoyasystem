"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { CalendarDays, Download, History, HelpCircle } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { fmtDateTime } from "@/lib/format";
import { backupRunLabel, backupSetFileName, nearestBackupDays, type BackupDay, type BackupLogRow } from "@/lib/backup-sets";

/**
 * 設定 → データ管理 の「日付を選んでダウンロード」(管理者。src/components/settings/BackupCard.tsx の中)
 * - 日付を選ぶと、その日のデータベース一式 (業務データ・チャットボット・社内チャット・資料庫・プッシュ通知) を 1 つの ZIP にして
 *   すぐにダウンロードを始める (Chrome のダウンロード = Ctrl + J に入る)。「ダウンロード」を押す必要はない
 *   カレンダー・日付のボタンで選んだらすぐ。キーボードで打っているあいだは打ち終わってから (1.2 秒。途中の日付で始めない)
 * - ダウンロードはサーバーが変更履歴に残し (api/backups/download)、下の「ダウンロードの記録」に出る。
 *   始めたらすぐに記録の一番上に「記録しています」の行を足し、数秒後に画面を読み直してサーバーの記録に置き換える
 * - ダウンロードは画面を移らずに始まる (応答がファイルのため)。断られたとき (初期パスワード・古くて消えた日付など) は
 *   この画面に戻って理由を出す
 */

const mb = (n: number) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const dayLabel = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return `${m}/${d}(${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
};
const longDay = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return `${y}年${m}月${d}日(${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
};
const okDate = (v: string) => {
  const m = v.match(/^(\d{4})-\d{2}-\d{2}$/);
  return Boolean(m && Number(m[1]) >= 2000 && Number(m[1]) <= 2099);
};

type LogView = BackupLogRow & { pending?: boolean };

interface Pending {
  id: string;
  at: string;
  file: string;
  backupDate: string;
}

export function BackupDownloadPanel({ days, log, me, blocked }: { days: BackupDay[]; log: BackupLogRow[]; me: string; blocked?: string }) {
  const router = useRouter();
  const [date, setDate] = useState(days[0]?.date ?? "");
  const [missing, setMissing] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const typedAt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const lastStart = useRef<{ stamp: string; t: number } | null>(null);
  const refreshTimers = useRef<number[]>([]);

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      for (const t of refreshTimers.current) window.clearTimeout(t);
    },
    [],
  );

  const day = days.find((d) => d.date === date);
  const newest = days[0]?.date;
  const oldest = days[days.length - 1]?.date;

  // サーバーの記録に同じファイルの新しい行が出たら、「記録しています」の行を外す
  const rows = useMemo((): LogView[] => {
    const open = pending.filter((p) => !log.some((l) => l.file === p.file && l.at >= new Date(Date.parse(p.at) - 60_000).toISOString()));
    return [
      ...open.map((p): LogView => ({ id: p.id, at: p.at, userId: "", userName: me, label: "データベース一式", backupDate: p.backupDate, file: p.file, summary: "", pending: true })),
      ...log,
    ];
  }, [pending, log, me]);

  /** その日 (stamp があればその実行) のダウンロードを始める */
  const start = (d: string, stamp?: string) => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (blocked || !okDate(d)) return;
    const target = days.find((x) => x.date === d);
    if (!target) {
      setMissing(d);
      return;
    }
    setMissing(null);
    const run = (stamp && target.runs.find((r) => r.stamp === stamp)) || target.pick;
    // 同じものを続けて 2 回始めない (カレンダーの選択と欄から離れたときが重なるなど)
    const now = Date.now();
    if (lastStart.current && lastStart.current.stamp === run.stamp && now - lastStart.current.t < 4000) return;
    lastStart.current = { stamp: run.stamp, t: now };
    const file = backupSetFileName(run.stamp);
    setPending((p) => [{ id: `p-${now}`, at: new Date(now).toISOString(), file, backupDate: run.date }, ...p].slice(0, 5));
    toast.info(`${backupRunLabel(run)} のバックアップのダウンロードを始めました (${file})。`, {
      title: "ダウンロード",
      detail: "Chrome の右上のダウンロードのアイコン (または Ctrl + J) で、保存したファイルを確かめられます。大きなファイルのため、始まるまで数秒かかることがあります。",
      group: "backup-download",
    });
    // 画面ではなくファイル (attachment) を返す API なので、画面はこのまま。断られたときだけこの画面に戻って理由を出す
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- ダウンロードの API (画面の移動ではない)
    window.location.assign(`/api/backups/download?kind=set&stamp=${encodeURIComponent(run.stamp)}`);
    for (const t of refreshTimers.current) window.clearTimeout(t);
    refreshTimers.current = [3000, 9000].map((ms) => window.setTimeout(() => router.refresh(), ms));
  };

  const choose = (v: string) => {
    setDate(v);
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (!okDate(v)) return;
    // キーボードで打っている (直前にキーを押した) ときは打ち終わるのを待つ。カレンダーで選んだときはすぐ
    if (Date.now() - typedAt.current < 1500) timer.current = window.setTimeout(() => start(v), 1200);
    else start(v);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      start(e.currentTarget.value);
      return;
    }
    if (e.key !== "Tab") typedAt.current = Date.now();
  };

  const near = missing ? nearestBackupDays(days, missing) : null;

  return (
    <div className="mt-4 rounded-xl border border-accent/30 bg-accent-soft/30 px-4 py-3" data-testid="backup-download">
      <div className="flex flex-wrap items-center gap-2">
        <CalendarDays size={16} className="text-accent" aria-hidden />
        <div className="text-sm font-medium text-ink">日付を選んでダウンロード (データベース一式)</div>
      </div>
      <p className="mt-0.5 text-[11px] text-ink-3">
        日付を選ぶと、その日のバックアップ (業務データ・チャットボット・社内チャット・資料庫・プッシュ通知) を 1 つの ZIP ファイルにして、すぐにダウンロードを始めます。ダウンロードは Chrome のダウンロード (Ctrl + J) と、下の「ダウンロードの記録」に入ります。
      </p>

      {blocked ? (
        <p className="mt-2 text-xs text-warn-ink">
          {blocked}{" "}
          <a href="/profile#password" className="font-medium text-accent hover:underline">
            パスワードを変更する
          </a>
        </p>
      ) : days.length === 0 ? (
        <p className="mt-2 text-xs text-ink-3">ダウンロードできるバックアップがまだありません。「今すぐバックアップ」を押すと、終わったあとに今日の日付を選べます。</p>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-ink-2">
              <span className="font-medium text-ink">日付</span>
              <input
                type="date"
                className="field w-44"
                value={date}
                min={oldest}
                max={newest}
                onChange={(e) => choose(e.target.value)}
                onKeyDown={onKeyDown}
                onBlur={(e) => {
                  if (timer.current !== undefined && okDate(e.currentTarget.value)) start(e.currentTarget.value);
                }}
                aria-describedby="backup-date-hint"
                data-testid="backup-date"
              />
            </label>
            <div id="backup-date-hint" className="pb-2 text-[11px] text-ink-3">
              選んだらすぐにダウンロードが始まります。保存してある日付: {dayLabel(oldest!)} 〜 {dayLabel(newest!)}
            </div>
          </div>

          <div className="mt-2 flex flex-wrap gap-1.5" aria-label="保存してある日付">
            {days.slice(0, 14).map((d) => (
              <button
                key={d.date}
                type="button"
                onClick={() => {
                  setDate(d.date);
                  start(d.date);
                }}
                className={`rounded-full border px-2.5 py-1 text-xs tnum ${d.date === date ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink-2 hover:border-accent hover:text-accent"}`}
                aria-pressed={d.date === date}
                data-testid="backup-day"
              >
                {dayLabel(d.date)}
                {d.runs.length > 1 && <span className="ml-1 opacity-80">×{d.runs.length}</span>}
              </button>
            ))}
            {days.length > 14 && <span className="self-center text-[11px] text-ink-3">ほかの日付は上のカレンダーから</span>}
          </div>

          {missing && (
            <p className="mt-2 text-xs text-warn-ink" role="status">
              {longDay(missing)} のバックアップはありません (自動のバックアップは 14 日分、手動は 30 日分を残します)。
              {near?.before && (
                <button type="button" className="ml-1 font-medium text-accent hover:underline" onClick={() => { setDate(near.before!); start(near.before!); }}>
                  {dayLabel(near.before)} をダウンロード
                </button>
              )}
              {near?.after && (
                <button type="button" className="ml-2 font-medium text-accent hover:underline" onClick={() => { setDate(near.after!); start(near.after!); }}>
                  {dayLabel(near.after)} をダウンロード
                </button>
              )}
            </p>
          )}

          {day && !missing && (
            <div className="mt-3 rounded-lg border border-line bg-panel px-3 py-2 text-xs" data-testid="backup-day-detail">
              <div className="font-medium text-ink">{longDay(day.date)} のバックアップ</div>
              <ul className="mt-1 space-y-2">
                {day.runs.map((r) => (
                  <li key={r.stamp} className="flex flex-wrap items-start justify-between gap-2 border-t border-line pt-2 first:border-t-0 first:pt-0">
                    <div className="min-w-0">
                      <div className="text-ink">
                        <span className="tnum">{Number(r.time.slice(0, 2))}:{r.time.slice(3)}</span> {r.manual ? "手動" : "自動"}
                        {r.stamp === day.pick.stamp && <span className="ml-1.5 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent">日付を選んだときにダウンロードするもの</span>}
                        {!r.complete && <span className="ml-1.5 text-critical-ink">業務データなし (この回は失敗)</span>}
                      </div>
                      <div className="mt-0.5 text-[11px] text-ink-3">
                        {r.parts.map((p) => `${p.label} ${mb(p.bytes)}`).join(" · ")} · 合計 {mb(r.bytes)} (ZIP では小さくなります)
                      </div>
                      <div className="font-mono text-[10px] text-ink-3">{backupSetFileName(r.stamp)}</div>
                    </div>
                    <button type="button" className={buttonClass(r.stamp === day.pick.stamp ? "primary" : "secondary", "sm")} onClick={() => start(day.date, r.stamp)} data-testid="backup-run-download">
                      <Download size={14} aria-hidden /> {r.stamp === day.pick.stamp ? "もう一度ダウンロード" : "これをダウンロード"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      <div className="mt-4" data-testid="backup-download-log">
        <div className="flex items-center gap-1.5 text-xs font-medium text-ink">
          <History size={14} aria-hidden /> ダウンロードの記録 (最近 {Math.min(20, rows.length)} 件)
        </div>
        {rows.length ? (
          <div className="mt-1 overflow-x-auto">
            <table className="w-full min-w-[560px] text-xs">
              <thead>
                <tr className="bg-subtle text-ink-2">
                  <th className="px-2 py-1.5 text-left font-medium">ダウンロードした日時</th>
                  <th className="px-2 py-1.5 text-left font-medium">ダウンロードした人</th>
                  <th className="px-2 py-1.5 text-left font-medium">内容</th>
                  <th className="px-2 py-1.5 text-left font-medium">バックアップの日付</th>
                  <th className="px-2 py-1.5 text-left font-medium">ファイル</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 20).map((r) => (
                  <tr key={r.id} className="border-t border-line">
                    <td className="px-2 py-1.5 tnum">
                      {fmtDateTime(r.at)}
                      {r.pending && <span className="ml-1.5 text-[10px] text-accent">記録しています…</span>}
                    </td>
                    <td className="px-2 py-1.5">{r.userName}</td>
                    <td className="px-2 py-1.5">{r.label}</td>
                    <td className="px-2 py-1.5 tnum">{r.backupDate ? dayLabel(r.backupDate) : "-"}</td>
                    <td className="px-2 py-1.5 font-mono text-[10px] text-ink-3 break-all">{r.file}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-1 text-xs text-ink-3">まだダウンロードの記録はありません。</p>
        )}
        <p className="mt-1 text-[11px] text-ink-3">だれが・いつ・どの日のバックアップをダウンロードしたかを残します (変更履歴にも残ります)。</p>
      </div>

      <details className="mt-3 rounded-lg border border-line bg-panel px-3 py-2 text-xs text-ink-2" data-testid="backup-howto">
        <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-ink">
          <HelpCircle size={14} aria-hidden /> 使い方 (Chrome でバックアップをダウンロードして保管する)
        </summary>
        <ol className="mt-2 list-decimal space-y-1 pl-5">
          <li>Chrome でこの画面 (設定 → データ管理) を開きます。管理者だけが使えます。</li>
          <li>「日付」の欄を押してカレンダーから日付を選びます (または下の日付のボタンを押します)。選んだらすぐにダウンロードが始まります。「ダウンロード」のボタンを押す必要はありません。</li>
          <li>その日のバックアップが 1 つの ZIP ファイル (ichijoya-backup-日付-時刻.zip) になって、Chrome のダウンロードに入ります。右上のダウンロードのアイコン、または Ctrl + J (Mac は ⌘ + Shift + J) で確かめられます。大きなファイル (100 MB 前後) のため、始まるまで数秒かかることがあります。</li>
          <li>同じ時に「ダウンロードの記録」に、ダウンロードした日時・人・バックアップの日付が入ります。</li>
          <li>Chrome のダウンロードの「フォルダを開く」で保存した場所を開き、ファイルを会社のパソコンの決まったフォルダー・外付けディスク・クラウドなど、このサーバーとは別の場所に移して保管します (週に 1 回程度がおすすめです)。</li>
          <li>同じ日に何回かバックアップがあるときは、日付を選ぶといちばん新しいもの (業務データのあるもの) をダウンロードします。ほかの時刻のものは、日付の下の「これをダウンロード」から。</li>
          <li>今のデータでダウンロードしたいときは、先に「今すぐバックアップ」を押し、終わってから (1 分ほど) 今日の日付を選びます。</li>
        </ol>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[11px] text-ink-3">
          <li>ZIP の中身: 業務データ (.dump)・チャットボット・社内チャット・資料庫・プッシュ通知 (.sqlite)・プッシュ通知の鍵・説明 (README.txt。中身と、ファイルが壊れていないかを確かめる値)。</li>
          <li>Chrome の設定で「ダウンロード前に各ファイルの保存場所を確認する」をオンにしていると、保存する場所を聞かれます。保管するフォルダーを選んでください。</li>
          <li>添付ファイル・写真は日付ごとではなく、下の「添付ファイル・写真・顔写真 (一式)」から別にダウンロードします。</li>
          <li>自動のバックアップは 14 日分、手動は 30 日分をこのサーバーに残します。それより前の日付は選べません。</li>
          <li>お客様の個人情報がすべて含まれます。メールに添付しないでください。初期パスワードのままではダウンロードできません。</li>
          <li>復元 (このファイルからシステムを元に戻すこと) は、システムの管理担当が行います。</li>
        </ul>
      </details>
    </div>
  );
}
