"use client";

import { useRef, useState, useTransition } from "react";
import { Badge, Card, CardHeader, buttonClass } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { DOC_KIND_LABEL, PRESENT_LABEL, PRESENT_SHORT, findMaker, type DocKind, type PresentUse } from "@/lib/maker-docs/partno";
import type { MakerCandidate } from "@/lib/maker-docs/store";
import type { MakerPanelData, MakerDocView } from "@/lib/maker-docs/view";
import type { PageAsset } from "@/lib/maker-docs/page";
import { importMakerDoc, inspectMakerUrl, searchMakerDocs, updateMakerDoc, uploadMakerDoc } from "@/lib/actions/maker-docs";

/**
 * 商品資料 (オプション機能 第 2 段階): 見積書のメーカー名・品番から AI がメーカーの公式サイトを優先して探す → 候補を選んで取り込む
 * (取り込む前にファイルの種類と安全性を確かめ、出典の URL と取り込んだ日を残す) → 案件の資料に登録・提案資料に添える
 */

const input = "w-full rounded-md border border-line bg-white px-2 py-1 text-sm";
const presentTone = (p: PresentUse) => (p === "ok" ? "good" : p === "ng" ? "critical" : "warn") as "good" | "critical" | "warn";

export function MakerDocsPanel({ costingId, initial, canEdit }: { costingId: string; initial: MakerPanelData; canEdit: boolean }) {
  const [docs, setDocs] = useState<MakerDocView[]>(initial.docs);
  const [q, setQ] = useState({ maker: "", partNo: "", name: "", lineId: "" });
  const [cands, setCands] = useState<MakerCandidate[] | null>(null);
  const [candNote, setCandNote] = useState<string | undefined>();
  const [pages, setPages] = useState<Record<string, { title?: string; assets: PageAsset[] }>>({});
  const [url, setUrl] = useState("");
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const termOf = (maker: string, host?: string) => {
    const m = findMaker(maker, initial.makers.map((x) => ({ ...x, aliases: x.aliases }))) ?? (host ? initial.makers.find((x) => x.domains.some((d) => host === d || host.endsWith(`.${d}`))) : undefined);
    return m;
  };

  const search = () =>
    start(async () => {
      const res = await searchMakerDocs(costingId, q);
      if (!res.ok || !res.data) {
        toast.error(res.error ?? "検索できませんでした。");
        return;
      }
      setCands(res.data.candidates);
      setCandNote(res.data.note);
      if (!res.data.candidates.length) toast.info(res.data.note ?? "見つかりませんでした。");
    });
  /** URL を開く: PDF・写真ならそのまま取り込み、Web ページなら取り込める写真・PDF の候補を出す */
  const inspect = (u: string, title = "", kind?: DocKind) => {
    setBusy(u);
    start(async () => {
      const res = await inspectMakerUrl(costingId, u, [q.partNo, q.name].filter(Boolean));
      setBusy(null);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "開けませんでした。");
      if (res.data.kind === "file") return doImport(u, title, kind === "page" ? undefined : kind);
      setPages((p) => ({ ...p, [u]: { title: res.data!.title, assets: res.data!.assets ?? [] } }));
      if (!res.data.assets?.length) toast.info("このページには取り込める写真・PDF が見つかりませんでした。");
    });
  };
  const doImport = (u: string, title: string, kind?: DocKind, pageUrl?: string) => {
    setBusy(u);
    start(async () => {
      const res = await importMakerDoc(costingId, { url: u, title, kind, maker: q.maker, partNo: q.partNo, pageUrl, lineId: q.lineId || undefined });
      setBusy(null);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "取り込めませんでした。");
      setDocs(res.data);
      toast.success("取り込みました。案件の資料にも登録しました。");
    });
  };
  const upload = () =>
    start(async () => {
      const f = fileRef.current?.files?.[0];
      if (!f) return void toast.warn("ファイルを選んでください。");
      const fd = new FormData();
      fd.set("file", f);
      fd.set("maker", q.maker);
      fd.set("partNo", q.partNo);
      fd.set("title", q.name || f.name);
      fd.set("url", url);
      const res = await uploadMakerDoc(costingId, fd);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "取り込めませんでした。");
      setDocs(res.data);
      if (fileRef.current) fileRef.current.value = "";
      toast.success("取り込みました。案件の資料にも登録しました。");
    });
  const patch = (id: string, p: { forProposal?: boolean; remove?: boolean }) =>
    start(async () => {
      const res = await updateMakerDoc(costingId, id, p);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "変えられませんでした。");
      setDocs(res.data);
    });

  return (
    <Card id="maker-docs">
      <CardHeader title="商品資料 (メーカー・品番から探す)" description="見積書のメーカー名・品番から、AI がメーカーの公式サイトを優先して 商品写真・カタログ・仕様書・寸法図・施工イメージ を探します。候補を確かめて選んだものだけを取り込みます (PDF はスクリプト・埋め込みファイルがないかを確かめ、出典の URL と取り込んだ日を残します)。取り込んだ資料は案件の資料にも入り、提案資料 (見積書と一緒に印刷) に添えられます" />
      {canEdit && (
        <div className="space-y-2 rounded-lg border border-dashed border-line p-3">
          {initial.lines.length > 0 && (
            <div className="flex flex-wrap gap-1 text-xs" data-testid="maker-lines">
              <span className="text-ink-3">見積書の品番から:</span>
              {initial.lines.map((l) => (
                <button key={l.id} type="button" className="rounded-full border border-line bg-white px-2 py-0.5 hover:bg-subtle" onClick={() => setQ({ maker: l.maker, partNo: l.partNo, name: l.name, lineId: l.id })}>
                  {[l.maker, l.partNo || l.name].filter(Boolean).join(" ")}
                </button>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)_auto]">
            <input className={input} placeholder="メーカー (例: LIXIL)" value={q.maker} onChange={(e) => setQ((x) => ({ ...x, maker: e.target.value }))} maxLength={60} aria-label="メーカー" />
            <input className={input} placeholder="品番" value={q.partNo} onChange={(e) => setQ((x) => ({ ...x, partNo: e.target.value }))} maxLength={80} aria-label="品番" />
            <input className={input} placeholder="品名 (例: カーポート 片屋根)" value={q.name} onChange={(e) => setQ((x) => ({ ...x, name: e.target.value }))} maxLength={100} aria-label="品名" />
            <button type="button" className={buttonClass("primary", "sm")} onClick={search} disabled={pending} data-testid="maker-search">
              {pending && !busy ? "探しています…" : "資料を探す (AI)"}
            </button>
          </div>
          {q.maker && (() => {
            const t = termOf(q.maker);
            return t ? (
              <p className="text-xs text-ink-3">
                公式サイト: {t.domains.join("・") || "未登録"} · <Badge tone={presentTone(t.present)}>{PRESENT_SHORT[t.present]}</Badge> {t.note ?? ""}
              </p>
            ) : (
              <p className="text-xs text-ink-3">このメーカーは公式サイトが未登録です (設定の「メーカーの公式サイトと利用条件」で足せます)。</p>
            );
          })()}
          <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-[minmax(0,2fr)_auto_auto]">
            <input className={input} placeholder="資料の URL を指定 (メーカーのページ・PDF・画像)" value={url} onChange={(e) => setUrl(e.target.value)} maxLength={600} aria-label="URL" />
            <button type="button" className={buttonClass("secondary", "sm")} onClick={() => url.trim() && inspect(url.trim())} disabled={pending || !url.trim()}>
              この URL の資料を取り込む
            </button>
            <span className="flex items-center gap-1">
              <input ref={fileRef} type="file" accept=".pdf,image/*" className="block w-48 text-xs" aria-label="ファイル" />
              <button type="button" className={buttonClass("ghost", "sm")} onClick={upload} disabled={pending}>
                ファイルを取り込む
              </button>
            </span>
          </div>
          <p className="text-xs text-ink-3">AI の検索は 1 回 10〜40 秒ほどかかります (Web の検索の料金がかかります)。メーカーのサイトの作りによっては見つからないことがあります。そのときは URL の指定かファイルで取り込んでください。</p>
        </div>
      )}

      {cands && (
        <div className="mt-3" data-testid="maker-candidates">
          <div className="text-sm font-semibold text-ink">候補 ({cands.length} 件)</div>
          {candNote && <p className="text-xs text-warn">{candNote}</p>}
          <ul className="mt-1 space-y-2">
            {cands.map((c) => {
              const t = termOf(q.maker, c.host);
              const pg = pages[c.url];
              return (
                <li key={c.url} className="rounded-md border border-line p-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={c.official ? "good" : "warn"}>{c.official ? "公式サイト" : "公式以外"}</Badge>
                    <Badge tone="neutral">{DOC_KIND_LABEL[c.kind]}</Badge>
                    <a href={c.url} target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">{c.title}</a>
                    <span className="text-xs text-ink-3">{c.host}</span>
                    {t && <Badge tone={presentTone(t.present)}>{PRESENT_SHORT[t.present]}</Badge>}
                    {c.note && <span className="text-xs text-ink-2">{c.note}</span>}
                    {canEdit && (
                      <span className="ml-auto flex gap-2">
                        <button type="button" className={buttonClass(c.kind === "page" ? "secondary" : "primary", "sm")} disabled={pending} onClick={() => inspect(c.url, c.title, c.kind)}>
                          {busy === c.url ? "開いています…" : c.kind === "page" ? "ページの資料を探す" : "取り込む"}
                        </button>
                      </span>
                    )}
                  </div>
                  {pg && (
                    <div className="mt-2 grid grid-cols-2 gap-2 @3xl:grid-cols-4">
                      {pg.assets.map((a) => (
                        <div key={a.url} className="rounded-md border border-line p-1 text-xs">
                          {a.kind === "catalog" || a.kind === "spec" || a.kind === "drawing" ? (
                            <div className="flex h-24 items-center justify-center bg-subtle text-ink-2">PDF · {DOC_KIND_LABEL[a.kind]}</div>
                          ) : (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={`/api/maker-docs/preview?url=${encodeURIComponent(a.url)}`} alt={a.label} loading="lazy" className="h-24 w-full object-contain" />
                          )}
                          <div className="mt-1 line-clamp-2">{a.label}</div>
                          {canEdit && (
                            <button type="button" className="mt-1 text-accent hover:underline" disabled={pending} onClick={() => doImport(a.url, a.label, a.kind, c.url)}>
                              {busy === a.url ? "取り込み中…" : "取り込む"}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="mt-3">
        <div className="text-sm font-semibold text-ink">取り込んだ資料 ({docs.length} 件)</div>
        {!docs.length && <p className="text-xs text-ink-3">まだありません。</p>}
        <ul className="mt-1 divide-y divide-line" data-testid="maker-docs">
          {docs.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-2 py-1.5 text-sm">
              <Badge tone="neutral">{DOC_KIND_LABEL[d.kind]}</Badge>
              {d.exists ? (
                <a href={d.href} target="_blank" rel="noreferrer" className="text-accent hover:underline">{d.title}</a>
              ) : (
                <span className="text-ink-3 line-through">{d.title} (案件の資料から削除済み)</span>
              )}
              {(d.maker || d.partNo) && <span className="text-xs text-ink-2">{[d.maker, d.partNo].filter(Boolean).join(" ")}</span>}
              <span className="text-xs text-ink-3">
                {d.url ? (
                  <>
                    出典: <a href={d.pageUrl ?? d.url} target="_blank" rel="noreferrer noopener" className="hover:underline">{(() => { try { return new URL(d.pageUrl ?? d.url).hostname; } catch { return d.url; } })()}</a>
                  </>
                ) : (
                  "ファイルから"
                )}{" "}
                · {d.fetchedAt.slice(0, 10)} 取り込み
              </span>
              <Badge tone={presentTone(d.present)}>{PRESENT_SHORT[d.present]}</Badge>
              {canEdit && d.exists && (
                <span className="ml-auto flex items-center gap-3 text-xs">
                  <label className="flex items-center gap-1" title={d.present !== "ok" ? PRESENT_LABEL[d.present] : undefined}>
                    <input type="checkbox" checked={Boolean(d.forProposal)} onChange={(e) => patch(d.id, { forProposal: e.target.checked })} disabled={pending} />
                    提案資料に添える
                  </label>
                  <button type="button" className="text-ink-3 hover:underline" onClick={() => confirm("この一覧から外しますか？ (案件の資料には残ります)") && patch(d.id, { remove: true })} disabled={pending}>
                    一覧から外す
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
        {docs.some((d) => d.forProposal && d.present !== "ok") && <p className="mt-1 text-xs text-warn">利用条件を確認していない (または提示に使わない) メーカーの資料を提案資料に添えています。お客様にお渡しする前に、メーカーの利用条件を確かめてください。</p>}
      </div>
      {initial.searches.length > 0 && (
        <details className="mt-3 text-xs text-ink-3">
          <summary className="cursor-pointer">最近の検索 ({initial.searches.length} 件)</summary>
          <ul className="mt-1 space-y-0.5">
            {initial.searches.map((s) => (
              <li key={s.id}>
                {s.at.slice(0, 16).replace("T", " ")} {s.byName} · {[s.maker, s.partNo, s.name].filter(Boolean).join(" ")} → {s.error ? `失敗 (${s.error})` : `${s.candidates.length} 件`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}
