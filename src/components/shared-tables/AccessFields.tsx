import type { SharedAccess } from "@/lib/db/types-shared";
import { ACCESS_LABEL } from "@/lib/shared-tables/columns";

const LEVELS = Object.keys(ACCESS_LABEL) as SharedAccess[];

/** 見られる人・編集できる人の欄 (表を作る画面と表の設定で共通。「特定の店舗」のときは下の店舗を選ぶ) */
export function AccessFields({ stores, viewLevel, viewStores, editLevel, editStores }: { stores: { id: string; name: string }[]; viewLevel: SharedAccess; viewStores: string[]; editLevel: SharedAccess; editStores: string[] }) {
  return (
    <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2">
      <LevelField label="見られる人" name="viewLevel" storesName="viewStores" level={viewLevel} chosen={viewStores} stores={stores} />
      <LevelField label="編集できる人" name="editLevel" storesName="editStores" level={editLevel} chosen={editStores} stores={stores} />
      <p className="text-xs text-ink-3 @xl:col-span-2">表の担当者と管理者は、いつでも見て編集できます。「特定の店舗」の表も本部・管理者は全店舗を見られます。編集できる人は、見られる人の中から決まります。</p>
    </div>
  );
}

function LevelField({ label, name, storesName, level, chosen, stores }: { label: string; name: string; storesName: string; level: SharedAccess; chosen: string[]; stores: { id: string; name: string }[] }) {
  return (
    <fieldset className="space-y-2 rounded-xl border border-line p-3">
      <legend className="px-1 text-xs font-medium text-ink-2">{label}</legend>
      <select name={name} defaultValue={level} className="h-9 w-full rounded-xl border border-line bg-panel px-3 text-sm">
        {LEVELS.map((l) => (
          <option key={l} value={l}>
            {ACCESS_LABEL[l]}
          </option>
        ))}
      </select>
      <div>
        <span className="text-[11px] text-ink-3">「特定の店舗」のときの店舗</span>
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
          {stores.map((s) => (
            <label key={s.id} className="inline-flex items-center gap-1 text-xs">
              <input type="checkbox" name={storesName} value={s.id} defaultChecked={chosen.includes(s.id)} />
              {s.name}
            </label>
          ))}
        </div>
      </div>
    </fieldset>
  );
}
