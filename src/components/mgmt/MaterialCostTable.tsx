"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Pencil, RotateCcw, Trash2 } from "lucide-react";
import { Badge, Button, Input, Select, Table, Td, Th, Tr } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { deleteMaterialAction, restoreMaterialAction, updateMaterialPrices } from "@/lib/actions/material-costs";

/**
 * 管理会計 → マスタ の「材料・単価一覧」(お客様のご要望 2026-12-06「■原価単価の変更・設定方法」「■原価の削除・復元」)
 * - 「編集」= 画面を移らずに、その場で単価を変えて保存 (適用開始日つき。前の単価は履歴に残る)
 * - 「まとめて編集」= 一覧の単価をまとめて直し、変えた行だけを 1 回で保存 (適用開始日は共通)
 * - 原価未設定 (単価がない) の材料は一覧の上に出し、そのまま金額を入れて保存できる
 * - 「削除」=「本当に削除しますか？」→ 原価表から外す (これまでの売上の原価・集計は変わらない)。「削除した材料」から元に戻せる
 * - 「詳細」= 単価の履歴・材料の情報の画面 (今までの「単価・編集」)
 */

export interface MaterialCostRow {
  id: string;
  code: string;
  supplierCode?: string;
  name: string;
  kind: string;
  kindLabel: string;
  category?: string;
  spec: string;
  active: boolean;
  unitCost?: number;
  costKind?: "provisional" | "standard";
  validFrom?: string;
  /** 今日より後に始まる単価 (予約) */
  upcoming?: { unitCost: number; validFrom: string };
  detailHref: string;
}

export interface DeletedMaterialRow {
  id: string;
  name: string;
  kindLabel: string;
  deletedAt: string;
  deletedBy: string;
}

const fmtYen = (n: number) => `${n.toLocaleString("ja-JP", { maximumFractionDigits: 4 })} 円`;

export function MaterialCostTable({ rows, deleted, today, canEdit }: { rows: MaterialCostRow[]; deleted: DeletedMaterialRow[]; today: string; canEdit: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [bulk, setBulk] = useState(false);
  const [editing, setEditing] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [validFrom, setValidFrom] = useState(today);
  const [note, setNote] = useState("");
  const [values, setValues] = useState<Record<string, { unitCost: string; kind: "provisional" | "standard" }>>({});
  const unpriced = useMemo(() => rows.filter((r) => r.unitCost === undefined && r.active), [rows]);
  const ordered = useMemo(() => [...unpriced, ...rows.filter((r) => !(r.unitCost === undefined && r.active))], [rows, unpriced]);

  const valueOf = (r: MaterialCostRow) => values[r.id] ?? { unitCost: r.unitCost !== undefined ? String(r.unitCost) : "", kind: r.costKind ?? (r.kind === "omote" ? "provisional" : "standard") };
  const setValue = (r: MaterialCostRow, patch: Partial<{ unitCost: string; kind: "provisional" | "standard" }>) => setValues((v) => ({ ...v, [r.id]: { ...valueOf(r), ...patch } }));
  const isEditing = (r: MaterialCostRow) => canEdit && (bulk || editing.has(r.id) || (r.unitCost === undefined && r.active));
  const changed = (r: MaterialCostRow) => {
    const v = values[r.id];
    if (!v || !v.unitCost.trim()) return false;
    return Number(v.unitCost.replace(/[,\s円¥]/g, "")) !== r.unitCost || v.kind !== (r.costKind ?? v.kind);
  };

  const save = (targets: MaterialCostRow[]) => {
    const list = targets.filter(changed).map((r) => ({ materialId: r.id, unitCost: valueOf(r).unitCost, kind: valueOf(r).kind }));
    if (!list.length) {
      toast.info("単価を変えた材料がありません。");
      return;
    }
    start(async () => {
      const res = await updateMaterialPrices({ rows: list, validFrom, note });
      if (!res.ok) {
        toast.error(res.error ?? "保存できませんでした。");
        return;
      }
      toast.success(res.message ?? "保存しました。");
      setValues((v) => {
        const next = { ...v };
        for (const r of list) delete next[r.materialId];
        return next;
      });
      setEditing((s) => {
        const next = new Set(s);
        for (const r of list) next.delete(r.materialId);
        return next;
      });
      router.refresh();
    });
  };

  const remove = (r: MaterialCostRow) =>
    start(async () => {
      const res = await deleteMaterialAction(r.id);
      setConfirmDelete(null);
      if (!res.ok) toast.error(res.error ?? "削除できませんでした。");
      else {
        toast.success(res.message ?? "削除しました。");
        router.refresh();
      }
    });

  const restore = (id: string) =>
    start(async () => {
      const res = await restoreMaterialAction(id);
      if (!res.ok) toast.error(res.error ?? "元に戻せませんでした。");
      else {
        toast.success(res.message ?? "元に戻しました。");
        router.refresh();
      }
    });

  const changedCount = ordered.filter(changed).length;

  return (
    <div data-testid="material-cost-table">
      {canEdit && (
        <div className="mb-3 flex flex-wrap items-end gap-2 rounded-xl border border-line bg-subtle/60 p-2">
          <label className="text-xs text-ink-2">
            適用開始日 (保存する単価の共通の日付)
            <Input type="date" value={validFrom} onChange={(e) => setValidFrom(e.target.value)} className="mt-0.5 w-40" data-testid="mc-valid-from" />
          </label>
          <label className="min-w-0 flex-1 basis-48 text-xs text-ink-2">
            メモ (任意)
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={100} placeholder="例: 2026-12 仕入値上げ" className="mt-0.5" />
          </label>
          <Button type="button" size="sm" variant={bulk ? "primary" : "secondary"} onClick={() => setBulk((b) => !b)} data-testid="mc-bulk">
            {bulk ? "まとめて編集をやめる" : "まとめて編集"}
          </Button>
          {(bulk || changedCount > 0) && (
            <Button type="button" size="sm" disabled={pending || !changedCount} onClick={() => save(ordered)} data-testid="mc-save-all">
              変更した {changedCount} 件を保存
            </Button>
          )}
          <p className="w-full text-[11px] text-ink-3">単価は適用開始日からの新しい単価として保存します。前の単価は履歴に残り、それより前の売上日の原価は変わりません (月次確定した月は変えられません)。</p>
        </div>
      )}
      {unpriced.length > 0 && (
        <p className="mb-2 rounded-lg bg-critical-soft/60 px-2 py-1 text-xs text-critical" data-testid="mc-unpriced">
          原価未設定の材料が {unpriced.length} 件あります (一覧の上)。金額を入れて「保存」を押すと、原価の自動計算に使います。
        </p>
      )}
      <Table minWidth="min-w-[900px]">
        <thead>
          <tr>
            <Th>コード</Th>
            <Th>名前</Th>
            <Th>種類</Th>
            <Th>品目</Th>
            <Th>仕様</Th>
            <Th align="right">今日の単価</Th>
            <Th />
          </tr>
        </thead>
        <tbody>
          {ordered.map((r) => {
            const ed = isEditing(r);
            const v = valueOf(r);
            const isUnpriced = r.unitCost === undefined && r.active;
            return (
              <tr key={r.id} className={`transition-colors hover:bg-accent-soft/40${isUnpriced ? " bg-critical-soft/30" : ""}`} data-testid={`mc-row-${r.id}`}>
                <Td className="text-xs">
                  {r.code}
                  {r.supplierCode && <div className="text-ink-2">品番 {r.supplierCode}</div>}
                </Td>
                <Td>
                  {r.name}
                  {!r.active && <span className="text-xs text-ink-2"> (使わない)</span>}
                  {isUnpriced && (
                    <span className="ml-1">
                      <Badge tone="critical">原価未設定</Badge>
                    </span>
                  )}
                </Td>
                <Td>{r.kindLabel}</Td>
                <Td>{r.category}</Td>
                <Td className="text-xs">{r.spec}</Td>
                <Td align="right">
                  {ed ? (
                    <div className="flex items-center justify-end gap-1">
                      <Input
                        inputMode="decimal"
                        value={v.unitCost}
                        onChange={(e) => setValue(r, { unitCost: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            if (!bulk) save([r]);
                          }
                        }}
                        className="w-28 text-right"
                        placeholder="円 (税抜)"
                        aria-label={`${r.name} の単価`}
                        data-testid={`mc-cost-${r.id}`}
                      />
                      <Select value={v.kind} onChange={(e) => setValue(r, { kind: e.target.value as "provisional" | "standard" })} className="w-24" aria-label="単価の種類">
                        <option value="standard">原価単価</option>
                        <option value="provisional">仮原価</option>
                      </Select>
                    </div>
                  ) : r.unitCost !== undefined ? (
                    <span className="tnum">
                      {fmtYen(r.unitCost)}
                      {r.costKind === "provisional" ? " (仮)" : ""}
                      {r.validFrom && <span className="block text-[10px] text-ink-3">{r.validFrom} から</span>}
                    </span>
                  ) : (
                    <span className="text-critical">未登録</span>
                  )}
                  {r.upcoming && <span className="block text-[10px] text-accent">{r.upcoming.validFrom} から {fmtYen(r.upcoming.unitCost)}</span>}
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    {canEdit && ed && !bulk && (
                      <>
                        <Button type="button" size="sm" disabled={pending || !changed(r)} onClick={() => save([r])} data-testid={`mc-save-${r.id}`}>
                          保存
                        </Button>
                        {!isUnpriced && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setEditing((s) => {
                                const n = new Set(s);
                                n.delete(r.id);
                                return n;
                              });
                              setValues((x) => {
                                const n = { ...x };
                                delete n[r.id];
                                return n;
                              });
                            }}
                          >
                            やめる
                          </Button>
                        )}
                      </>
                    )}
                    {canEdit && !ed && (
                      <Button type="button" size="sm" variant="secondary" onClick={() => setEditing((s) => new Set(s).add(r.id))} data-testid={`mc-edit-${r.id}`}>
                        <Pencil />
                        編集
                      </Button>
                    )}
                    <a className="text-xs text-accent hover:underline" href={r.detailHref}>
                      詳細
                    </a>
                    {canEdit &&
                      (confirmDelete === r.id ? (
                        <span className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-critical/40 bg-critical-soft/40 px-1.5 py-1 text-xs" data-testid={`mc-confirm-${r.id}`}>
                          <span className="text-critical">本当に削除しますか？</span>
                          <Button type="button" size="sm" variant="danger" disabled={pending} onClick={() => remove(r)} data-testid={`mc-delete-yes-${r.id}`}>
                            削除する
                          </Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>
                            やめる
                          </Button>
                        </span>
                      ) : (
                        <button type="button" className="inline-flex items-center gap-0.5 text-xs text-critical hover:underline" onClick={() => setConfirmDelete(r.id)} data-testid={`mc-delete-${r.id}`}>
                          <Trash2 className="size-3.5" />
                          削除
                        </button>
                      ))}
                  </div>
                </Td>
              </tr>
            );
          })}
          {!ordered.length && (
            <Tr>
              <Td colSpan={7} className="text-ink-2">
                該当する材料がありません。下の取込か「材料を追加」で登録してください。
              </Td>
            </Tr>
          )}
        </tbody>
      </Table>
      {deleted.length > 0 && (
        <details className="mt-3" data-testid="mc-deleted">
          <summary className="cursor-pointer text-sm font-medium text-ink-2">削除した材料 ({deleted.length} 件)</summary>
          <p className="mt-1 text-[11px] text-ink-3">削除した材料は、新しい案件の原価の計算・選択肢に使いません。削除した日までに売上確定した案件の原価・集計はそのままです。</p>
          <ul className="mt-2 space-y-1">
            {deleted.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 text-sm" data-testid={`mc-deleted-${d.id}`}>
                <span>{d.name}</span>
                <span className="text-xs text-ink-3">
                  {d.kindLabel} · {d.deletedAt} {d.deletedBy} が削除
                </span>
                {canEdit && (
                  <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={() => restore(d.id)} data-testid={`mc-restore-${d.id}`}>
                    <RotateCcw />
                    元に戻す
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
