"use client";

import { useEffect, useRef, useState } from "react";
import { Badge, Field, Input, Select } from "@/components/ui";
import { toast } from "@/components/ui/toast";

/**
 * 売上確定・請求書発行の画面の「畳の材料 (縁の品番・畳床)」(お客様のご要望 2026-12-06「■畳の材料原価の自動計算について」)
 * - 縁: 品番を入れる (原価表の縁の名前を候補に出す。見積の明細で決まっていれば初期値)。原価表にない品番も入れられる (本部・管理者に原価の設定を依頼)
 * - 畳床 (新調): 種別 → サイズ → 厚み。選択肢にない畳床は「その他」で書く (本部・管理者へ)
 * 送る値は src/lib/mgmt/tatami-confirm.ts の tatamiChoicesFromForm。「売上確定・請求書発行」を押したときに未入力があれば送らずに知らせる
 */

export interface TatamiFieldRow {
  key: string;
  label: string;
  qty: number;
  unit?: string;
  work: string;
  heri?: { value: string; source: string; materialName?: string; note?: string };
  doko?: { selection: { type?: string; size?: string; thickness?: number }; text: string; other: boolean; source: string; materialName?: string; note?: string };
}

export interface TatamiFieldChoices {
  heriKeys: { key: string; name: string }[];
  heriNames: string[];
  doko: { types: { key: string; label: string; inTable: boolean }[]; items: { id: string; name: string; type: string; size: string; thickness: number }[] };
  sizes: { key: string; label: string }[];
}

const OTHER = "__other__";

/** src/lib/mgmt/tatami-auto.ts の brandKey と同じ */
function normKey(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[\s　]/g, "")
    .replace(/([一-龯々])ノ(?=[一-龯々])/g, "$1")
    .toUpperCase();
}

/** 入れた品番に当たる原価表の縁 (サーバーの resolveHeriIn と同じ: 名前とまったく同じ → 2 文字以上の名前が文の中にある) */
function matchHeri(keys: TatamiFieldChoices["heriKeys"], text: string): string | undefined {
  const k = normKey(text);
  if (!k) return undefined;
  const exact = [...new Set(keys.filter((x) => x.key === k).map((x) => x.name))];
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const hits = keys.filter((x) => x.key.length >= 2 && k.includes(x.key)).sort((a, b) => b.key.length - a.key.length);
  if (!hits.length) return undefined;
  const top = [...new Set(hits.filter((x) => x.key.length === hits[0].key.length).map((x) => x.name))];
  return top.length === 1 ? top[0] : undefined;
}

export function TatamiMaterialsFields({ rows, choices, disabled }: { rows: TatamiFieldRow[]; choices: TatamiFieldChoices; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState(() =>
    Object.fromEntries(
      rows.map((r) => [
        r.key,
        {
          heri: r.heri?.value ?? "",
          heriNone: r.heri?.source === "none",
          type: r.doko ? (r.doko.other ? OTHER : (r.doko.selection.type ?? "")) : "",
          size: r.doko?.selection.size ?? "",
          // 厚み: 選んである値 (0 = 標準)。まだ選んでいなければ空
          thick: r.doko && r.doko.source !== "missing" ? String(r.doko.selection.thickness ?? 0) : r.doko?.selection.thickness ? String(r.doko.selection.thickness) : "",
          text: r.doko?.text ?? "",
        },
      ]),
    ),
  );
  const set = (key: string, patch: Partial<(typeof state)[string]>) => setState((s) => ({ ...s, [key]: { ...s[key], ...patch } }));

  const status = (r: TatamiFieldRow) => {
    const s = state[r.key];
    const heriOk = !r.heri || s.heriNone || Boolean(s.heri.trim());
    const heriHit = r.heri && !s.heriNone && s.heri.trim() ? matchHeri(choices.heriKeys, s.heri) : undefined;
    let dokoOk = true;
    let dokoHit: string | undefined;
    let dokoNoThick = false;
    if (r.doko) {
      if (s.type === OTHER) dokoOk = Boolean(s.text.trim());
      else {
        const items = choices.doko.items.filter((x) => x.type === s.type && x.size === s.size);
        dokoNoThick = items.length > 0;
        dokoOk = Boolean(s.type && s.size && (!dokoNoThick || s.thick !== ""));
        if (dokoOk) dokoHit = items.find((x) => String(x.thickness) === (s.thick || "0"))?.name;
      }
    }
    return { heriOk, heriHit, dokoOk, dokoHit, dokoNoThick };
  };

  // 「売上確定・請求書発行」を押したとき、未入力があれば送らない (ほかの欄の入力を失わないように)
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const onSubmit = (e: SubmitEvent) => {
      const btn = e.submitter as HTMLButtonElement | null;
      if (btn?.value !== "confirm") return;
      const missing = rows.filter((r) => {
        const st = status(r);
        return !st.heriOk || !st.dokoOk;
      });
      if (!missing.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      toast.error(`畳の材料が未入力です: ${missing.slice(0, 3).map((r) => r.label).join("・")}${missing.length > 3 ? ` ほか ${missing.length - 3} 件` : ""}。縁の品番 (縁を使わなければ「縁なし」) と、新調は畳床の種別・サイズ・厚みを入れてください。`);
      ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    form.addEventListener("submit", onSubmit, true);
    return () => form.removeEventListener("submit", onSubmit, true);
  });

  return (
    <div ref={ref} className="space-y-3" data-testid="tatami-materials">
      <input type="hidden" name="tm.sent" value="1" />
      <datalist id="tm-heri-list">
        {choices.heriNames.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      {rows.map((r) => {
        const s = state[r.key];
        const st = status(r);
        const typeInTable = choices.doko.types.find((t) => t.key === s.type)?.inTable ?? false;
        const sizeOptions = typeInTable ? choices.sizes.filter((z) => choices.doko.items.some((x) => x.type === s.type && x.size === z.key)) : choices.sizes;
        const thickOptions = [...new Set(choices.doko.items.filter((x) => x.type === s.type && x.size === s.size).map((x) => x.thickness))].sort((a, b) => a - b);
        return (
          <div key={r.key} className="rounded-xl border border-line bg-white p-3" data-testid={`tm-row-${r.key}`}>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <Badge tone={r.work === "新調" ? "accent" : "neutral"}>{r.work}</Badge>
              <span className="text-sm font-medium text-ink">{r.label}</span>
              <span className="text-xs text-ink-3 tnum">
                {r.qty}
                {r.unit ?? ""}
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
              {r.heri && (
                <div>
                  <Field label="縁の品番" hint={r.heri.source === "quote" ? "見積の明細から入れています。違っていれば直してください" : undefined}>
                    <Input
                      name={`tm.${r.key}.heri`}
                      list="tm-heri-list"
                      value={s.heriNone ? "" : s.heri}
                      onChange={(e) => set(r.key, { heri: e.target.value })}
                      disabled={disabled || s.heriNone}
                      maxLength={60}
                      placeholder="例: アラベスク"
                      autoComplete="off"
                      data-testid={`tm-heri-${r.key}`}
                    />
                  </Field>
                  <label className="mt-1 inline-flex items-center gap-1.5 text-xs text-ink-2">
                    <input type="checkbox" name={`tm.${r.key}.heriNone`} value="1" checked={s.heriNone} onChange={(e) => set(r.key, { heriNone: e.target.checked })} disabled={disabled} />
                    縁なし (この明細は縁を使わない)
                  </label>
                  <p className="mt-1 text-[11px]" data-testid={`tm-heri-state-${r.key}`}>
                    {s.heriNone ? (
                      <span className="text-ink-2">縁の原価は数えません</span>
                    ) : !s.heri.trim() ? (
                      <span className="text-critical">未入力 (売上確定の前に入れてください)</span>
                    ) : st.heriHit ? (
                      <span className="text-good-ink">原価表: {st.heriHit}</span>
                    ) : (
                      <span className="text-warn-ink">原価表にない品番です。このまま登録すると、本部・管理者に原価の設定を依頼します (設定後に自動で計算します)</span>
                    )}
                  </p>
                  {r.heri.note && r.heri.source === "missing" && <p className="mt-0.5 text-[11px] text-ink-3">{r.heri.note}</p>}
                </div>
              )}
              {r.doko && (
                <div>
                  <div className="grid grid-cols-1 gap-2 @xl:grid-cols-3">
                    <Field label="畳床の種別">
                      <Select name={`tm.${r.key}.dokoType`} value={s.type} onChange={(e) => set(r.key, { type: e.target.value, size: e.target.value === OTHER ? "" : s.size, thick: "" })} disabled={disabled} data-testid={`tm-doko-type-${r.key}`}>
                        <option value="">選んでください</option>
                        {choices.doko.types.map((t) => (
                          <option key={t.key} value={t.key}>
                            {t.label}
                          </option>
                        ))}
                        <option value={OTHER}>その他 (書いて入れる)</option>
                      </Select>
                    </Field>
                    {s.type !== OTHER && (
                      <Field label="サイズ">
                        <Select name={`tm.${r.key}.dokoSize`} value={s.size} onChange={(e) => set(r.key, { size: e.target.value, thick: "" })} disabled={disabled || !s.type} data-testid={`tm-doko-size-${r.key}`}>
                          <option value="">選んでください</option>
                          {sizeOptions.map((z) => (
                            <option key={z.key} value={z.key}>
                              {z.label}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    )}
                    {s.type !== OTHER &&
                      (thickOptions.length ? (
                        <Field label="厚み">
                          <Select name={`tm.${r.key}.dokoThick`} value={s.thick} onChange={(e) => set(r.key, { thick: e.target.value })} disabled={disabled || !s.size} data-testid={`tm-doko-thick-${r.key}`}>
                            <option value="">選んでください</option>
                            {thickOptions.map((t) => (
                              <option key={t} value={String(t)}>
                                {t ? `${t}mm` : "標準 (厚みの指定なし)"}
                              </option>
                            ))}
                          </Select>
                        </Field>
                      ) : (
                        <Field label="厚み (mm・分かれば)">
                          <Input name={`tm.${r.key}.dokoThick`} inputMode="numeric" value={s.thick === "0" ? "" : s.thick} onChange={(e) => set(r.key, { thick: e.target.value })} disabled={disabled || !s.type} placeholder="例: 55" maxLength={4} data-testid={`tm-doko-thick-${r.key}`} />
                        </Field>
                      ))}
                    {s.type === OTHER && (
                      <Field label="畳床 (種類・サイズ・厚み)" className="@xl:col-span-2">
                        <Input name={`tm.${r.key}.dokoText`} value={s.text} onChange={(e) => set(r.key, { text: e.target.value })} disabled={disabled} maxLength={80} placeholder="例: 発泡ポリスチレン 六一 30mm" data-testid={`tm-doko-text-${r.key}`} />
                      </Field>
                    )}
                  </div>
                  <p className="mt-1 text-[11px]" data-testid={`tm-doko-state-${r.key}`}>
                    {!st.dokoOk ? (
                      <span className="text-critical">未入力 (新調は種別・サイズ{st.dokoNoThick ? "・厚み" : ""}を選んでください)</span>
                    ) : st.dokoHit ? (
                      <span className="text-good-ink">原価表: {st.dokoHit}</span>
                    ) : (
                      <span className="text-warn-ink">原価表にない畳床です。このまま登録すると、本部・管理者に原価の設定を依頼します (設定後に自動で計算します)</span>
                    )}
                  </p>
                  {r.doko.note && r.doko.source === "missing" && <p className="mt-0.5 text-[11px] text-ink-3">{r.doko.note}</p>}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
