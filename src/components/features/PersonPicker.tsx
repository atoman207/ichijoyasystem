"use client";

import { useEffect, useRef, useState } from "react";
import { loadCustomerPersons, type PersonChoice } from "@/lib/actions/customer-persons";

/**
 * 登録の画面 (見積の作成・問い合わせ・問合せ登録) の「先方の担当者」(法人・施設のお客様だけ。お客様のご要望 2026-12-03)。
 * 同じフォームの「お客様」(name=customerId の select・hidden) を見て、そのお客様の担当者を読む (お客様ごとに 1 回)。
 * 送る値: customerPersonId (担当者の ID / "new" / "") と、新しい担当者の personName・personTitle・personPhone・personEmail
 */
export interface PersonPickerInitial {
  customerId: string;
  corporate: boolean;
  persons: PersonChoice[];
}

export interface PersonNewDefaults {
  name?: string;
  phone?: string;
  email?: string;
}

export function PersonNewFields({ defaults }: { defaults?: PersonNewDefaults }) {
  return (
    <div className="mt-2 grid grid-cols-1 gap-2 rounded-lg border border-line bg-subtle/40 p-2 @xl:grid-cols-2">
      <input className="field h-9 text-sm" name="personName" defaultValue={defaults?.name} placeholder="氏名" aria-label="新しい担当者の氏名" maxLength={60} />
      <input className="field h-9 text-sm" name="personTitle" placeholder="部署・役職 (任意)" aria-label="新しい担当者の部署・役職" maxLength={60} />
      <input className="field h-9 text-sm tnum" name="personPhone" type="tel" defaultValue={defaults?.phone} placeholder="携帯電話番号" aria-label="新しい担当者の携帯電話番号" maxLength={40} />
      <input className="field h-9 text-sm" name="personEmail" type="email" defaultValue={defaults?.email} placeholder="メールアドレス" aria-label="新しい担当者のメールアドレス" maxLength={120} />
    </div>
  );
}

/** 担当者の選択 (担当者の一覧が決まっている画面) */
export function PersonSelect({ persons, defaultValue = "", emptyLabel = "選ばない", newDefaults }: { persons: PersonChoice[]; defaultValue?: string; emptyLabel?: string; newDefaults?: PersonNewDefaults }) {
  const [value, setValue] = useState(defaultValue);
  return (
    <div>
      <select className="field" name="customerPersonId" value={value} onChange={(e) => setValue(e.target.value)} aria-label="先方の担当者" data-testid="person-select">
        <option value="">{emptyLabel}</option>
        {persons.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
        <option value="new">＋ 新しい担当者を登録して選ぶ</option>
      </select>
      {value === "new" && <PersonNewFields defaults={newDefaults} />}
    </div>
  );
}

export function PersonPicker({ initial, defaultValue = "", newDefaults }: { initial?: PersonPickerInitial; defaultValue?: string; newDefaults?: PersonNewDefaults }) {
  const ref = useRef<HTMLDivElement>(null);
  const [customerId, setCustomerId] = useState(initial?.customerId ?? "");
  const [loaded, setLoaded] = useState<Record<string, { corporate: boolean; persons: PersonChoice[] } | null>>(initial?.customerId ? { [initial.customerId]: { corporate: initial.corporate, persons: initial.persons } } : {});

  useEffect(() => {
    const form = ref.current?.closest("form");
    const el = form?.querySelector<HTMLSelectElement | HTMLInputElement>('[name="customerId"]');
    if (!form || !el) return;
    const read = () => setCustomerId(el.value);
    read();
    // 検索の欄からプログラムで選んだときも拾う (change が飛ばないことがある)
    const any = (e: Event) => (e.target === el || (e.target as HTMLElement | null)?.closest?.("form") === form) && read();
    form.addEventListener("change", any);
    form.addEventListener("click", read);
    return () => {
      form.removeEventListener("change", any);
      form.removeEventListener("click", read);
    };
  }, []);

  useEffect(() => {
    if (!customerId || loaded[customerId] !== undefined) return;
    let live = true;
    loadCustomerPersons(customerId)
      .then((r) => live && setLoaded((m) => ({ ...m, [customerId]: r })))
      .catch(() => live && setLoaded((m) => ({ ...m, [customerId]: null })));
    return () => {
      live = false;
    };
  }, [customerId, loaded]);

  const cur = customerId ? loaded[customerId] : undefined;
  return (
    <div ref={ref} className="empty:hidden" data-testid="person-picker">
      {cur?.corporate && (
        <div>
          <div className="label">先方の担当者 (法人・施設)</div>
          <PersonSelect key={customerId} persons={cur.persons} defaultValue={customerId === initial?.customerId ? defaultValue : ""} newDefaults={newDefaults} />
          <p className="mt-1 text-[11px] text-ink-3">この案件の先方の担当者を選びます。あとから案件・見積・受注の画面でも変えられます。</p>
        </div>
      )}
    </div>
  );
}
