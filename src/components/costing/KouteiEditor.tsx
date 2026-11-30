"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { Badge, Card, CardHeader, Note, buttonClass } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { closedFromList, ganttPages, mdOf, planKotei, weekdayOf, MAX_DAYS, MAX_TASKS, type KoteiMode, type KoteiState, type KoteiTask } from "@/lib/costing/koutei";
import type { KoteiSheetView } from "@/lib/costing/koutei-view";
import { redraftKoutei, restoreKouteiVersion, saveKoutei } from "@/lib/actions/koutei";
import { KouteiChart } from "./KouteiChart";

/**
 * 工程表の編集の画面 (オプション機能「AI によるリフォーム見積の作成」(7))。
 * 着工日・工程 (見出し・作業・日数・始め方・待ち・業者) を直すと、休業日をよけた日程と工程表 (お客様の書式) がすぐに変わる。
 * 計算は src/lib/costing/koutei.ts (画面とサーバーで同じ)。保存すると版が残る
 */

const input = "w-full rounded-md border border-line bg-white px-2 py-1 text-sm";
const nid = () => `kt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const MODE_LABEL: Record<KoteiMode, string> = { after: "前の工程のあと", with: "同じ日に始める", date: "開始日を指定" };

export function KouteiEditor({ initial, company, canEdit }: { initial: KoteiSheetView; company: string; canEdit: boolean }) {
  const [view, setView] = useState(initial);
  const [st, setSt] = useState<KoteiState>(initial.state);
  const [meta, setMeta] = useState({ title: initial.title, site: initial.site, staffName: initial.staffName });
  const [saved, setSaved] = useState(JSON.stringify([initial.state, initial.title, initial.site, initial.staffName]));
  const [notes, setNotes] = useState<string[]>(initial.notes);
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  const dirty = JSON.stringify([st, meta.title, meta.site, meta.staffName]) !== saved;
  const closed = useMemo(() => closedFromList(view), [view]);
  const plan = useMemo(() => planKotei(st, closed), [st, closed]);
  const pages = useMemo(() => ganttPages(st, plan, closed), [st, plan, closed]);
  const byPlan = useMemo(() => new Map(plan.tasks.map((p) => [p.id, p])), [plan]);
  const itemName = useMemo(() => new Map(view.items.map((i) => [i.id, i.name])), [view.items]);
  const used = new Set(st.tasks.flatMap((t) => t.itemIds ?? []));
  const unused = view.items.filter((i) => !used.has(i.id));

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const adopt = (v: KoteiSheetView) => {
    setView(v);
    setSt(v.state);
    setMeta({ title: v.title, site: v.site, staffName: v.staffName });
    setSaved(JSON.stringify([v.state, v.title, v.site, v.staffName]));
  };
  const setTask = (id: string, p: Partial<KoteiTask>) => setSt((s) => ({ ...s, tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...p } : t)) }));
  const removeTask = (id: string) => setSt((s) => ({ ...s, tasks: s.tasks.filter((t) => t.id !== id).map((t) => (t.ref === id ? { ...t, ref: undefined } : t)) }));
  const moveTask = (id: string, d: -1 | 1) =>
    setSt((s) => {
      const i = s.tasks.findIndex((t) => t.id === id);
      const j = i + d;
      if (i < 0 || j < 0 || j >= s.tasks.length) return s;
      const tasks = [...s.tasks];
      [tasks[i], tasks[j]] = [tasks[j], tasks[i]];
      return { ...s, tasks };
    });
  const addTask = (after?: string) =>
    setSt((s) => {
      if (s.tasks.length >= MAX_TASKS) return s;
      const i = after ? s.tasks.findIndex((t) => t.id === after) : s.tasks.length - 1;
      const prev = s.tasks[i];
      const t: KoteiTask = { id: nid(), group: prev?.group ?? "工事", label: "", days: 1, mode: "after" };
      const tasks = [...s.tasks];
      tasks.splice(i + 1, 0, t);
      return { ...s, tasks };
    });
  const save = () =>
    start(async () => {
      const res = await saveKoutei(view.id, st, note || "保存", meta);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "保存できませんでした。");
      adopt(res.data);
      setNote("");
      toast.success("保存しました (版として残りました)。印刷・Excel・予定表への登録は保存した内容で行います。");
    });
  const redraft = () => {
    if (dirty || st.tasks.length) {
      if (!confirm("見積の項目から工程の案を作り直しますか？ 今の工程は画面の上で置き換わります (保存するまでは元に戻せます)。")) return;
    }
    start(async () => {
      const res = await redraftKoutei(view.id, st.start);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "案を作れませんでした。");
      setSt({ ...res.data.state, remarks: st.remarks });
      setNotes(res.data.notes);
      toast.success(res.data.via === "ai" ? "AI で案を作り直しました。確かめてから保存してください。" : "区分の目安で案を作り直しました。確かめてから保存してください。");
    });
  };
  const restore = (index: number, n: string) => {
    if (!confirm(`「${n}」の内容に戻しますか？ (今の内容も版として残ります)`)) return;
    start(async () => {
      if (dirty) {
        const sv = await saveKoutei(view.id, st, "保存 (戻す前)", meta);
        if (!sv.ok) return void toast.error(sv.error ?? "保存できませんでした。");
      }
      const res = await restoreKouteiVersion(view.id, index);
      if (!res.ok || !res.data) return void toast.error(res.error ?? "戻せませんでした。");
      adopt(res.data);
      toast.success("前の版の内容に戻しました。");
    });
  };

  return (
    <div className="space-y-4" data-testid="koutei-editor">
      <Card>
        <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-4">
          <label className="text-sm @3xl:col-span-2">
            <span className="text-ink-2">工事名</span>
            <input className={input} value={meta.title} onChange={(e) => setMeta((m) => ({ ...m, title: e.target.value }))} disabled={!canEdit} maxLength={120} />
          </label>
          <label className="text-sm">
            <span className="text-ink-2">着工日</span>
            <input type="date" className={input} value={st.start} onChange={(e) => e.target.value && setSt((s) => ({ ...s, start: e.target.value }))} disabled={!canEdit} data-testid="koutei-start" />
          </label>
          <label className="text-sm">
            <span className="text-ink-2">担当者</span>
            <input className={input} value={meta.staffName} onChange={(e) => setMeta((m) => ({ ...m, staffName: e.target.value }))} disabled={!canEdit} maxLength={40} />
          </label>
          <label className="text-sm @3xl:col-span-2">
            <span className="text-ink-2">工事場所</span>
            <input className={input} value={meta.site} onChange={(e) => setMeta((m) => ({ ...m, site: e.target.value }))} disabled={!canEdit} maxLength={200} />
          </label>
          <label className="text-sm @3xl:col-span-2">
            <span className="text-ink-2">備考 (工程表の下の欄)</span>
            <input className={input} value={st.remarks} onChange={(e) => setSt((s) => ({ ...s, remarks: e.target.value }))} disabled={!canEdit} maxLength={400} />
          </label>
        </div>
        <p className="mt-2 text-sm text-ink" data-testid="koutei-summary">
          {plan.start && plan.end ? (
            <>
              工期 <b className="tnum">{mdOf(plan.start)}（{weekdayOf(plan.start)}）〜 {mdOf(plan.end)}（{weekdayOf(plan.end)}）</b> · 作業日 {plan.workdays} 日 · 工程 {st.tasks.length} 件
            </>
          ) : (
            "工程を足してください。"
          )}
          <span className="ml-2 text-xs text-ink-3">休業日 (休日カレンダー) は作業しない日として飛ばします。</span>
        </p>
        {[...notes, ...plan.warnings].length > 0 && (
          <ul className="mt-2 space-y-0.5 text-xs text-warn" data-testid="koutei-notes">
            {[...notes, ...plan.warnings].map((n) => (
              <li key={n}>・{n}</li>
            ))}
          </ul>
        )}
      </Card>

      <Card id="tasks">
        <CardHeader
          title="工程 (作業の順番)"
          description="見出しは工程表の左の列 (工事の種類・場所)。同じ見出しで日が重ならない工程は同じ行に並びます。「前の工程のあと」は基準の工程 (選ばなければ前の工程すべて) が終わった次の作業日から (待ちの日数 = 養生など)、「同じ日に始める」は別の職人が並んで入るとき"
          action={
            canEdit ? (
              <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass("secondary", "sm")} onClick={redraft} disabled={pending} data-testid="koutei-redraft">
                  {pending ? "処理中…" : "見積の項目から案を作り直す"}
                </button>
                <button type="button" className={buttonClass("ghost", "sm")} onClick={() => addTask()} disabled={pending || st.tasks.length >= MAX_TASKS}>
                  工程を追加
                </button>
              </div>
            ) : undefined
          }
        />
        <div className="space-y-2">
          {st.tasks.map((t, i) => {
            const p = byPlan.get(t.id);
            return (
              <div key={t.id} className="rounded-lg border border-line p-2" data-testid="koutei-task">
                <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-12">
                  <label className="col-span-2 text-xs @3xl:col-span-3">
                    <span className="text-ink-3">{i + 1}. 見出し</span>
                    <input className={input} value={t.group} onChange={(e) => setTask(t.id, { group: e.target.value })} disabled={!canEdit} maxLength={40} aria-label="見出し" />
                  </label>
                  <label className="col-span-2 text-xs @3xl:col-span-3">
                    <span className="text-ink-3">作業 (棒に書く文字)</span>
                    <input className={input} value={t.label} onChange={(e) => setTask(t.id, { label: e.target.value })} disabled={!canEdit} maxLength={60} aria-label="作業" />
                  </label>
                  <label className="text-xs @3xl:col-span-1">
                    <span className="text-ink-3">日数</span>
                    <input type="number" min={1} max={MAX_DAYS} className={`${input} text-right`} value={t.days} onChange={(e) => setTask(t.id, { days: Math.max(1, Math.min(MAX_DAYS, Number(e.target.value) || 1)) })} disabled={!canEdit} aria-label="日数" data-testid="koutei-days" />
                  </label>
                  <label className="text-xs @3xl:col-span-2">
                    <span className="text-ink-3">始め方</span>
                    <select className={input} value={t.mode} onChange={(e) => setTask(t.id, { mode: e.target.value as KoteiMode, ...(e.target.value === "date" && !t.start ? { start: p?.start ?? st.start } : {}) })} disabled={!canEdit} aria-label="始め方">
                      {(Object.keys(MODE_LABEL) as KoteiMode[]).map((m) => (
                        <option key={m} value={m} disabled={m === "with" && i === 0}>
                          {MODE_LABEL[m]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {t.mode === "date" ? (
                    <label className="text-xs @3xl:col-span-2">
                      <span className="text-ink-3">開始日</span>
                      <input type="date" className={input} value={t.start ?? ""} onChange={(e) => setTask(t.id, { start: e.target.value || undefined })} disabled={!canEdit} />
                    </label>
                  ) : (
                    <label className="text-xs @3xl:col-span-2">
                      <span className="text-ink-3">基準の工程</span>
                      <select className={input} value={t.ref ?? ""} onChange={(e) => setTask(t.id, { ref: e.target.value || undefined })} disabled={!canEdit || i === 0} aria-label="基準の工程">
                        <option value="">{t.mode === "with" ? "直前の工程" : "前の工程すべて"}</option>
                        {st.tasks.slice(0, i).map((x, j) => (
                          <option key={x.id} value={x.id}>
                            {j + 1}. {x.label || x.group}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {t.mode === "after" ? (
                    <label className="text-xs @3xl:col-span-1">
                      <span className="text-ink-3">待ち (日)</span>
                      <input type="number" min={0} max={30} className={`${input} text-right`} value={t.lag ?? 0} onChange={(e) => setTask(t.id, { lag: Math.max(0, Math.min(30, Number(e.target.value) || 0)) || undefined })} disabled={!canEdit} aria-label="待ちの日数" />
                    </label>
                  ) : (
                    <span className="hidden @3xl:col-span-1 @3xl:block" />
                  )}
                  <label className="col-span-2 text-xs @3xl:col-span-3">
                    <span className="text-ink-3">業者</span>
                    <input className={input} value={t.vendor ?? ""} onChange={(e) => setTask(t.id, { vendor: e.target.value || undefined })} disabled={!canEdit} maxLength={60} aria-label="業者" />
                  </label>
                  <label className="col-span-2 text-xs @3xl:col-span-6">
                    <span className="text-ink-3">メモ (予定表の予定にも書きます)</span>
                    <input className={input} value={t.note ?? ""} onChange={(e) => setTask(t.id, { note: e.target.value || undefined })} disabled={!canEdit} maxLength={200} aria-label="メモ" />
                  </label>
                  <div className="col-span-2 flex flex-wrap items-end gap-2 text-xs @3xl:col-span-3">
                    <label className="flex items-center gap-1">
                      <input type="checkbox" checked={Boolean(t.workOnClosed)} onChange={(e) => setTask(t.id, { workOnClosed: e.target.checked || undefined })} disabled={!canEdit} />
                      休業日も作業する
                    </label>
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                  {p && p.dates.length > 0 && (
                    <Badge tone="neutral">
                      {mdOf(p.start)}（{weekdayOf(p.start)}）{p.end !== p.start ? ` 〜 ${mdOf(p.end)}（${weekdayOf(p.end)}）` : ""} · {p.dates.length} 日
                    </Badge>
                  )}
                  {(t.itemIds ?? []).length > 0 && <span className="text-ink-3">見積の項目: {(t.itemIds ?? []).map((x) => itemName.get(x) ?? "").filter(Boolean).join("・")}</span>}
                  {canEdit && (
                    <span className="ml-auto flex gap-2">
                      <details className="relative">
                        <summary className="cursor-pointer text-accent">見積の項目を選ぶ</summary>
                        <div className="absolute right-0 z-10 mt-1 max-h-64 w-72 overflow-y-auto rounded-md border border-line bg-white p-2 shadow">
                          {view.items.map((it) => (
                            <label key={it.id} className="flex items-center gap-1 py-0.5">
                              <input type="checkbox" checked={(t.itemIds ?? []).includes(it.id)} onChange={(e) => setTask(t.id, { itemIds: e.target.checked ? [...(t.itemIds ?? []), it.id] : (t.itemIds ?? []).filter((x) => x !== it.id) })} />
                              <span className="truncate">{it.name}</span>
                            </label>
                          ))}
                          {!view.items.length && <span className="text-ink-3">見積の項目がありません</span>}
                        </div>
                      </details>
                      <button type="button" className="text-ink-2 hover:underline" onClick={() => moveTask(t.id, -1)} disabled={i === 0} aria-label="上へ">↑</button>
                      <button type="button" className="text-ink-2 hover:underline" onClick={() => moveTask(t.id, 1)} disabled={i === st.tasks.length - 1} aria-label="下へ">↓</button>
                      <button type="button" className="text-accent hover:underline" onClick={() => addTask(t.id)}>下に追加</button>
                      <button type="button" className="text-critical hover:underline" onClick={() => removeTask(t.id)}>削除</button>
                    </span>
                  )}
                </div>
              </div>
            );
          })}
          {!st.tasks.length && <p className="text-sm text-ink-3">工程がありません。「見積の項目から案を作り直す」か「工程を追加」を押してください。</p>}
        </div>
        {unused.length > 0 && (
          <p className="mt-2 text-xs text-ink-3" data-testid="koutei-unused">
            工程に入っていない見積の項目: {unused.map((u) => u.name).join("・")} (諸経費などは入れなくてかまいません)
          </p>
        )}
      </Card>

      <Card id="chart">
        <CardHeader title="工程表 (お客様の書式)" description="1 枚 18 日。灰色の日は休業日です。印刷・Excel は保存した内容で出します" />
        <KouteiChart pages={pages} meta={{ customer: view.customerName.split(/[\s　]+/)[0] ?? view.customerName, site: meta.site, orderNumber: view.confirmed?.orderNumber ?? view.orders[0]?.number, staff: meta.staffName, remarks: st.remarks, company }} />
      </Card>

      {canEdit && (
        <Card>
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${input} max-w-sm`} placeholder="保存のメモ (例: 土間の養生を 3 日に)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
            <button type="button" className={buttonClass("primary", "sm")} onClick={save} disabled={pending || !dirty} data-testid="koutei-save">
              {pending ? "処理中…" : dirty ? "保存する" : "保存済み"}
            </button>
            {dirty && <Note tone="warn">保存していない変更があります。</Note>}
          </div>
        </Card>
      )}

      {view.versions.length > 0 && (
        <Card id="koutei-versions">
          <CardHeader title="履歴 (版)" description="保存するたびに残ります。前の内容に戻せます" />
          <ul className="divide-y divide-line text-xs">
            {view.versions.map((v) => (
              <li key={v.index} className="flex flex-wrap items-center gap-2 py-1">
                <span className="text-ink-3">{v.at.slice(0, 16).replace("T", " ")}</span>
                <span>{v.note}</span>
                <span className="text-ink-3">{v.byName}</span>
                {canEdit && v.index > 0 && (
                  <button type="button" className="ml-auto text-accent hover:underline" onClick={() => restore(v.index, v.note)} disabled={pending}>
                    この内容に戻す
                  </button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
