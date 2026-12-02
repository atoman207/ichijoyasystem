"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "@/components/ui/Link";
import { Badge, Card, CardHeader, Note, buttonClass } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { applyOps, computeCosting, itemFromLines, pct, WEIGHT_LABEL, WEIGHTS, type CostingConfig, type CostingDiff, type CostingState, type CostItem, type CostLine, type CostOp, type CostWeight } from "@/lib/costing/calc";
import { sourceCheck, sourceNeedsConfirm } from "@/lib/costing/read";
import type { CostingSheetView } from "@/lib/costing/view";
import { confirmCostingSource, planCostingChat, readCostingFiles, restoreCostingVersion, saveCosting } from "@/lib/actions/costing";
import { QuoteFileViewer, type ViewerFile } from "./QuoteFileViewer";

/**
 * 原価・粗利の計算の画面 (お客様のご説明 2026-11-30「見積の作成方法」)
 * ① 協力業者様の見積 (原価) → ② 粗利率と見積総額 → ③ 項目への振り分け (濃淡) → ⑤ チャットで調整 → ④ 見積書に反映 (別のフォーム = ReflectForm)
 * 計算は src/lib/costing/calc.ts (画面とサーバーで同じ)。保存すると版が残る
 */

const yen = (v: number) => `¥${Math.round(v).toLocaleString("ja-JP")}`;
const nid = (p: string) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const numIn = (v: string): number | undefined => {
  const n = Number(v.normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  return v.trim() && Number.isFinite(n) ? n : undefined;
};
const input = "w-full rounded-md border border-line bg-white px-2 py-1 text-sm";

export interface CaseFile {
  id: string;
  name: string;
  where: string;
}

export function CostingEditor({ initial, cfg, caseFiles, canEdit }: { initial: CostingSheetView; cfg: CostingConfig; caseFiles: CaseFile[]; canEdit: boolean }) {
  const [view, setView] = useState(initial);
  const [st, setSt] = useState<CostingState>(initial.state);
  const [savedJson, setSavedJson] = useState(JSON.stringify(initial.state));
  const [title, setTitle] = useState(initial.title);
  const [pending, start] = useTransition();
  const dirty = JSON.stringify(st) !== savedJson || title !== view.title;
  const r = useMemo(() => computeCosting(st, cfg), [st, cfg]);
  const catLabel = useMemo(() => new Map(cfg.categories.map((c) => [c.key, c.label])), [cfg]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const adopt = (v: CostingSheetView) => {
    setView(v);
    setSt(v.state);
    setSavedJson(JSON.stringify(v.state));
    setTitle(v.title);
  };
  const apply = (ops: CostOp[]) => {
    const res = applyOps(st, ops, cfg, () => nid("ci"));
    if (res.errors.length) toast.warn(res.errors.join(" "));
    setSt(res.state);
  };
  const save = (note: string, state: CostingState = st) =>
    start(async () => {
      const res = await saveCosting(view.id, state, note, { title });
      if (!res.ok || !res.data) return void toast.error(res.error ?? "保存できませんでした。");
      adopt(res.data);
      toast.success("保存しました (版として残りました)。");
    });

  /* ---------------- ① 原価の行 ---------------- */
  const setLine = (id: string, patch: Partial<CostLine>) => setSt((s) => ({ ...s, lines: s.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));
  const removeLine = (id: string) =>
    setSt((s) => ({ ...s, lines: s.lines.filter((l) => l.id !== id), items: s.items.map((i) => ({ ...i, lineIds: i.lineIds.filter((x) => x !== id) })).filter((i) => i.lineIds.length > 0) }));
  const addLine = () => {
    const line: CostLine = { id: nid("cl"), vendor: st.lines.at(-1)?.vendor ?? "", name: "", amount: 0 };
    const item = itemFromLines(nid("ci"), [line], cfg);
    setSt((s) => ({ ...s, lines: [...s.lines, line], items: [...s.items, item] }));
  };
  const removeSource = (sid: string) => {
    if (!confirm("この見積と、その原価の行を外しますか？ (保存するまでは元に戻せます)")) return;
    setSt((s) => {
      const drop = new Set(s.lines.filter((l) => l.sourceId === sid).map((l) => l.id));
      return { ...s, sources: s.sources.filter((x) => x.id !== sid), lines: s.lines.filter((l) => !drop.has(l.id)), items: s.items.map((i) => ({ ...i, lineIds: i.lineIds.filter((x) => !drop.has(x)) })).filter((i) => i.lineIds.length > 0) };
    });
  };
  const unassignedToItems = () => setSt((s) => ({ ...s, items: [...s.items, ...r.unassigned.map((l) => itemFromLines(nid("ci"), [l], cfg))] }));

  /* ---------------- ③ 項目 ---------------- */
  const setItem = (id: string, patch: Partial<CostItem>) => setSt((s) => ({ ...s, items: s.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) }));
  const [picked, setPicked] = useState<string[]>([]);
  const [mergeName, setMergeName] = useState("");
  const [priceAsk, setPriceAsk] = useState<{ itemId: string; value: number } | null>(null);
  const moveItem = (id: string, d: -1 | 1) =>
    setSt((s) => {
      const i = s.items.findIndex((x) => x.id === id);
      const j = i + d;
      if (i < 0 || j < 0 || j >= s.items.length) return s;
      const items = [...s.items];
      [items[i], items[j]] = [items[j], items[i]];
      return { ...s, items };
    });

  /* ---------------- ② 粗利率・総額 ---------------- */
  const [marginIn, setMarginIn] = useState("");
  const [totalIn, setTotalIn] = useState("");

  /* ---------------- ⑤ チャット ---------------- */
  const [chat, setChat] = useState("");
  const [plan, setPlan] = useState<{ text: string; reply: string; ops: string[]; errors: string[]; state: CostingState; diff: CostingDiff; via: string } | null>(null);
  const sendChat = () =>
    start(async () => {
      const text = chat.trim();
      if (!text) return;
      const res = await planCostingChat(view.id, text, st);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "指示を読み取れませんでした。");
      setPlan({ text, ...res.data });
    });

  /* ---------------- 読み取り ---------------- */
  const fileRef = useRef<HTMLInputElement>(null);
  const [pickedFiles, setPickedFiles] = useState<string[]>([]);
  const readFiles = () =>
    start(async () => {
      if (dirty && !confirm("保存していない変更があります。読み取りの前に今の内容を保存しますか？ (「キャンセル」で保存せずに読み取ります。保存していない変更は消えます)")) {
        // 保存せずに読み取る
      } else if (dirty) {
        const sv = await saveCosting(view.id, st, "保存 (読み取りの前)", { title });
        if (!sv.ok) return void toast.error(sv.error ?? "保存できませんでした。");
      }
      const fd = new FormData();
      for (const f of Array.from(fileRef.current?.files ?? [])) fd.append("files", f);
      for (const a of pickedFiles) fd.append("attachmentId", a);
      const res = await readCostingFiles(view.id, fd);
      if (!res.data) return void toast.error(res.error ?? "読み取れませんでした。");
      adopt(res.data);
      if (fileRef.current) fileRef.current.value = "";
      setPickedFiles([]);
      if (res.error) toast.warn(res.error);
      else toast.success("見積書を読み取りました。元の見積書と見比べて、要確認の行を確かめてください。");
    });

  const restore = (index: number, note: string) => {
    if (!confirm(`「${note}」の内容に戻しますか？ (今の内容も版として残ります)`)) return;
    start(async () => {
      if (dirty) {
        const sv = await saveCosting(view.id, st, "保存 (戻す前)", { title });
        if (!sv.ok) return void toast.error(sv.error ?? "保存できませんでした。");
      }
      const res = await restoreCostingVersion(view.id, index);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "戻せませんでした。");
      adopt(res.data);
      toast.success("前の版の内容に戻しました。");
    });
  };

  /** 元の見積書と見比べて確かめた (合計が合わない・要確認の行がある見積は、確かめるまで見積書に反映できない) */
  const confirmSource = (sourceId: string, undo = false) =>
    start(async () => {
      if (dirty) {
        const sv = await saveCosting(view.id, st, "保存 (確かめる前)", { title });
        if (!sv.ok) return void toast.error(sv.error ?? "保存できませんでした。");
      }
      const res = await confirmCostingSource(view.id, sourceId, undo);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "記録できませんでした。");
      adopt(res.data);
      toast.success(undo ? "「確かめました」を取り消しました。" : "確かめたことを記録しました。");
    });

  const linesBySource = (sid?: string) => st.lines.filter((l) => (sid ? l.sourceId === sid : !l.sourceId));
  /** 元の見積書と並べて見比べる見積 */
  const [sideBy, setSideBy] = useState<string | null>(null);
  const viewerFiles = (src: CostingState["sources"][number]): ViewerFile[] =>
    src.files.map((f) => {
      const pdf = /\.pdf$/i.test(f.key ?? f.name);
      if (f.attachmentId) return { name: f.name, url: `/api/attachments/${f.attachmentId}`, pdf, pages: `/api/attachments/${f.attachmentId}/page`, info: pdf ? `/api/attachments/${f.attachmentId}/page?info=1` : undefined };
      const base = `/api/costing/${view.id}/file?key=${encodeURIComponent(f.key ?? "")}`;
      return { name: f.name, url: base, pdf, info: pdf ? `${base}&info=1` : undefined };
    });
  const lineName = new Map(st.lines.map((l) => [l.id, l]));
  const basisText = st.basis.kind === "margin" ? `粗利率 ${pct(st.basis.rate)} から見積総額を決めています` : st.basis.kind === "total" ? `見積総額 (税抜) ${yen(st.basis.amount)} を決めています` : "単価を手で決めたため、ほかの項目の振り分けをそのままにしています (総額は振り分けの合計)";

  return (
    <div className="space-y-4" data-testid="costing-editor">
      {/* まとめ */}
      <Card>
        <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-5" data-testid="costing-summary">
          <Sum label="原価の合計 (税抜)" value={yen(r.cost)} />
          <Sum label="見積 (税抜)" value={yen(r.totalEx)} />
          <Sum label="粗利" value={yen(r.profit)} tone={r.profit < 0 ? "bad" : undefined} />
          <Sum label="粗利率" value={pct(r.margin)} tone={r.margin !== undefined && r.margin < 0.15 ? "warn" : undefined} testid="costing-margin" />
          <Sum label={`お客様向けの合計 (${st.taxMode === "included" ? "内税" : "外税"}・税込)`} value={yen(r.totalIncl)} />
        </div>
        <p className="mt-2 text-xs text-ink-3">{basisText}。原価・粗利・粗利率は社内の画面だけに出し、お客様向けの見積書・PDF には載りません。</p>
        {r.warnings.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs text-warn" data-testid="costing-warnings">
            {r.warnings.map((w) => (
              <li key={w}>・{w}</li>
            ))}
          </ul>
        )}
      </Card>

      {/* ① 協力業者様の見積 */}
      <Card id="sources">
        <CardHeader title="① 協力業者様の見積 (原価)" description="PDF・写真を選んで「AI で読み取る」。表紙と内訳書のように同じ見積のファイルは一緒に選ぶと 1 つの見積として読み取ります。明細の合計と見積書の合計を照らし合わせ、合わないときは知らせます。原価は税抜にそろえます" />
        {canEdit && (
          <div className="mb-3 space-y-2 rounded-lg border border-dashed border-line p-3">
            <input ref={fileRef} type="file" multiple accept=".pdf,image/*" className="block w-full text-sm" data-testid="costing-files" />
            {caseFiles.length > 0 && (
              <details className="text-sm">
                <summary className="cursor-pointer text-ink-2">この案件・お客様に登録済みの資料から選ぶ ({caseFiles.length} 件。メール・LINE で届いて登録した見積書など)</summary>
                <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto">
                  {caseFiles.map((f) => (
                    <li key={f.id}>
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={pickedFiles.includes(f.id)} onChange={(e) => setPickedFiles((p) => (e.target.checked ? [...p, f.id] : p.filter((x) => x !== f.id)))} />
                        <span className="truncate">{f.name}</span>
                        <span className="text-xs text-ink-3">{f.where}</span>
                        <a href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">開く</a>
                      </label>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={buttonClass("primary", "sm")} disabled={pending} onClick={readFiles} data-testid="costing-read">
                {pending ? "処理中…" : "AI で読み取る"}
              </button>
              <button type="button" className={buttonClass("secondary", "sm")} disabled={pending} onClick={addLine} data-testid="costing-add-line">
                原価の行を手で追加
              </button>
              <span className="text-xs text-ink-3">1 回 4.4 MB まで。読み取りには 10〜40 秒ほどかかります</span>
            </div>
          </div>
        )}
        {st.sources.length === 0 && st.lines.length === 0 && <p className="text-sm text-ink-3">まだ原価がありません。協力業者様の見積書を読み取るか、原価の行を手で追加してください。</p>}
        <div className="space-y-3">
          {st.sources.map((src) => {
            const chk = sourceCheck(src, st.lines);
            return (
              <div key={src.id} className="rounded-lg border border-line p-2" data-testid="costing-source">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-semibold text-ink">{src.vendor || "協力業者"}</span>
                  {src.title && <span className="text-ink-2">{src.title}</span>}
                  {src.date && <span className="text-xs text-ink-3">{src.date}</span>}
                  <Badge tone={src.taxBasis === "included" ? "warn" : "neutral"}>{src.taxBasis === "included" ? "税込 → 税抜に直した" : src.taxBasis === "excluded" ? "税抜" : "税抜として扱う"}</Badge>
                  {chk.ok ? <Badge tone="good">合計と一致 {yen(chk.sum)}</Badge> : src.statedExTax !== undefined ? <Badge tone="critical">要確認: 明細 {yen(chk.sum)} / 見積書 {yen(src.statedExTax)}</Badge> : <Badge tone="warn">合計を確かめられません</Badge>}
                  {src.files.map((f, i) => (
                    <a key={i} href={f.attachmentId ? `/api/attachments/${f.attachmentId}` : `/api/costing/${view.id}/file?key=${encodeURIComponent(f.key ?? "")}`} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                      {f.name}
                    </a>
                  ))}
                  {canEdit && (
                    <button type="button" className="ml-auto text-xs text-critical hover:underline" onClick={() => removeSource(src.id)}>
                      この見積を外す
                    </button>
                  )}
                </div>
                {(src.confirmedAt || sourceNeedsConfirm(src, st.lines)) && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs" data-testid="costing-source-confirm">
                    {src.confirmedAt ? (
                      <>
                        <Badge tone="good">確認済み {view.confirmers[src.confirmedBy ?? ""] ?? ""} {src.confirmedAt.slice(5, 16).replace("-", "/").replace("T", " ")}</Badge>
                        {canEdit && (
                          <button type="button" className="text-ink-3 hover:underline" disabled={pending} onClick={() => confirmSource(src.id, true)}>
                            取り消す
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <span className="text-critical">見積書に反映する前に、元の見積書と見比べて確かめてください ({!chk.ok || st.lines.some((l) => l.sourceId === src.id && l.check) ? "合計が合わない・要確認の行があります" : "税抜か税込かが見積書に書かれていません。税抜の金額でよいか確かめてください"})。</span>
                        {canEdit && (
                          <button type="button" className={buttonClass("secondary", "sm")} disabled={pending} onClick={() => confirmSource(src.id)} data-testid="costing-source-confirm-btn">
                            元の見積書と見比べて確かめました
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
                {src.warnings.length > 0 && (
                  <ul className="mt-1 text-xs text-warn">
                    {src.warnings.map((w) => (
                      <li key={w}>・{w}</li>
                    ))}
                  </ul>
                )}
                {src.files.length > 0 && (
                  <button type="button" className="mt-1 text-xs text-accent hover:underline" onClick={() => setSideBy((x) => (x === src.id ? null : src.id))} data-testid="costing-side-by-side">
                    {sideBy === src.id ? "並べて見るのをやめる" : "元の見積書と並べて確かめる"}
                  </button>
                )}
                {sideBy === src.id ? (
                  <div className="mt-2 grid grid-cols-1 gap-2 @4xl:grid-cols-2">
                    <div className="@4xl:sticky @4xl:top-2 @4xl:self-start">
                      <QuoteFileViewer files={viewerFiles(src)} />
                    </div>
                    <LineTable lines={linesBySource(src.id)} canEdit={canEdit} setLine={setLine} removeLine={removeLine} />
                  </div>
                ) : (
                  <LineTable lines={linesBySource(src.id)} canEdit={canEdit} setLine={setLine} removeLine={removeLine} />
                )}
              </div>
            );
          })}
          {linesBySource(undefined).length > 0 && (
            <div className="rounded-lg border border-line p-2">
              <div className="text-sm font-semibold text-ink">手で入力した原価</div>
              <LineTable lines={linesBySource(undefined)} canEdit={canEdit} setLine={setLine} removeLine={removeLine} showVendor />
            </div>
          )}
        </div>
      </Card>

      {/* ② 粗利率と見積総額 */}
      <Card id="margin">
        <CardHeader title="② 粗利率と見積総額" description="案件ごとに目標の粗利率を選ぶと、見積総額 = 原価 ÷ (1 − 粗利率) をシステムが計算します。見積総額 (税抜) を先に入れて、粗利率を確かめることもできます。粗利率 = 粗利 ÷ 見積金額 (税抜)" />
        <div className="flex flex-wrap items-center gap-2" data-testid="costing-margin-buttons">
          {cfg.marginOptions.map((m) => (
            <button key={m} type="button" disabled={!canEdit} className={buttonClass(st.basis.kind === "margin" && Math.abs(st.basis.rate * 100 - m) < 0.01 ? "primary" : "secondary", "sm")} onClick={() => apply([{ op: "set_margin", rate: m / 100 }])}>
              粗利率 {m}％
            </button>
          ))}
          <span className="flex items-center gap-1">
            <input className={`${input} w-20`} inputMode="decimal" placeholder="28.5" value={marginIn} onChange={(e) => setMarginIn(e.target.value)} disabled={!canEdit} aria-label="粗利率 (％)" />
            <span className="text-sm">％</span>
            <button type="button" className={buttonClass("secondary", "sm")} disabled={!canEdit || numIn(marginIn) === undefined} onClick={() => (apply([{ op: "set_margin", rate: numIn(marginIn)! / 100 }]), setMarginIn(""))}>
              この粗利率にする
            </button>
          </span>
          <span className="flex items-center gap-1">
            <input className={`${input} w-32`} inputMode="numeric" placeholder="3,930,000" value={totalIn} onChange={(e) => setTotalIn(e.target.value)} disabled={!canEdit} aria-label="見積総額 (税抜)" />
            <span className="text-sm">円 (税抜)</span>
            <button type="button" className={buttonClass("secondary", "sm")} disabled={!canEdit || !(numIn(totalIn) ?? 0)} onClick={() => (apply([{ op: "set_total", amount: numIn(totalIn)! }]), setTotalIn(""))}>
              この総額にする
            </button>
          </span>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3 @3xl:grid-cols-[minmax(0,1fr)_auto]">
          <label className="text-sm">
            <span className="text-ink-2">粗利率を決めた理由 (工事の内容・お客様との関係・受注状況など。社内のメモ)</span>
            <textarea className={`${input} mt-1`} rows={2} maxLength={500} value={st.reason ?? ""} onChange={(e) => setSt((s) => ({ ...s, reason: e.target.value }))} disabled={!canEdit} data-testid="costing-reason" />
          </label>
          <div className="text-sm">
            <span className="text-ink-2">お客様向けの単価</span>
            <div className="mt-1 flex gap-1">
              {(["included", "excluded"] as const).map((m) => (
                <button key={m} type="button" disabled={!canEdit} className={buttonClass(st.taxMode === m ? "primary" : "secondary", "sm")} onClick={() => apply([{ op: "set_tax", taxMode: m }])}>
                  {m === "included" ? "内税 (税込)" : "外税 (税抜)"}
                </button>
              ))}
            </div>
          </div>
        </div>
      </Card>

      {/* ③ 振り分け */}
      <Card id="items">
        <CardHeader title="③ 見積総額を項目に振り分ける" description={`項目ごとに濃淡をつけます。「利益を厚めに・標準・薄めに」の項目は、見積総額に合うようにシステムが金額を決めます (重み 厚め ${cfg.weights.thick}・標準 ${cfg.weights.normal}・薄め ${cfg.weights.thin})。「原価のまま」「粗利率を指定」「単価を手で決めた」項目は動かしません。単価はきりのよい金額にそろえます`} />
        {r.unassigned.length > 0 && canEdit && (
          <Note tone="warn">
            見積の項目にまとめていない原価の行が {r.unassigned.length} 行あります。{" "}
            <button type="button" className="text-accent underline" onClick={unassignedToItems}>
              1 行ずつ項目にする
            </button>
          </Note>
        )}
        {canEdit && picked.length >= 2 && (
          <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft p-2 text-sm" data-testid="costing-merge-bar">
            選んだ {picked.length} 項目を 1 つにまとめる (ほかの項目に含める):
            <input className={`${input} w-56`} placeholder={st.items.find((i) => i.id === picked[0])?.name ?? "品名"} value={mergeName} onChange={(e) => setMergeName(e.target.value)} />
            <button type="button" className={buttonClass("primary", "sm")} onClick={() => (apply([{ op: "merge", itemIds: picked, name: mergeName || undefined }]), setPicked([]), setMergeName(""))} data-testid="costing-merge">
              まとめる
            </button>
            <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setPicked([])}>
              選ぶのをやめる
            </button>
          </div>
        )}
        <div className="space-y-2" data-testid="costing-items">
          {r.items.map((ri, idx) => {
            const it = st.items.find((x) => x.id === ri.id)!;
            return (
              <div key={ri.id} className={`rounded-lg border p-2 ${ri.belowCost ? "border-critical" : "border-line"}`} data-testid="costing-item">
                <div className="grid grid-cols-1 gap-2 @4xl:grid-cols-[auto_minmax(0,1.6fr)_minmax(0,0.7fr)_minmax(0,1.1fr)_minmax(0,1.2fr)]">
                  <div className="flex items-start gap-1 pt-1">
                    {canEdit && <input type="checkbox" aria-label="まとめる項目に選ぶ" checked={picked.includes(ri.id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, ri.id] : p.filter((x) => x !== ri.id)))} />}
                    <span className="w-5 text-right text-xs text-ink-3">{idx + 1}</span>
                  </div>
                  <div className="space-y-1">
                    <input className={input} value={it.name} onChange={(e) => setItem(it.id, { name: e.target.value })} disabled={!canEdit} aria-label="品名" />
                    <input className={`${input} text-xs`} placeholder="仕様 (お客様向け)" value={it.spec ?? ""} onChange={(e) => setItem(it.id, { spec: e.target.value })} disabled={!canEdit} aria-label="仕様" />
                    <select className={`${input} text-xs`} value={it.category} onChange={(e) => setItem(it.id, { category: e.target.value })} disabled={!canEdit} aria-label="区分">
                      {cfg.categories.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <div className="flex gap-1">
                      <input className={`${input} w-20`} inputMode="decimal" value={String(it.qty)} onChange={(e) => setItem(it.id, { qty: numIn(e.target.value) ?? it.qty })} disabled={!canEdit} aria-label="数量" />
                      <input className={`${input} w-14`} value={it.unit} onChange={(e) => setItem(it.id, { unit: e.target.value })} disabled={!canEdit} aria-label="単位" />
                    </div>
                    <div className="text-xs text-ink-3">原価 {yen(ri.cost)}</div>
                    <details className="text-xs text-ink-3">
                      <summary className="cursor-pointer">内訳 {ri.lineCount} 行</summary>
                      <ul>
                        {it.lineIds.map((lid) => {
                          const l = lineName.get(lid);
                          return l ? <li key={lid}>{l.vendor ? `${l.vendor}: ` : ""}{l.name} {yen(l.amount)}</li> : null;
                        })}
                      </ul>
                      {canEdit && it.lineIds.length > 1 && (
                        <button type="button" className="text-accent underline" onClick={() => apply([{ op: "split", itemId: it.id }])}>
                          元の行に分ける
                        </button>
                      )}
                    </details>
                  </div>
                  <div className="space-y-1">
                    <select className={input} value={it.fixedUnit !== undefined ? "fixed" : it.weight} disabled={!canEdit} aria-label="濃淡" data-testid="costing-weight" onChange={(e) => {
                      const w = e.target.value as CostWeight | "fixed";
                      if (w === "fixed") return setPriceAsk({ itemId: it.id, value: ri.unitEx });
                      apply([{ op: "set_weight", itemIds: [it.id], weight: w, ...(w === "margin" ? { rate: it.margin ?? ri.margin ?? 0.3 } : {}) }]);
                    }}>
                      {WEIGHTS.map((w) => (
                        <option key={w} value={w}>
                          {WEIGHT_LABEL[w]}
                        </option>
                      ))}
                      <option value="fixed">単価を手で決める</option>
                    </select>
                    {it.weight === "margin" && it.fixedUnit === undefined && (
                      <span className="flex items-center gap-1 text-xs">
                        粗利率
                        <input className={`${input} w-16`} inputMode="decimal" defaultValue={((it.margin ?? 0) * 100).toFixed(1)} disabled={!canEdit} onBlur={(e) => {
                          const v = numIn(e.target.value);
                          if (v !== undefined) apply([{ op: "set_weight", itemIds: [it.id], weight: "margin", rate: v / 100 }]);
                        }} aria-label="この項目の粗利率 (％)" />
                        ％
                      </span>
                    )}
                    {it.fixedUnit !== undefined && canEdit && (
                      <button type="button" className="text-xs text-accent underline" onClick={() => apply([{ op: "clear_price", itemIds: [it.id] }])}>
                        単価の指定をやめる
                      </button>
                    )}
                    <div className="text-xs text-ink-3">{catLabel.get(it.category)}</div>
                  </div>
                  <div className="space-y-1 text-right">
                    <div className="flex items-center justify-end gap-1">
                      <span className="text-xs text-ink-3">単価 (税抜)</span>
                      <input
                        key={`${ri.id}:${ri.unitEx}`}
                        className={`${input} w-28 text-right tnum`}
                        inputMode="numeric"
                        defaultValue={ri.unitEx.toLocaleString("ja-JP")}
                        disabled={!canEdit}
                        aria-label="単価 (税抜)"
                        data-testid="costing-unit"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                        onBlur={(e) => {
                          const v = numIn(e.target.value);
                          if (v !== undefined && v !== ri.unitEx) setPriceAsk({ itemId: it.id, value: v });
                        }}
                      />
                    </div>
                    <div className="text-sm font-semibold tnum">{yen(ri.amountEx)}</div>
                    {st.taxMode === "included" && <div className="text-xs text-ink-3 tnum">税込 {yen(ri.unitPrice)} × {ri.qty} = {yen(ri.amount)}</div>}
                    <div className={`text-xs tnum ${ri.belowCost ? "text-critical" : "text-ink-2"}`}>
                      粗利率 {pct(ri.margin)}
                      {ri.fixed ? " · 単価を指定" : ""}
                      {ri.adjusted ? " · 端数を調整" : ""}
                    </div>
                    {canEdit && (
                      <div className="flex justify-end gap-1 text-xs">
                        <button type="button" className="text-ink-3 hover:text-ink" onClick={() => moveItem(it.id, -1)} aria-label="上へ">↑</button>
                        <button type="button" className="text-ink-3 hover:text-ink" onClick={() => moveItem(it.id, 1)} aria-label="下へ">↓</button>
                      </div>
                    )}
                  </div>
                </div>
                {priceAsk?.itemId === it.id && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-warn-soft p-2 text-sm" data-testid="costing-price-ask">
                    単価 (税抜) を
                    <input className={`${input} w-28 text-right`} inputMode="numeric" value={priceAsk.value} onChange={(e) => setPriceAsk({ itemId: it.id, value: numIn(e.target.value) ?? 0 })} />
                    円に:
                    <button type="button" className={buttonClass("primary", "sm")} onClick={() => (apply([{ op: "set_price", itemId: it.id, unitPrice: priceAsk.value, keepTotal: true }]), setPriceAsk(null))} data-testid="costing-keep-total">
                      ほかの項目で調整して総額を変えない
                    </button>
                    <button type="button" className={buttonClass("secondary", "sm")} onClick={() => (apply([{ op: "set_price", itemId: it.id, unitPrice: priceAsk.value, keepTotal: false }]), setPriceAsk(null))}>
                      総額を変える
                    </button>
                    <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setPriceAsk(null)}>
                      やめる
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {st.basis.kind !== "factor" && r.items.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sm" data-testid="costing-rounding">
            {r.roundingDiff === 0 ? (
              <span className="text-ink-2">単価をそろえた合計は、決めた見積総額 {yen(r.target)} (税抜) と同じです。</span>
            ) : (
              <span className="text-warn">
                単価をきりのよい金額にそろえたため、決めた見積総額 {yen(r.target)} より {yen(Math.abs(r.roundingDiff))} {r.roundingDiff > 0 ? "多く" : "少なく"}なっています。
              </span>
            )}
            <label className="flex items-center gap-1">
              端数を調整する項目
              <select className={`${input} w-auto`} value={st.adjustItemId ?? ""} disabled={!canEdit} onChange={(e) => apply([{ op: "adjust_item", ...(e.target.value ? { itemId: e.target.value } : {}) }])}>
                <option value="">調整しない (差をそのまま)</option>
                {st.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </Card>

      {/* ⑤ チャット */}
      {canEdit && (
        <Card id="chat">
          <CardHeader title="チャットで調整" description="例:「粗利率を30％に」「土間を少し厚めに、フェンスを薄めに」「解体の項目をまとめて」「カーポートの単価を450,000円に」。AI は変える項目と変え方を選ぶだけで、金額はシステムが計算します。変更の前と後を確かめてから反映します" />
          <div className="flex flex-col gap-2 @3xl:flex-row">
            <textarea className={`${input} flex-1`} rows={2} value={chat} onChange={(e) => setChat(e.target.value)} placeholder="指示を書いてください" data-testid="costing-chat" maxLength={500} />
            <button type="button" className={buttonClass("primary", "sm")} disabled={pending || !chat.trim()} onClick={sendChat} data-testid="costing-chat-send">
              {pending ? "考え中…" : "変更の案を見る"}
            </button>
          </div>
          {plan && (
            <div className="mt-3 rounded-lg border border-line p-2 text-sm" data-testid="costing-chat-plan">
              <p className="text-ink">{plan.reply}</p>
              {plan.ops.length > 0 && (
                <ul className="mt-1 text-xs text-ink-2">
                  {plan.ops.map((o) => (
                    <li key={o}>・{o}</li>
                  ))}
                </ul>
              )}
              {plan.errors.length > 0 && <p className="mt-1 text-xs text-warn">{plan.errors.join(" ")}</p>}
              {plan.diff.changed && <DiffTable diff={plan.diff} />}
              <div className="mt-2 flex gap-2">
                <button type="button" className={buttonClass("primary", "sm")} disabled={pending || !plan.diff.changed} onClick={() => {
                  const next = plan.state;
                  setSt(next);
                  setPlan(null);
                  setChat("");
                  save(`チャット: ${plan.text.slice(0, 60)}`, next);
                }} data-testid="costing-chat-apply">
                  この内容で反映して保存
                </button>
                <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setPlan(null)}>
                  やめる
                </button>
              </div>
            </div>
          )}
        </Card>
      )}

      {/* 保存・版 */}
      <Card id="versions">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
            <span className="shrink-0 text-ink-2">件名</span>
            <input className={input} value={title} onChange={(e) => setTitle(e.target.value)} disabled={!canEdit} maxLength={120} />
          </label>
          {canEdit && (
            <button type="button" className={buttonClass(dirty ? "primary" : "secondary", "sm")} disabled={pending || !dirty} onClick={() => save("保存")} data-testid="costing-save">
              {dirty ? "保存する" : "保存済み"}
            </button>
          )}
        </div>
        {dirty && <p className="mt-1 text-xs text-warn">保存していない変更があります。見積書に反映する前に保存してください。</p>}
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer text-ink-2">版の履歴 ({view.versions.length} 件。いつでも前の内容に戻せます)</summary>
          <ul className="mt-1 divide-y divide-line">
            {view.versions.map((v) => (
              <li key={v.index} className="flex flex-wrap items-center gap-2 py-1 text-xs">
                <span className="text-ink-3">{v.at.slice(0, 16).replace("T", " ")}</span>
                <span className="text-ink">{v.note}</span>
                <span className="text-ink-3">{v.byName}</span>
                <span className="tnum">{yen(v.totalIncl)} · 粗利率 {pct(v.margin)}</span>
                {canEdit && v.index > 0 && (
                  <button type="button" className="text-accent underline" onClick={() => restore(v.index, v.note)}>
                    この版に戻す
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      </Card>

      <ReflectPreview r={r} taxMode={st.taxMode} dirty={dirty} />
    </div>
  );
}

function Sum({ label, value, tone, testid }: { label: string; value: string; tone?: "bad" | "warn"; testid?: string }) {
  return (
    <div className="rounded-lg bg-accent-soft p-2" data-testid={testid}>
      <div className="text-[11px] text-ink-3">{label}</div>
      <div className={`text-lg font-semibold tnum ${tone === "bad" ? "text-critical" : tone === "warn" ? "text-warn" : "text-ink"}`}>{value}</div>
    </div>
  );
}

function LineTable({ lines, canEdit, setLine, removeLine, showVendor }: { lines: CostLine[]; canEdit: boolean; setLine: (id: string, p: Partial<CostLine>) => void; removeLine: (id: string) => void; showVendor?: boolean }) {
  if (!lines.length) return null;
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full min-w-[640px] text-xs">
        <thead>
          <tr className="text-left text-ink-3">
            {showVendor && <th className="px-1">業者</th>}
            <th className="px-1">品名</th>
            <th className="px-1">仕様・メーカー・品番</th>
            <th className="px-1 text-right">数量</th>
            <th className="px-1">単位</th>
            <th className="px-1 text-right">単価</th>
            <th className="px-1 text-right">原価 (税抜)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className={l.check ? "bg-warn-soft" : ""} data-testid="costing-line">
              {showVendor && (
                <td className="px-1">
                  <input className={input} value={l.vendor} onChange={(e) => setLine(l.id, { vendor: e.target.value })} disabled={!canEdit} aria-label="業者" />
                </td>
              )}
              <td className="px-1">
                <input className={input} value={l.name} onChange={(e) => setLine(l.id, { name: e.target.value })} disabled={!canEdit} aria-label="品名" />
              </td>
              <td className="px-1 text-ink-2">{[l.spec, l.maker, l.partNo].filter(Boolean).join(" ")}</td>
              <td className="px-1 text-right tnum">{l.qty ?? ""}</td>
              <td className="px-1">{l.unit ?? ""}</td>
              <td className="px-1 text-right tnum">{l.unitCost !== undefined ? l.unitCost.toLocaleString("ja-JP") : ""}</td>
              <td className="px-1 text-right">
                <input
                  key={`${l.id}:${l.amount}`}
                  className={`${input} w-28 text-right tnum`}
                  inputMode="numeric"
                  defaultValue={l.amount.toLocaleString("ja-JP")}
                  disabled={!canEdit}
                  aria-label="原価 (税抜)"
                  onBlur={(e) => {
                    const v = numIn(e.target.value);
                    if (v !== undefined && v !== l.amount) setLine(l.id, { amount: Math.round(v), check: undefined });
                  }}
                />
              </td>
              <td className="px-1 text-right">
                {l.check && <span className="mr-1 text-warn">要確認</span>}
                {canEdit && (
                  <button type="button" className="text-critical" onClick={() => removeLine(l.id)} aria-label="行を削除">
                    ×
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DiffTable({ diff }: { diff: CostingDiff }) {
  const rows = diff.rows.filter((r) => r.kind !== "same");
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full min-w-[520px] text-xs" data-testid="costing-diff">
        <thead>
          <tr className="text-left text-ink-3">
            <th className="px-1">項目</th>
            <th className="px-1 text-right">変更前 (税抜)</th>
            <th className="px-1 text-right">変更後 (税抜)</th>
            <th className="px-1 text-right">粗利率</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="px-1">
                {r.name}
                {r.kind === "added" ? " (新)" : r.kind === "removed" ? " (まとめて消える)" : ""}
                {r.before && r.after && r.before.weight !== r.after.weight ? ` · ${WEIGHT_LABEL[r.before.weight]} → ${WEIGHT_LABEL[r.after.weight]}` : ""}
              </td>
              <td className="px-1 text-right tnum">{r.before ? yen(r.before.amountEx) : "―"}</td>
              <td className="px-1 text-right tnum">{r.after ? yen(r.after.amountEx) : "―"}</td>
              <td className="px-1 text-right tnum">
                {pct(r.before?.margin)} → {pct(r.after?.margin)}
              </td>
            </tr>
          ))}
          <tr className="border-t border-line font-semibold">
            <td className="px-1">合計 (税抜) / 粗利率</td>
            <td className="px-1 text-right tnum">{yen(diff.before.totalEx)}</td>
            <td className="px-1 text-right tnum">{yen(diff.after.totalEx)}</td>
            <td className="px-1 text-right tnum">
              {pct(diff.before.margin)} → {pct(diff.after.margin)}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** ④ お客様向けの見積書に載る内容 (原価・粗利率は載らない)。反映のフォームはページ (サーバー) 側 */
function ReflectPreview({ r, taxMode, dirty }: { r: ReturnType<typeof computeCosting>; taxMode: "included" | "excluded"; dirty: boolean }) {
  return (
    <Card id="preview">
      <CardHeader title="④ お客様向けの見積書に載る内容" description={`品名・仕様・数量・単位・単価・金額だけが載ります (${taxMode === "included" ? "内税: 単価は税込" : "外税: 単価は税抜、消費税は合計に加算"})。原価・粗利率は載りません`} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-sm" data-testid="costing-preview">
          <thead>
            <tr className="text-left text-xs text-ink-3">
              <th className="px-1">品名</th>
              <th className="px-1">仕様</th>
              <th className="px-1 text-right">数量</th>
              <th className="px-1">単位</th>
              <th className="px-1 text-right">単価</th>
              <th className="px-1 text-right">金額</th>
            </tr>
          </thead>
          <tbody>
            {r.items.map((i) => (
              <tr key={i.id} className="border-t border-line">
                <td className="px-1">{i.name}</td>
                <td className="px-1 text-xs text-ink-2">{i.spec ?? ""}</td>
                <td className="px-1 text-right tnum">{i.qty}</td>
                <td className="px-1">{i.unit}</td>
                <td className="px-1 text-right tnum">{i.unitPrice.toLocaleString("ja-JP")}</td>
                <td className="px-1 text-right tnum">{i.amount.toLocaleString("ja-JP")}</td>
              </tr>
            ))}
            <tr className="border-t border-line font-semibold">
              <td className="px-1" colSpan={5}>
                合計 (税込){taxMode === "included" ? ` · うち消費税 ${r.tax.toLocaleString("ja-JP")}円` : ` · 消費税 ${r.tax.toLocaleString("ja-JP")}円`}
              </td>
              <td className="px-1 text-right tnum">{r.totalIncl.toLocaleString("ja-JP")}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {dirty && <p className="mt-2 text-xs text-warn">保存していない変更があります。下の「見積書に反映」の前に「保存する」を押してください。</p>}
      <p className="mt-2 text-xs text-ink-3">
        反映した見積書は、今までの見積と同じように承認・PDF・受注にできます。<Link href="/quotes" className="text-accent hover:underline">見積の一覧</Link>
      </p>
    </Card>
  );
}
