"use client";

import { useEffect, useRef, useState } from "react";
import { Plus, Trash } from "lucide-react";
import type { CustomerContact } from "@/lib/db/types";

/**
 * 法人・施設の先方の担当者の入力 (顧客の登録・編集。お客様のご要望 2026-12-03: 1 社に複数の担当者)。
 * 氏名・部署役職・携帯電話番号・メールアドレス・メモ。種別が「法人・施設」のときだけ出す (種別を変えるとすぐに切り替わる)。
 * 送信は hidden の JSON (name="persons")。保存は src/lib/actions/customers.ts (parsePersons)
 */
interface Row {
  key: string;
  id?: string;
  name: string;
  kana: string;
  title: string;
  phone: string;
  email: string;
  note: string;
  inactive: boolean;
}

let seq = 0;
const nextKey = () => `p${Date.now().toString(36)}_${seq++}`;
const blank = (): Row => ({ key: nextKey(), name: "", kana: "", title: "", phone: "", email: "", note: "", inactive: false });

export function PersonsEditor({ initial = [], corporate = false }: { initial?: CustomerContact[]; corporate?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [show, setShow] = useState(corporate);
  const [rows, setRows] = useState<Row[]>(() => initial.map((c) => ({ key: nextKey(), id: c.id, name: c.name ?? "", kana: c.kana ?? "", title: c.title ?? "", phone: c.phone, email: c.email ?? "", note: c.note ?? "", inactive: Boolean(c.inactive) })));

  // 同じフォームの「種別」(select name=type) を見る
  useEffect(() => {
    const select = ref.current?.closest("form")?.querySelector<HTMLSelectElement>('select[name="type"]');
    if (!select) return;
    const read = () => setShow(select.value === "corporate");
    read();
    select.addEventListener("change", read);
    return () => select.removeEventListener("change", read);
  }, []);

  const update = (key: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const payload = JSON.stringify(rows.map((r) => ({ id: r.id, name: r.name, kana: r.kana, title: r.title, phone: r.phone, email: r.email, note: r.note, inactive: r.inactive })));
  const visible = show || rows.length > 0;

  return (
    <div ref={ref} data-testid="persons-editor">
      <input type="hidden" name="persons" value={payload} />
      {visible && (
        <div className="rounded-xl border border-line p-3">
          <div className="text-sm font-medium text-ink">先方の担当者 (法人・施設)</div>
          <p className="mt-0.5 text-xs text-ink-3">1 社に何人でも登録できます。案件 (問い合わせ・見積・受注) ごとに、この中から該当する担当者を選べます。</p>
          {rows.length > 0 && (
            <div className="mt-2 space-y-2">
              {rows.map((r, i) => (
                <div key={r.key} className={`grid grid-cols-2 gap-2 rounded-lg border border-line p-2 @xl:grid-cols-3 ${r.inactive ? "bg-subtle/70 opacity-80" : "bg-subtle/40"}`} role="group" aria-label={`担当者 ${i + 1}`}>
                  <input className="field h-9 text-sm" value={r.name} onChange={(e) => update(r.key, { name: e.target.value })} placeholder="氏名" aria-label="担当者の氏名" maxLength={60} />
                  <input className="field h-9 text-sm" value={r.kana} onChange={(e) => update(r.key, { kana: e.target.value })} placeholder="フリガナ (任意)" aria-label="担当者のフリガナ" maxLength={60} />
                  <input className="field h-9 text-sm" value={r.title} onChange={(e) => update(r.key, { title: e.target.value })} placeholder="部署・役職 (任意)" aria-label="担当者の部署・役職" maxLength={60} />
                  <input className="field h-9 text-sm tnum" type="tel" value={r.phone} onChange={(e) => update(r.key, { phone: e.target.value })} placeholder="携帯電話番号" aria-label="担当者の携帯電話番号" maxLength={40} />
                  <input className="field col-span-2 h-9 text-sm @xl:col-span-1" type="email" value={r.email} onChange={(e) => update(r.key, { email: e.target.value })} placeholder="メールアドレス" aria-label="担当者のメールアドレス" maxLength={120} />
                  <input className="field col-span-2 h-9 text-sm @xl:col-span-1" value={r.note} onChange={(e) => update(r.key, { note: e.target.value })} placeholder="メモ (任意)" aria-label="担当者のメモ" maxLength={120} />
                  <div className="col-span-2 flex items-center justify-between gap-2 @xl:col-span-3">
                    <label className="inline-flex items-center gap-1.5 text-xs text-ink-2">
                      <input type="checkbox" checked={r.inactive} onChange={(e) => update(r.key, { inactive: e.target.checked })} className="h-4 w-4" />
                      使わない (退職・異動など)
                    </label>
                    <button type="button" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-critical hover:bg-critical-soft hover:text-critical-ink" aria-label={`担当者 ${i + 1} を削除`}>
                      <Trash className="h-3.5 w-3.5" aria-hidden /> 削除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <button type="button" onClick={() => setRows((rs) => [...rs, blank()])} className="mt-2 inline-flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-2 hover:bg-subtle pointer-coarse:min-h-11" data-testid="person-add">
            <Plus className="h-3.5 w-3.5" aria-hidden /> 担当者を追加
          </button>
        </div>
      )}
    </div>
  );
}
