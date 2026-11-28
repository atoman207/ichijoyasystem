import type { SiteInfo } from "@/lib/db/types";
import { SITE_FIELDS, toSiteInfo } from "@/lib/site-info";

/**
 * 現場情報・引継ぎ事項の入力欄 (si_<項目名>)。フォームの中に置く。keys で出す項目を絞る (予定表の小さな画面の現場情報 = SITE_PANEL_KEYS)。
 * サーバーの記録を読まない (画面の部品・予定表の小さな画面のどちらからも使う)
 */
const chip = "inline-flex cursor-pointer items-center gap-1 rounded-full border border-line px-2.5 py-1 text-xs has-[:checked]:border-accent has-[:checked]:bg-accent-soft has-[:checked]:text-accent-ink";

/** 現場情報・引継ぎ事項の入力欄 (si_<項目名>)。フォームの中に置く */
export function SiteInfoFields({ value, keys }: { value?: SiteInfo | Record<string, unknown>; keys?: readonly string[] }) {
  // 以前の登録 (支払い方法 1 つ・わら / 建材) も今の欄に入れて出す
  const v = (toSiteInfo((value ?? {}) as Record<string, unknown>) ?? {}) as Record<string, unknown>;
  return (
    <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3">
      {SITE_FIELDS.filter((f) => !keys || keys.includes(f.key)).map((f) => {
        const name = `si_${f.key}`;
        const cur = v[f.key];
        const span = f.wide ? "@xl:col-span-2 @4xl:col-span-3" : "";
        if (f.type === "multi") {
          const sel = Array.isArray(cur) ? (cur as string[]) : [];
          return (
            <fieldset key={f.key} className={`min-w-0 ${span}`}>
              <legend className="label">{f.label}</legend>
              <div className="flex flex-wrap gap-1.5">
                {(f.options ?? []).map((o) => (
                  <label key={o} className={chip}>
                    <input type="checkbox" name={name} value={o} defaultChecked={sel.includes(o)} className="sr-only" />
                    {o}
                  </label>
                ))}
              </div>
            </fieldset>
          );
        }
        return (
          <label key={f.key} className={`block min-w-0 ${span}`}>
            <span className="label">{f.label}</span>
            {f.type === "textarea" ? (
              <textarea name={name} defaultValue={typeof cur === "string" ? cur : ""} rows={2} className="field min-h-[60px]" />
            ) : f.type === "choice" ? (
              <select name={name} defaultValue={typeof cur === "string" ? cur : ""} className="field">
                <option value="">-</option>
                {(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : (
              <input name={name} defaultValue={cur === undefined || cur === null ? "" : String(cur)} inputMode={f.type === "number" ? "decimal" : undefined} className="field" />
            )}
          </label>
        );
      })}
    </div>
  );
}

