"use client";

import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 整理整頓チェックシートの項目の編集 (お客様のご要望 2026-12-17「■1」: 店舗ごとに項目の追加・削除・内容の変更・表示順の入れ替え、
 * 合志店のように区画ごとの週の当番・その人の持ち物の行・人員の変更は担当の社員を差し替えるだけ)。
 * 保存は Server Action に JSON (sheet) で送る
 */

type Row = { id: string; area: string; group: string; label: string; assigneeKey: string };
type Assignee = { key: string; label: string; userId: string };

let seq = 0;
const nid = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

export function TidySheetEditor({
  action,
  storeId,
  items,
  assignees,
  areas,
  rotationFrom,
  staff,
}: {
  action: (fd: FormData) => void | Promise<void>;
  storeId: string;
  items: { label: string; group?: string; area?: string; assigneeKey?: string }[];
  assignees: { key: string; label: string; userId?: string }[];
  areas?: { name: string; rotation: string[] }[];
  rotationFrom?: string;
  staff: { id: string; name: string }[];
}) {
  const [rows, setRows] = useState<Row[]>(() => items.map((i) => ({ id: nid("r"), area: i.area ?? "", group: i.group ?? "", label: i.label, assigneeKey: i.assigneeKey ?? "" })));
  const [people, setPeople] = useState<Assignee[]>(() => assignees.map((a) => ({ key: a.key, label: a.label, userId: a.userId ?? "" })));
  const [rotations, setRotations] = useState<Record<string, string[]>>(() => Object.fromEntries((areas ?? []).map((a) => [a.name, a.rotation])));
  const [from, setFrom] = useState(rotationFrom ?? "");
  const groups = useMemo(() => [...new Set(rows.map((r) => r.group.trim()).filter(Boolean))], [rows]);
  const areaNames = useMemo(() => [...new Set(rows.map((r) => r.area.trim()).filter(Boolean))], [rows]);
  const filled = rows.filter((r) => r.label.trim());
  const live = (k: string) => people.some((p) => p.key === k);
  const payload = JSON.stringify({
    items: filled.map((r) => ({ label: r.label.trim(), ...(r.group.trim() ? { group: r.group.trim() } : {}), ...(r.area.trim() ? { area: r.area.trim() } : {}), ...(r.assigneeKey && live(r.assigneeKey) ? { assigneeKey: r.assigneeKey } : {}) })),
    assignees: people.filter((p) => p.label.trim() || p.userId).map((p) => ({ key: p.key, label: p.label.trim() || staff.find((s) => s.id === p.userId)?.name || "担当", ...(p.userId ? { userId: p.userId } : {}) })),
    areas: areaNames.map((name) => ({ name, rotation: (rotations[name] ?? []).filter(live) })).filter((a) => a.rotation.length),
    ...(from ? { rotationFrom: from } : {}),
  });

  const update = (id: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const move = (i: number, d: -1 | 1) =>
    setRows((rs) => {
      const j = i + d;
      if (j < 0 || j >= rs.length) return rs;
      const next = [...rs];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  const insertAfter = (i: number) =>
    setRows((rs) => {
      const base = rs[i];
      const next = [...rs];
      next.splice(i + 1, 0, { id: nid("r"), area: base?.area ?? "", group: base?.group ?? "", label: "", assigneeKey: "" });
      return next;
    });
  const remove = (id: string) => setRows((rs) => rs.filter((r) => r.id !== id));
  const removePerson = (key: string) => {
    setPeople((ps) => ps.filter((p) => p.key !== key));
    setRows((rs) => rs.map((r) => (r.assigneeKey === key ? { ...r, assigneeKey: "" } : r)));
    setRotations((rt) => Object.fromEntries(Object.entries(rt).map(([k, v]) => [k, v.filter((x) => x !== key)])));
  };
  const personName = (p: Assignee) => (p.userId ? staff.find((s) => s.id === p.userId)?.name : undefined) || p.label || "担当";
  const setRot = (area: string, f: (r: string[]) => string[]) => setRotations((rt) => ({ ...rt, [area]: f(rt[area] ?? []) }));

  return (
    <form action={action} className="space-y-4" data-testid="tidy-sheet-editor">
      <NoEnterSubmit />
      <input type="hidden" name="storeId" value={storeId} />
      <input type="hidden" name="sheet" value={payload} />

      <div>
        <div className="label mb-1">担当者 (分担するときだけ)</div>
        <p className="mb-2 text-xs text-ink-3">合志店のように何名かで分担するときに作ります。区画ごとの週の当番と、その人の持ち物の行 (包丁・軽トラ など) に使います。人員が変わったら、ここで社員を選び直すだけで当番の順番・項目はそのままです。</p>
        <div className="space-y-2">
          {people.map((p, i) => (
            <div key={p.key} className="flex flex-wrap items-center gap-2" data-testid="tidy-sheet-person">
              <span className="w-6 text-right text-xs text-ink-3">{i + 1}</span>
              <Input value={p.label} onChange={(e) => setPeople((ps) => ps.map((x) => (x.key === p.key ? { ...x, label: e.target.value } : x)))} placeholder="呼び名 (例: 担当A)" className="w-40" aria-label="担当の呼び名" />
              <Select value={p.userId} onChange={(e) => setPeople((ps) => ps.map((x) => (x.key === p.key ? { ...x, userId: e.target.value } : x)))} className="w-44" aria-label="担当の社員">
                <option value="">(社員を選ばない)</option>
                {staff.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </Select>
              <button type="button" onClick={() => removePerson(p.key)} className="rounded p-1 text-critical hover:bg-critical/10" aria-label="この担当者を外す" title="この担当者を外す">
                <Trash2 className="h-4 w-4" aria-hidden />
              </button>
            </div>
          ))}
          <Button type="button" size="sm" variant="secondary" onClick={() => setPeople((ps) => [...ps, { key: nid("a"), label: `担当${String.fromCharCode(65 + ps.length)}`, userId: "" }])} disabled={people.length >= 12}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> 担当者を追加
          </Button>
        </div>
      </div>

      {areaNames.length > 0 && people.length > 0 && (
        <div data-testid="tidy-sheet-rotation">
          <div className="label mb-1">区画ごとの週の当番</div>
          <p className="mb-2 text-xs text-ink-3">週 (月曜はじまり) ごとに、並べた順に当番が回ります。月をまたいでも順番は続きます。</p>
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-ink-2">
            <span>1 人目の当番の週</span>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 w-40 py-0.5" aria-label="1 人目の当番の週" />
          </div>
          <div className="space-y-2">
            {areaNames.map((area) => {
              const rot = (rotations[area] ?? []).filter(live);
              return (
                <div key={area} className="flex flex-wrap items-center gap-1.5 text-sm">
                  <span className="w-40 truncate font-medium text-ink">{area}</span>
                  {rot.map((k, i) => (
                    <span key={`${k}${i}`} className="inline-flex items-center gap-0.5 rounded-full bg-subtle px-2 py-0.5 text-xs">
                      {i + 1}. {personName(people.find((p) => p.key === k)!)}
                      <button type="button" onClick={() => setRot(area, (r) => r.filter((_, j) => j !== i))} className="rounded text-ink-3 hover:text-critical" aria-label="当番から外す">
                        <X className="h-3 w-3" aria-hidden />
                      </button>
                    </span>
                  ))}
                  <Select value="" onChange={(e) => e.target.value && setRot(area, (r) => [...r.filter(live), e.target.value])} className="h-8 w-36 py-0.5 text-xs" aria-label={`${area}の当番を追加`}>
                    <option value="">＋ 当番を追加</option>
                    {people.map((p) => (
                      <option key={p.key} value={p.key}>{personName(p)}</option>
                    ))}
                  </Select>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div>
        <div className="label mb-1">チェック項目 ({filled.length})</div>
        <p className="mb-2 text-xs text-ink-3">上から順に印刷されます。「区画」が同じ項目は 1 枚にまとまり (区画を分けると 1 枚ずつ)、「まとまり」(定位置確認・包丁 など) が同じ項目は見出しの下に並びます。「担当」はその人の持ち物の行 (包丁・軽トラ など) に選びます。</p>
        <datalist id="tidy-sheet-groups">
          {groups.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
        <datalist id="tidy-sheet-areas">
          {areaNames.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
        <div className="space-y-1.5">
          {rows.map((r, i) => (
            <div key={r.id} className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-1.5 @4xl:grid-cols-[1.5rem_8rem_8rem_minmax(0,1fr)_8rem_auto]" data-testid="tidy-sheet-row">
              <span className="text-right text-xs text-ink-3">{i + 1}</span>
              <Input value={r.area} onChange={(e) => update(r.id, { area: e.target.value })} list="tidy-sheet-areas" placeholder="区画" className="hidden @4xl:block" aria-label="区画" />
              <Input value={r.group} onChange={(e) => update(r.id, { group: e.target.value })} list="tidy-sheet-groups" placeholder="まとまり" className="hidden @4xl:block" aria-label="まとまり" />
              <Input value={r.label} onChange={(e) => update(r.id, { label: e.target.value })} placeholder="項目 (例: デスク)" aria-label="チェック項目" />
              <Select value={r.assigneeKey} onChange={(e) => update(r.id, { assigneeKey: e.target.value })} className="hidden @4xl:block" aria-label="担当">
                <option value="">共通</option>
                {people.map((p) => (
                  <option key={p.key} value={p.key}>{personName(p)}</option>
                ))}
              </Select>
              <div className="flex items-center gap-0.5">
                <button type="button" onClick={() => move(i, -1)} disabled={i === 0} className="rounded p-1 text-ink-2 hover:bg-subtle disabled:opacity-30" aria-label="上へ" title="上へ">
                  <ArrowUp className="h-4 w-4" aria-hidden />
                </button>
                <button type="button" onClick={() => move(i, 1)} disabled={i === rows.length - 1} className="rounded p-1 text-ink-2 hover:bg-subtle disabled:opacity-30" aria-label="下へ" title="下へ">
                  <ArrowDown className="h-4 w-4" aria-hidden />
                </button>
                <button type="button" onClick={() => insertAfter(i)} className="rounded p-1 text-ink-2 hover:bg-subtle" aria-label="下に項目を追加" title="下に項目を追加">
                  <Plus className="h-4 w-4" aria-hidden />
                </button>
                <button type="button" onClick={() => remove(r.id)} className="rounded p-1 text-critical hover:bg-critical/10" aria-label="この項目を削除" title="この項目を削除">
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
              </div>
              {/* 狭い画面: 区画・まとまり・担当は 2 行目 */}
              <div className="col-span-2 col-start-2 grid grid-cols-1 gap-1.5 @xl:grid-cols-3 @4xl:hidden">
                <Input value={r.area} onChange={(e) => update(r.id, { area: e.target.value })} list="tidy-sheet-areas" placeholder="区画" aria-label="区画" />
                <Input value={r.group} onChange={(e) => update(r.id, { group: e.target.value })} list="tidy-sheet-groups" placeholder="まとまり" aria-label="まとまり" />
                <Select value={r.assigneeKey} onChange={(e) => update(r.id, { assigneeKey: e.target.value })} aria-label="担当">
                  <option value="">共通</option>
                  {people.map((p) => (
                    <option key={p.key} value={p.key}>{personName(p)}</option>
                  ))}
                </Select>
              </div>
            </div>
          ))}
        </div>
        <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={() => insertAfter(rows.length - 1)} disabled={rows.length >= 200}>
          <Plus className="h-3.5 w-3.5" aria-hidden /> 項目を追加
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={!filled.length}>保存する</Button>
        <span className="text-xs text-ink-3">保存した内容は、翌月以降の印刷にもそのまま使います。</span>
      </div>
    </form>
  );
}
