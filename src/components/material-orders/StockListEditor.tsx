"use client";

import { useMemo, useState } from "react";
import { ClipboardPaste, Copy, Plus, Trash2 } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import type { MaterialOrderCategory } from "@/lib/db/types";
import { guessStockCategory, parseStockText, type StockItem } from "@/lib/material-orders/stock-list";

/**
 * 店舗の在庫品一覧の入力 (お客様のご回答 2026-12-08「■3 ⑤」: 品目が多くなるので、入力・追加・変更がしやすい様式)
 * - 表の行をその場で直す・足す・消す (品目名を入れると区分を推し量る。手で選んだ区分は変えない)
 * - Excel・スプレッドシートの列をそのまま貼り付けてまとめて足す (1 行 1 品目。2 列目が区分、3 列目がメモ)
 * - ほかの店舗の一覧から写す
 * 「保存する」まで変わらない
 */

let seq = 0;
const tmp = () => `n${Date.now().toString(36)}${(seq += 1)}`;

interface Row extends StockItem {
  catTouched?: boolean;
}

export function StockListEditor({
  action,
  storeId,
  storeName,
  items,
  saved,
  others,
  categories,
  canEdit,
  returnTo,
}: {
  action: (formData: FormData) => void | Promise<void>;
  storeId: string;
  storeName: string;
  items: StockItem[];
  saved: boolean;
  others: { id: string; name: string; items: StockItem[] }[];
  categories: [MaterialOrderCategory, string][];
  canEdit: boolean;
  returnTo: string;
}) {
  const [rows, setRows] = useState<Row[]>(items.map((x) => ({ ...x, catTouched: true })));
  const [paste, setPaste] = useState("");
  const [q, setQ] = useState("");
  const [copyFrom, setCopyFrom] = useState("");
  const [note, setNote] = useState("");
  const update = (id: string, patch: Partial<Row>) =>
    setRows((rs) =>
      rs.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, ...patch };
        if (patch.name !== undefined && !next.catTouched) next.category = guessStockCategory(patch.name);
        return next;
      }),
    );
  const addMany = (list: StockItem[]) => {
    const have = new Set(rows.map((r) => `${r.name.normalize("NFKC").replace(/\s+/g, "")}|${r.category ?? ""}`));
    const fresh = list.filter((x) => !have.has(`${x.name.normalize("NFKC").replace(/\s+/g, "")}|${x.category ?? ""}`));
    setRows((rs) => [...rs.filter((r) => r.name.trim()), ...fresh.map((x) => ({ ...x, id: tmp(), catTouched: true }))]);
    setNote(`${fresh.length} 品目を足しました${list.length > fresh.length ? ` (同じ品目 ${list.length - fresh.length} 件は足していません)` : ""}。「保存する」で登録します`);
  };
  const shown = useMemo(() => {
    const t = q.trim().normalize("NFKC");
    return t ? rows.filter((r) => `${r.name} ${r.note ?? ""}`.normalize("NFKC").includes(t)) : rows;
  }, [rows, q]);
  const json = JSON.stringify(rows.filter((r) => r.name.trim()).map(({ id, name, category, note: n, except }) => ({ id, name, category, note: n, except })));
  const isAll = storeId === "all";

  return (
    <form action={action} className="space-y-3">
      <NoEnterSubmit />
      <input type="hidden" name="storeId" value={storeId} />
      <input type="hidden" name="items" value={json} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {!saved && (
        <p className="rounded-lg bg-info-soft px-3 py-2 text-xs text-info-ink">
          {isAll
            ? "全店共通在庫の一覧はまだ保存していません。今は既定の一覧 (い草の畳表・化学表の銀白 100A・畳縁・障子紙・網戸の網) で判定しています。全店で在庫している材料に合わせて直して保存してください。"
            : `${storeName} の一覧はまだ保存していません。今は既定の一覧 (障子紙・網戸の網・引手。どの引手も在庫を使う) で判定しています。店舗の品揃えに合わせて直して保存してください。`}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="block min-w-[12rem] flex-1">
          <span className="text-[11px] text-ink-3">一覧から探す</span>
          <input className="field h-9 py-1 text-sm" value={q} onChange={(e) => setQ(e.target.value)} placeholder="例: 引手・のぞみ" />
        </label>
        <span className="text-xs text-ink-2">{rows.filter((r) => r.name.trim()).length} 品目</span>
      </div>
      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-subtle text-left text-[11px] text-ink-3">
            <tr>
              <th className="px-2 py-1.5">品目名 (品番・名前。言葉がすべて材料名・品番にあれば在庫品)</th>
              <th className="w-36 px-2 py-1.5">区分</th>
              <th className="w-48 px-2 py-1.5">除く言葉 (空白区切り。当たれば発注)</th>
              <th className="px-2 py-1.5">メモ</th>
              <th className="w-10 px-2 py-1.5" />
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className="border-t border-line" data-testid="stock-row">
                <td className="px-2 py-1">
                  <input className="field h-8 py-0.5 text-sm" value={r.name} onChange={(e) => update(r.id, { name: e.target.value })} disabled={!canEdit} maxLength={80} aria-label="品目名" />
                </td>
                <td className="px-2 py-1">
                  <select className="field h-8 py-0.5 text-sm" value={r.category ?? ""} onChange={(e) => update(r.id, { category: (e.target.value || undefined) as MaterialOrderCategory | undefined, catTouched: true })} disabled={!canEdit} aria-label="区分">
                    <option value="">(どの区分でも)</option>
                    {categories.map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="px-2 py-1">
                  <input className="field h-8 py-0.5 text-sm" value={r.except ?? ""} onChange={(e) => update(r.id, { except: e.target.value })} disabled={!canEdit} maxLength={200} placeholder="例: 紋縁 純金縁" aria-label="除く言葉" />
                </td>
                <td className="px-2 py-1">
                  <input className="field h-8 py-0.5 text-sm" value={r.note ?? ""} onChange={(e) => update(r.id, { note: e.target.value })} disabled={!canEdit} maxLength={120} aria-label="メモ" />
                </td>
                <td className="px-2 py-1 text-right">
                  {canEdit && (
                    <button type="button" className="text-critical hover:text-critical-ink" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))} aria-label={`${r.name || "この行"} を消す`}>
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!shown.length && (
              <tr>
                <td colSpan={5} className="px-2 py-3 text-center text-xs text-ink-3">
                  {rows.length ? "探した言葉の品目はありません" : "品目がありません (在庫品はなし = すべて発注の対象)"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {canEdit && (
        <>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass("secondary", "sm")} onClick={() => setRows((rs) => [...rs, { id: tmp(), name: "" }])} data-testid="stock-add">
              <Plus className="h-3.5 w-3.5" aria-hidden /> 行を足す
            </button>
          </div>
          <details className="rounded-xl border border-line px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium text-accent">まとめて貼り付ける (Excel・スプレッドシートの列のコピーも)</summary>
            <p className="mt-1 text-[11px] text-ink-3">1 行に 1 品目。2 列目に区分 (襖・障子・網戸・引手・カーテン・クロス・畳・その他)、3 列目にメモを入れられます (区分が空なら品目名から推し量ります)。「除く: 紋縁 純金縁」と書いた欄は除く言葉にします。同じ品目は 1 つにします。</p>
            <textarea className="field mt-1 min-h-[120px] text-sm" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"引手 S-186\t引手\n引手 丸型 ブロンズ\nのぞみ177\t襖\n障子紙 雲竜"} data-testid="stock-paste" />
            <button type="button" className={buttonClass("secondary", "sm", "mt-1")} disabled={!paste.trim()} onClick={() => { addMany(parseStockText(paste, tmp)); setPaste(""); }} data-testid="stock-paste-add">
              <ClipboardPaste className="h-3.5 w-3.5" aria-hidden /> 貼り付けた品目を足す
            </button>
          </details>
          {others.length > 0 && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="block">
                <span className="text-[11px] text-ink-3">ほかの店舗の一覧から写す</span>
                <select className="field h-9 py-1 text-sm" value={copyFrom} onChange={(e) => setCopyFrom(e.target.value)}>
                  <option value="">店舗を選ぶ</option>
                  {others.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.items.length} 品目)
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className={buttonClass("secondary", "sm")} disabled={!copyFrom} onClick={() => addMany(others.find((o) => o.id === copyFrom)?.items ?? [])}>
                <Copy className="h-3.5 w-3.5" aria-hidden /> 足す
              </button>
            </div>
          )}
          {note && <p className="text-xs text-ink-2">{note}</p>}
          <div className="border-t border-line pt-3">
            <PendingButton type="submit" className={buttonClass("primary", "md")} data-testid="stock-save">
              {isAll ? "全店共通在庫の一覧を保存する" : `${storeName} の在庫品一覧を保存する`}
            </PendingButton>
          </div>
        </>
      )}
    </form>
  );
}
