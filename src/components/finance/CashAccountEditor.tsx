"use client";

import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, FileUp, Plus, Trash2 } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { saveCashAccounts } from "@/lib/actions/cashbook";
import { ACCOUNT_NAME_MAX, type CashAccountDef, type CashDirection } from "@/lib/cash-accounts";
import { mergeImported, type ImportRead } from "@/lib/cash-accounts-import";
import { toast } from "@/components/ui/toast";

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
  const fileRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [imported, setImported] = useState<string[]>([]);

  /** これまでの現金出納帳 (.xlsx・.csv。複数可) の科目・摘要を読み取って、編集の欄に足す (保存はまだ) */
  const importFiles = async (files: FileList | File[]) => {
    const list = [...files].filter((f) => f.size > 0);
    if (!list.length) return;
    setReading(true);
    try {
      const body = new FormData();
      for (const f of list) body.append("files", f);
      const res = await fetch("/api/cashbook/accounts-import", { method: "POST", body });
      const data = (await res.json().catch(() => ({}))) as Partial<ImportRead> & { error?: string };
      if (!res.ok || !data.pairs) {
        toast.error(data.error ?? "ファイルを読み取れませんでした。");
        return;
      }
      const m = mergeImported(lists, data.pairs);
      const descs = m.addedDescriptions.reduce((a, x) => a + x.count, 0);
      if (!m.addedAccounts.length && !descs) {
        toast.info("このファイルの科目・摘要は、すべて登録済みです。");
        return;
      }
      setLists(m.lists);
      setDirty(true);
      const label = (d: CashDirection) => (d === "in" ? "入金" : "出金");
      const names = list.map((f) => f.name).join("・");
      setImported([
        `「${names}」から読み取りました (${(data.sheets ?? []).length} シート)。内容を確かめて、下の「保存する」を押すと登録されます。`,
        ...(m.addedAccounts.length ? [`足した科目: ${m.addedAccounts.map((a) => `${a.name} (${label(a.direction)})`).join("、")}`] : []),
        ...(descs ? [`摘要を足した科目: ${m.addedDescriptions.map((a) => `${a.name} +${a.count}`).join("、")}`] : []),
        ...(m.guessed.length ? [`入金・出金が分からず出金の科目にしたもの: ${m.guessed.join("、")} (入金の科目なら、削除して入金の科目に追加してください)`] : []),
      ]);
      toast.success(`科目 ${m.addedAccounts.length} 件・摘要 ${descs} 件を欄に足しました。確かめて保存してください。`);
    } catch {
      toast.error("ファイルを読み取れませんでした。通信の状態を確かめて、もう一度お試しください。");
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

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
          <div className="rounded-xl border border-dashed border-line p-3">
            <p className="label">これまでの現金出納帳から引き継ぐ</p>
            <p className="mt-0.5 text-xs text-ink-3">
              これまで使っていた現金出納帳 (Excel の .xlsx・CSV。Google スプレッドシートのタブ別 CSV も可) を選ぶと、「科目」と「摘要」の列を読み取り、まだ登録のない科目・摘要を欄に足します。金額・日付・金種表は取り込みません。店舗ごとの出納帳と「勘定科目・摘要マスター」をまとめて選べます。
            </p>
            <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.csv,.txt" multiple className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => e.target.files?.length && importFiles(e.target.files)} />
            <button type="button" disabled={reading} onClick={() => fileRef.current?.click()} className={`${buttonClass("secondary", "sm")} mt-2`}>
              <FileUp className="h-4 w-4" aria-hidden />
              {reading ? "読み取っています…" : "出納帳のファイルを選ぶ"}
            </button>
            {imported.length > 0 && (
              <ul className="mt-2 space-y-0.5 rounded-lg bg-subtle p-2 text-xs text-ink-2" role="status">
                {imported.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
          </div>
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
