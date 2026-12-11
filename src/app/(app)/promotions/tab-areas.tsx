import type { Database, User } from "@/lib/db/types";
import { canManagePromoPlan } from "@/lib/auth/permissions";
import { PROMO_MEDIA, PROMO_MEDIUM_LABEL, readAreas, readImportState, readTowns, readVendorAreas, readVendors } from "@/lib/promo-plan/model";
import { readImportFiles } from "@/lib/promo-plan/import-files";
import { planPromoWorkbook, planSummary } from "@/lib/promo-plan/workbook";
import type { PromoPlanScope } from "@/lib/promo-plan/view";
import { applyPlanImport, cancelPlanImport, deleteResponseArea, deleteVendor, importResponseAreas, importVendorAreas, importVendorFile, saveResponseArea, saveTowns, saveVendor, saveVendorArea } from "@/lib/actions/promo-plan";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";
import { PromoPlanUpload } from "@/components/promotions/PromoPlanUpload";
import { Badge, Button, Card, CardHeader, Note } from "@/components/ui";

/**
 * 販促と媒体の分析 → エリア設定 (町名・反応率エリア・業者と発注エリア・スプレッドシートの取込)。
 * 町名を集計の単位にし、反応率エリアと発注エリアをどちらも町名の集まりとして登録する
 */
export async function AreasTab({ db, realUser, scope, back, sp }: { db: Database; realUser: User; scope: PromoPlanScope; back: string; sp: Record<string, string | undefined> }) {
  const manage = canManagePromoPlan(realUser);
  const towns = readTowns(db);
  const areas = readAreas(db).filter((a) => scope.storeIds.includes(a.storeId));
  const vendors = readVendors(db);
  const vendorSel = vendors.find((v) => v.id === sp.vendor) ?? vendors[0];
  const allVAreas = vendorSel ? readVendorAreas(db, vendorSel.id) : [];
  // 区域表の絞り込み (番号・エリア名・町名の言葉。西日本新聞の販売店は 1,000 件を超える)
  const aq = (sp.aq ?? "").trim();
  const aqKey = aq.normalize("NFKC").toLowerCase();
  const noTownOnly = sp.notown === "1";
  const vAreas = allVAreas.filter((a) => (!noTownOnly || !a.towns.length) && (!aqKey || [a.code ?? "", a.name, ...a.towns].join(" ").normalize("NFKC").toLowerCase().includes(aqKey)));
  const noTownCount = allVAreas.filter((a) => !a.towns.length).length;
  const state = readImportState(db);
  let preview: { summary: string; plan: ReturnType<typeof planPromoWorkbook> } | undefined;
  let previewErr: string[] = [];
  if (manage && state.pending) {
    const { sheets, errors } = await readImportFiles(state.pending.files);
    previewErr = errors;
    if (sheets.length) {
      const plan = planPromoWorkbook(db, sheets, scope.startMonth);
      preview = { plan, summary: planSummary(plan) };
    }
  }
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const vback = (id?: string) => `/promotions?${new URLSearchParams({ tab: "areas", ...(scope.store ? { store: scope.store } : {}), ...(id ? { vendor: id } : {}) }).toString()}`;
  return (
    <div className="space-y-4">
      <Note>
        「町名」を集計の単位にします。店舗の<strong>反応率エリア</strong> (町別反応率の行) と、業者の<strong>発注エリア</strong> (業者の区域表の行) を、どちらも町名の集まりとして登録します。
        計画の部数は発注エリアから町名へ配り (世帯数の比。分からなければ均等)、反応率エリアで合計します。件数は受注の現場の住所 (なければお客様の住所) の町名で数えます。
        {!manage && " 変更は本部スタッフ・管理者が行います。"}
      </Note>

      {manage && (
        <Card id="import">
          <CardHeader title="スプレッドシートの取込 (年間チラシ計画)" description="町別反応率 (エリアと過去の年の値)・個人件数売上 (目標・前年実績)・一番新しい年度のチラシ計画 (予算・配分・単価・計画の行) を取り込みます。何度取り込んでも同じ内容になり、画面で直したところは変えません" />
          <div className="space-y-3 text-sm">
            <p className="text-xs text-ink-3">Excel (.xlsx) は 1 ファイル 9.5 MB までです。大きいときは取り込むタブ (町別反応率・個人件数売上・今年度のチラシ計画) だけを残して保存し直すか、タブごとに CSV で保存して、まとめて選んでください。</p>
            <PromoPlanUpload />
            {state.pending && (
              <div className="rounded-xl border border-line bg-subtle/50 p-3">
                <div className="text-xs text-ink-2">読み込んだファイル: {state.pending.files.map((f) => f.name).join("・")} ({users.get(state.pending.by) ?? ""} {state.pending.at.slice(0, 16).replace("T", " ")})</div>
                {previewErr.map((e) => <p key={e} className="mt-1 text-xs text-critical">{e}</p>)}
                {preview && (
                  <div className="mt-2 space-y-2">
                    <p className="font-medium text-ink" data-testid="promo-import-summary">{preview.summary}</p>
                    <p className="text-xs text-ink-3">読むタブ: {preview.plan.sheets.join("・") || "なし"}{preview.plan.skipped.length ? ` / 読まないタブ: ${preview.plan.skipped.join("・")}` : ""}</p>
                    {preview.plan.warnings.map((w) => <p key={w} className="text-xs text-warn-ink">{w}</p>)}
                    {preview.plan.review.length > 0 && (
                      <details className="text-xs">
                        <summary className="cursor-pointer text-warn-ink">町名に分けきれないエリア {preview.plan.review.length} 件 (取り込んだあとで町名を確かめてください)</summary>
                        <ul className="mt-1 list-disc pl-5 text-ink-2">{preview.plan.review.map((r) => <li key={`${r.storeId}${r.name}`}>{scope.storeName(r.storeId)} {r.name}: {r.review.join(" / ")}</li>)}</ul>
                      </details>
                    )}
                  </div>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  {preview && preview.plan.sheets.length > 0 && (
                    <form action={applyPlanImport}>
                      <input type="hidden" name="returnTo" value={`${back}#import`} />
                      <Button type="submit" size="sm">この内容で取り込む</Button>
                    </form>
                  )}
                  <form action={cancelPlanImport}>
                    <input type="hidden" name="returnTo" value={`${back}#import`} />
                    <Button type="submit" size="sm" variant="ghost">読み込んだファイルを取り消す</Button>
                  </form>
                </div>
              </div>
            )}
            {state.last && <p className="text-xs text-ink-3">前回の取込: {state.last.at.slice(0, 16).replace("T", " ")} {users.get(state.last.by) ?? ""} ({state.last.names.join("・")}) — {state.last.summary}</p>}
          </div>
        </Card>
      )}

      <Card id="areas">
        <CardHeader title={`反応率エリア (${areas.length} 件)`} description="町別反応率の行。町名は住所の町名と照合します (「須屋」は「合志市須屋」に、「菊池市（隈府、河原）」は「菊池市隈府」「菊池市河原」に当たります)" />
        <div className="space-y-4">
          {scope.storeIds.map((sid) => {
            const list = areas.filter((a) => a.storeId === sid);
            return (
              <div key={sid}>
                <h3 className="mb-1 text-sm font-semibold text-ink">{scope.storeName(sid)} ({list.length} 件)</h3>
                <div className="divide-y divide-line rounded-xl border border-line">
                  {list.length === 0 && <p className="px-3 py-2 text-xs text-ink-3">まだありません。</p>}
                  {list.map((a) => (
                    <details key={a.id} className="px-3 py-1.5 text-xs">
                      <summary className="cursor-pointer">
                        <span className="font-medium text-ink">{a.name}</span>
                        <span className="ml-2 text-ink-3">{a.towns.join("・")}{a.exclude.length ? ` (除く ${a.exclude.join("・")})` : ""}</span>
                        {a.review.length > 0 && <span className="ml-2"><Badge tone="warn">要確認</Badge></span>}
                      </summary>
                      {a.review.length > 0 && <p className="mt-1 text-warn-ink">{a.review.join(" / ")}</p>}
                      {manage && (
                        <div className="mt-2 flex flex-wrap items-end gap-2">
                          <form action={saveResponseArea} className="grid flex-1 grid-cols-1 gap-2 @3xl:grid-cols-4">
                            <input type="hidden" name="id" value={a.id} />
                            <input type="hidden" name="storeId" value={a.storeId} />
                            <input type="hidden" name="returnTo" value={`${back}#areas`} />
                            <label className="block"><span className="label">名前</span><input name="name" defaultValue={a.name} className="field h-8 py-0 text-xs" /></label>
                            <label className="block @3xl:col-span-2"><span className="label">町名 (空白・「、」区切り)</span><input name="towns" defaultValue={a.towns.join(" ")} className="field h-8 py-0 text-xs" /></label>
                            <label className="block"><span className="label">除く町名</span><input name="exclude" defaultValue={a.exclude.join(" ")} className="field h-8 py-0 text-xs" /></label>
                            <div><Button type="submit" size="sm" variant="secondary">保存</Button></div>
                          </form>
                          <form action={deleteResponseArea}>
                            <input type="hidden" name="id" value={a.id} />
                            <input type="hidden" name="returnTo" value={`${back}#areas`} />
                            <ConfirmSubmit message={`「${a.name}」を削除しますか？ (取り込んだ過去の年の値は残ります)`} className="h-8 rounded-lg px-2 text-xs text-critical hover:bg-critical-soft">削除</ConfirmSubmit>
                          </form>
                        </div>
                      )}
                    </details>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        {manage && (
          <div className="mt-4 grid grid-cols-1 gap-4 border-t border-line pt-4 @4xl:grid-cols-2">
            <form action={saveResponseArea} className="space-y-2">
              <input type="hidden" name="returnTo" value={`${back}#areas`} />
              <div className="text-sm font-semibold text-ink">エリアを追加</div>
              <label className="block"><span className="label">店舗</span><select name="storeId" className="field h-9 py-1 text-sm">{scope.storeIds.map((s) => <option key={s} value={s}>{scope.storeName(s)}</option>)}</select></label>
              <label className="block"><span className="label">名前 (例: 須屋 / 菊池市（隈府、河原）)</span><input name="name" className="field" /></label>
              <label className="block"><span className="label">町名 (空欄 = 名前から読む)</span><input name="towns" className="field" /></label>
              <label className="block"><span className="label">除く町名</span><input name="exclude" className="field" /></label>
              <Button type="submit" size="sm">追加</Button>
            </form>
            <form action={importResponseAreas} className="space-y-2">
              <input type="hidden" name="returnTo" value={`${back}#areas`} />
              <div className="text-sm font-semibold text-ink">まとめて貼り付け</div>
              <label className="block"><span className="label">店舗</span><select name="storeId" className="field h-9 py-1 text-sm">{scope.storeIds.map((s) => <option key={s} value={s}>{scope.storeName(s)}</option>)}</select></label>
              <label className="block"><span className="label">1 行 1 エリア (Excel から貼り付けた「名前・町名」の 2 列か、名前だけ)</span><textarea name="text" rows={5} className="field min-h-[88px] text-xs" /></label>
              <Button type="submit" size="sm" variant="secondary">貼り付けたエリアを登録</Button>
            </form>
          </div>
        )}
      </Card>

      <Card id="vendors">
        <CardHeader title={`業者と発注エリア (${vendors.length} 社)`} description="ポスティング・新聞折込・フリーペーパーの業者ごとに、区域表の行 (発注エリア) と町名・世帯数を登録します。計画の行で発注エリアごとの部数を入れると、部数表と町別反応率の部数になります" />
        <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
          {vendors.map((v) => <a key={v.id} href={`${vback(v.id)}#vendors`} className={`rounded-md border px-2 py-0.5 ${v.id === vendorSel?.id ? "border-accent bg-accent-soft text-accent-ink" : "border-line hover:bg-subtle"}`}>{v.name} ({PROMO_MEDIUM_LABEL[v.medium]})</a>)}
          {vendors.length === 0 && <span className="text-ink-3">業者はまだありません。</span>}
        </div>
        {manage && (
          <form action={importVendorFile} className="mb-4 flex flex-wrap items-end gap-2 rounded-xl border border-line bg-subtle/40 p-3" data-testid="vendor-file-form">
            <input type="hidden" name="returnTo" value={`${vback(vendorSel?.id)}#vendors`} />
            <label className="block">
              <span className="label">業者のファイルから区域表を読み込む (ハイコムのエリア表 = シート「エリアマスタ」・西日本新聞総合オリコミの折込部数表・すぱいすの配布予定表。Excel のまま)</span>
              <input type="file" name="file" accept=".xlsx,.xlsm" required className="block text-xs" />
            </label>
            <label className="block">
              <span className="label">読み込む業者</span>
              <select name="vendorId" defaultValue="" className="field h-9 py-1 text-sm">
                <option value="">ファイルの業者 (なければ登録)</option>
                {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
            </label>
            <Button type="submit" size="sm" variant="secondary">読み込む</Button>
            <p className="w-full text-xs text-ink-3">同じ番号のエリアは名前・町名・世帯数を新しくし、ない番号は足します (消しません)。画面で入れた町名は残します。</p>
          </form>
        )}
        {vendorSel && (
          <div className="space-y-3">
            {manage && (
              <div className="flex flex-wrap items-end gap-2">
                <form action={saveVendor} className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="id" value={vendorSel.id} />
                  <input type="hidden" name="returnTo" value={`${vback(vendorSel.id)}#vendors`} />
                  <label className="block"><span className="label">業者の名前</span><input name="name" defaultValue={vendorSel.name} className="field h-9 py-1 text-sm" /></label>
                  <label className="block"><span className="label">種類</span><select name="medium" defaultValue={vendorSel.medium} className="field h-9 py-1 text-sm">{PROMO_MEDIA.map((m) => <option key={m} value={m}>{PROMO_MEDIUM_LABEL[m]}</option>)}</select></label>
                  <label className="block"><span className="label">メモ</span><input name="note" defaultValue={vendorSel.note ?? ""} className="field h-9 py-1 text-sm" /></label>
                  <Button type="submit" size="sm" variant="secondary">保存</Button>
                </form>
                <form action={deleteVendor}>
                  <input type="hidden" name="id" value={vendorSel.id} />
                  <input type="hidden" name="returnTo" value={`${vback()}#vendors`} />
                  <ConfirmSubmit message={`「${vendorSel.name}」と発注エリアを削除しますか？`} className="h-9 rounded-lg px-2 text-xs text-critical hover:bg-critical-soft">業者を削除</ConfirmSubmit>
                </form>
              </div>
            )}
            {allVAreas.length > 0 && (
              <form action="/promotions#vendors" className="flex flex-wrap items-end gap-2 text-xs">
                <input type="hidden" name="tab" value="areas" />
                <input type="hidden" name="vendor" value={vendorSel.id} />
                {scope.store && <input type="hidden" name="store" value={scope.store} />}
                <label className="block"><span className="label">区域表を絞り込む (番号・エリア名・町名)</span><input name="aq" defaultValue={aq} className="field h-8 py-0 text-xs" /></label>
                <label className="flex h-8 items-center gap-1"><input type="checkbox" name="notown" value="1" defaultChecked={noTownOnly} /> 町名のないエリアだけ ({noTownCount.toLocaleString("ja-JP")} 件)</label>
                <Button type="submit" size="sm" variant="ghost">絞り込む</Button>
                <span className="text-ink-3">{vAreas.length.toLocaleString("ja-JP")} / {allVAreas.length.toLocaleString("ja-JP")} 件</span>
              </form>
            )}
            <div className="max-h-[28rem] overflow-auto rounded-xl border border-line">
              <table className="w-full min-w-[560px] text-xs">
                <thead className="sticky top-0"><tr className="bg-subtle text-ink-2"><th className="px-3 py-1.5 text-left font-medium">番号</th><th className="px-2 py-1.5 text-left font-medium">発注エリア</th><th className="px-2 py-1.5 text-left font-medium">町名</th><th className="px-2 py-1.5 text-right font-medium">世帯数</th>{manage && <th className="px-3 py-1.5" />}</tr></thead>
                <tbody>
                  {vAreas.length === 0 && <tr><td colSpan={5} className="px-3 py-4 text-center text-ink-3">{allVAreas.length ? "絞り込みに当たるエリアはありません。" : "区域表はまだありません。業者のファイルを読み込むか、下の欄に貼り付けてください。"}</td></tr>}
                  {vAreas.map((a) => (
                    <tr key={a.id} className="border-t border-line align-top">
                      <td className="px-3 py-1 tnum">{a.code ?? ""}</td>
                      <td className="px-2 py-1">{a.name}</td>
                      <td className="px-2 py-1" colSpan={manage ? 3 : 1}>
                        {manage ? (
                          <form action={saveVendorArea} className="flex flex-wrap items-center gap-1">
                            <input type="hidden" name="vendorId" value={vendorSel.id} />
                            <input type="hidden" name="id" value={a.id} />
                            <input type="hidden" name="returnTo" value={`${vback(vendorSel.id)}#vendors`} />
                            <input name="towns" defaultValue={a.towns.join(" ")} className="field h-7 min-w-[10rem] flex-1 py-0 text-xs" aria-label="町名" />
                            <input name="households" defaultValue={a.households ?? ""} inputMode="numeric" className="field h-7 w-20 py-0 text-right text-xs" aria-label="世帯数" />
                            <Button type="submit" size="sm" variant="ghost">保存</Button>
                            <button type="submit" name="remove" value="1" className="h-7 rounded-lg px-1.5 text-xs text-critical hover:bg-critical-soft">削除</button>
                          </form>
                        ) : (
                          a.towns.join("・")
                        )}
                      </td>
                      {!manage && <td className="px-2 py-1 text-right tnum">{a.households?.toLocaleString("ja-JP") ?? ""}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {manage && (
              <form action={importVendorAreas} className="space-y-2">
                <input type="hidden" name="vendorId" value={vendorSel.id} />
                <input type="hidden" name="returnTo" value={`${vback(vendorSel.id)}#vendors`} />
                <label className="block"><span className="label">区域表の貼り付け (Excel の行をそのままコピー。見出しの行があれば「エリア」「世帯数」「番号」の列を見分けます。見出しがなければ 最初の文字の列 = エリア名・最後の数字 = 世帯数)</span><textarea name="text" rows={5} className="field min-h-[88px] text-xs" /></label>
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <label className="flex items-center gap-1"><input type="radio" name="mode" value="add" defaultChecked /> 足す (同じ名前は更新)</label>
                  <label className="flex items-center gap-1"><input type="radio" name="mode" value="replace" /> 置き換える</label>
                  <Button type="submit" size="sm" variant="secondary">区域表を登録</Button>
                </div>
              </form>
            )}
          </div>
        )}
        {manage && (
          <form action={saveVendor} className="mt-4 flex flex-wrap items-end gap-2 border-t border-line pt-4">
            <input type="hidden" name="returnTo" value={`${vback()}#vendors`} />
            <label className="block"><span className="label">業者を追加</span><input name="name" placeholder="業者の名前" className="field h-9 py-1 text-sm" /></label>
            <label className="block"><span className="label">種類</span><select name="medium" className="field h-9 py-1 text-sm">{PROMO_MEDIA.map((m) => <option key={m} value={m}>{PROMO_MEDIUM_LABEL[m]}</option>)}</select></label>
            <Button type="submit" size="sm">追加</Button>
          </form>
        )}
      </Card>

      <Card id="towns">
        <CardHeader title={`町名の一覧と読み替え (町名 ${towns.towns.length} 件・読み替え ${towns.aliases.length} 件)`} description="世帯数の分かる町名は部数を世帯数の比で配ります。読み替えは住所の書き方のゆれをそろえます (1 行「書き方 = 町名」)" />
        <form action={saveTowns} className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
          <input type="hidden" name="returnTo" value={`${back}#towns`} />
          <label className="block"><span className="label">町名 : 世帯数 (1 行 1 町。世帯数は省略できます)</span><textarea name="towns" rows={8} disabled={!manage} defaultValue={towns.towns.map((t) => (t.households ? `${t.name}:${t.households}` : t.name)).join("\n")} className="field min-h-[88px] text-xs" /></label>
          <label className="block"><span className="label">読み替え (例: 武蔵ヶ丘 = 菊陽町武蔵ケ丘)</span><textarea name="aliases" rows={8} disabled={!manage} defaultValue={towns.aliases.map((a) => `${a.from} = ${a.to}`).join("\n")} className="field min-h-[88px] text-xs" /></label>
          {manage && <div><Button type="submit" size="sm">町名の一覧を保存</Button></div>}
        </form>
      </Card>
    </div>
  );
}
