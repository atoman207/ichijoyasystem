"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { saveCashAccounts } from "@/lib/actions/cashbook";
import { ACCOUNT_NAME_MAX, type CashAccountDef, type CashDirection } from "@/lib/cash-accounts";

type Lists = Record<CashDirection, CashAccountDef[]>;

const LABEL: Record<CashDirection, string> = { out: "出金の科目", in: "入金の科目" };

/**
 * 現金出納帳の勘定科目・摘要のマスターの編集 (お客様のご要望 2026-12-01「■2」)。
 * 科目の追加・名前の変更・削除 (追加した科目)・記帳で選べるようにするか・並び、科目ごとの摘要の候補 (1 行に 1 つ)。
 * 保存はまとめて 1 回 (actions/cashbook.ts の saveCashAccounts)。canEdit でなければ見るだけ
 */
export function CashAccountEditor({ initial, usage, canEdit, returnTo }: { initial: Lists; usage: Record<string, number>; canEdit: boolean; returnTo: string }) {
  const [lists, setLists] = useState<Lists>(initial);
  const [tab, setTab] = useState<CashDirection>("out");
  const [newName, setNewName] = useState("");
  const [dirty, setDirty] = useState(false);
  const list = lists[tab];

  const update = (fn: (rows: CashAccountDef[]) => CashAccountDef[]) => {
    setLists((prev) => ({ ...prev, [tab]: fn(prev[tab]) }));
    setDirty(true);
  };
  const patch = (i: number, p: Partial<CashAccountDef>) => update((rows) => rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const move = (i: number, by: number) =>
    update((rows) => {
      const j = i + by;
      if (j < 0 || j >= rows.length) return rows;
      const next = [...rows];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  const remove = (i: number) => {
    const r = list[i];
    const n = usage[`${tab}:${r.name}`] ?? 0;
    if (!window.confirm(`科目「${r.name}」を削除しますか？${n ? `\n記帳済みの ${n} 件の行は「${r.name}」のまま残ります。` : ""}`)) return;
    update((rows) => rows.filter((_, j) => j !== i));
  };
  const add = () => {
    const name = newName.replace(/[\s　]+/g, " ").trim().slice(0, ACCOUNT_NAME_MAX);
    if (!name) return;
    if (list.some((r) => r.name === name)) {
      window.alert(`「${name}」はすでにあります。`);
      return;
    }
    update((rows) => [...rows, { id: `new_${Date.now().toString(36)}`, name, descriptions: [] }]);
    setNewName("");
  };

  return (
    <form action={saveCashAccounts} className="space-y-4">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={returnTo} />
      <input type="hidden" name="master" value={JSON.stringify({ in: lists.in, out: lists.out })} />
      <div className="flex flex-wrap gap-2" role="tablist">
        {(["out", "in"] as const).map((d) => (
          <button key={d} type="button" role="tab" aria-selected={tab === d} onClick={() => setTab(d)} className={buttonClass(tab === d ? "primary" : "secondary", "sm")}>
            {LABEL[d]} ({lists[d].filter((r) => !r.hidden).length})
          </button>
        ))}
      </div>

      <ul className="space-y-2">
        {list.map((r, i) => {
          const n = usage[`${tab}:${r.name}`] ?? 0;
          return (
            <li key={r.id} className={`rounded-xl border p-3 ${r.hidden ? "border-dashed border-line bg-subtle" : "border-line bg-panel"}`}>
              <div className="flex flex-wrap items-center gap-2">
                {canEdit && !r.builtin ? (
                  <input value={r.name} onChange={(e) => patch(i, { name: e.target.value.slice(0, ACCOUNT_NAME_MAX) })} aria-label="勘定科目の名前" className="field h-9 w-auto min-w-[12rem] flex-1 font-semibold" />
                ) : (
                  <span className="min-w-[12rem] flex-1 font-semibold text-ink">
                    {r.name}
                    {r.builtin && <span className="ml-2 rounded bg-subtle px-1.5 py-0.5 text-[10px] font-normal text-ink-3">既定の科目 (名前は変えられません)</span>}
                  </span>
                )}
                {n > 0 && <span className="text-[11px] text-ink-3">記帳 {n} 件</span>}
                {canEdit && (
                  <>
                    <label className="flex items-center gap-1 text-xs text-ink-2">
                      <input type="checkbox" checked={!r.hidden} onChange={(e) => patch(i, { hidden: !e.target.checked })} />
                      記帳で選べる
                    </label>
                    <button type="button" onClick={() => move(i, -1)} disabled={i === 0} aria-label="上へ" className="rounded border border-line p-1 text-ink-2 disabled:opacity-30">
                      <ArrowUp className="h-4 w-4" />
                    </button>
                    <button type="button" onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="下へ" className="rounded border border-line p-1 text-ink-2 disabled:opacity-30">
                      <ArrowDown className="h-4 w-4" />
                    </button>
                    {!r.builtin && (
                      <button type="button" onClick={() => remove(i)} aria-label={`${r.name} を削除`} className="rounded border border-line p-1 text-critical">
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </>
                )}
              </div>
              {canEdit ? (
                <label className="mt-2 block">
                  <span className="text-[11px] text-ink-3">摘要の候補 (1 行に 1 つ。上から順に候補に出ます)</span>
                  <textarea
                    value={r.descriptions.join("\n")}
                    onChange={(e) => patch(i, { descriptions: e.target.value.split("\n") })}
                    rows={Math.min(8, Math.max(2, r.descriptions.length + 1))}
                    placeholder="例: ガソリン代"
                    className="field mt-0.5 text-sm"
                  />
                </label>
              ) : r.descriptions.length ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {r.descriptions.map((d) => (
                    <span key={d} className="rounded-full border border-line px-2.5 py-0.5 text-xs text-ink-2">
                      {d}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="mt-1 text-xs text-ink-3">摘要の候補はまだありません</p>
              )}
            </li>
          );
        })}
      </ul>

      {canEdit && (
        <>
          <div className="flex flex-wrap items-end gap-2 rounded-xl border border-dashed border-line p-3">
            <label className="block min-w-[14rem] flex-1">
              <span className="label">{LABEL[tab]}を追加</span>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    add();
                  }
                }}
                maxLength={ACCOUNT_NAME_MAX}
                placeholder={tab === "out" ? "例: 研修費" : "例: 前受金 (商品券の販売)"}
                className="field"
              />
            </label>
            <button type="button" onClick={add} className={buttonClass("secondary", "sm")}>
              <Plus className="h-4 w-4" aria-hidden />
              追加
            </button>
          </div>
          <div className="sticky bottom-2 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-panel/95 p-3 shadow-card">
            <PendingButton type="submit" className={buttonClass("primary", "md")}>
              保存する
            </PendingButton>
            <span className="text-xs text-ink-3">{dirty ? "保存していない変更があります。" : "入金・出金の両方の科目をまとめて保存します。"}</span>
          </div>
        </>
      )}
    </form>
  );
}
