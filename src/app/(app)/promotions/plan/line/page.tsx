import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditPromoPlanStore, canManagePromoPlan } from "@/lib/auth/permissions";
import { promoFyOf, promoKpiSettings } from "@/lib/ops-reports/promo-products";
import { PROMO_MEDIA, PROMO_MEDIUM_LABEL, fyRange, readPlan, readVendorAreas, readVendors } from "@/lib/promo-plan/model";
import { deletePlanLine, savePlanLine } from "@/lib/actions/promo-plan";
import { toDateKey } from "@/lib/format";
import { isSitePath } from "@/lib/site-path";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Button, Card, Flash, Note, PageHeader } from "@/components/ui";

export const dynamic = "force-dynamic";

/** 年間チラシ計画の行の登録・変更 (販促と媒体の分析 → 年間チラシ計画 →「+ 計画の行を追加」・行を押す) */
export default async function PlanLinePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const start = promoKpiSettings(db).fyStartMonth;
  const today = toDateKey(new Date());
  const fy = Number(sp.fy) || promoFyOf(today, start);
  const back = sp.returnTo && isSitePath(sp.returnTo) ? sp.returnTo : `/promotions?tab=plan&pfy=${fy}`;
  const plan = readPlan(db, fy);
  const line = sp.id ? plan.lines.find((l) => l.id === sp.id) : undefined;
  if (sp.id && !line) redirect(`${back}${back.includes("?") ? "&" : "?"}err=${encodeURIComponent("計画の行が見つかりません。")}`);
  const stores = db.stores.filter((s) => s.kind !== "hq" && canEditPromoPlanStore(user, s.id));
  if (!stores.length || (line && !canEditPromoPlanStore(user, line.storeId))) redirect(`${back}${back.includes("?") ? "&" : "?"}err=${encodeURIComponent("計画の行を変える権限がありません (店長は自店舗・本部スタッフ・管理者)。")}`);
  const vendors = readVendors(db);
  const vendorId = sp.vendor !== undefined ? sp.vendor : (line?.vendorId ?? "");
  const vendor = vendors.find((v) => v.id === vendorId);
  const vAreas = vendor ? readVendorAreas(db, vendor.id) : [];
  const copiesOf = new Map((line?.areas ?? []).filter((a) => a.vendorAreaId).map((a) => [a.vendorAreaId!, a.copies]));
  const free = (line?.areas ?? []).filter((a) => !a.vendorAreaId || (vendor && !vAreas.some((v) => v.id === a.vendorAreaId)));
  const range = fyRange(fy, start);
  const locked = Boolean(line?.ordered) && !canManagePromoPlan(user);
  const storeDefault = line?.storeId ?? (sp.store && stores.some((s) => s.id === sp.store) ? sp.store : stores.some((s) => s.id === user.storeId) ? user.storeId : stores[0].id);
  return (
    <div className="max-w-4xl">
      <Flash err={sp.err} />
      <PageHeader title={line ? "計画の行を変更" : "計画の行を追加"} description={`${fy}年度 (${range.from.replaceAll("-", "/")}〜${range.to.replaceAll("-", "/")})`} back={{ href: back, label: "年間チラシ計画" }} />
      {locked && <Note tone="warn">業者に発注した行です。変えられるのは本部スタッフ・管理者です。</Note>}
      <Card className="mt-4">
        <form action="/promotions/plan/line" className="mb-4 flex flex-wrap items-end gap-2 border-b border-line pb-4">
          <input type="hidden" name="fy" value={fy} />
          {line && <input type="hidden" name="id" value={line.id} />}
          <input type="hidden" name="returnTo" value={back} />
          {sp.store && <input type="hidden" name="store" value={sp.store} />}
          <label className="block">
            <span className="label">業者 (選ぶとその業者の発注エリアごとに部数を入れられます)</span>
            <select name="vendor" defaultValue={vendorId} className="field h-9 py-1 text-sm">
              <option value="">業者未定</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.name} ({PROMO_MEDIUM_LABEL[v.medium]})</option>)}
            </select>
          </label>
          <Button type="submit" size="sm" variant="secondary">業者を選ぶ</Button>
        </form>
        <form action={savePlanLine} className="space-y-4">
          <NoEnterSubmit />
          <input type="hidden" name="fy" value={fy} />
          {line && <input type="hidden" name="id" value={line.id} />}
          <input type="hidden" name="vendorId" value={vendor?.id ?? ""} />
          <input type="hidden" name="returnTo" value={back} />
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-3">
            <label className="block"><span className="label">店舗</span><select name="storeId" defaultValue={storeDefault} className="field">{stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
            <label className="block"><span className="label">配布日</span><input type="date" name="date" min={range.from} max={range.to} defaultValue={line?.date ?? ""} required className="field" /></label>
            <label className="block"><span className="label">種類</span><select name="medium" defaultValue={line?.medium ?? vendor?.medium ?? "posting"} className="field">{PROMO_MEDIA.map((m) => <option key={m} value={m}>{PROMO_MEDIUM_LABEL[m]}</option>)}</select></label>
            <label className="block"><span className="label">チラシの内容 (例: 通常・プレミアム・イベント)</span><input name="content" defaultValue={line?.content ?? ""} maxLength={60} className="field" /></label>
            <label className="block"><span className="label">按分 / 店舗別</span><select name="alloc" defaultValue={line?.alloc ?? "shared"} className="field"><option value="shared">按分 (全店の予算)</option><option value="store">店舗別 (店舗の費用)</option></select></label>
            <label className="block"><span className="label">部数 (発注エリアごとに入れないとき)</span><input name="copies" defaultValue={line && !line.areas.length ? line.copies : ""} inputMode="numeric" className="field text-right" /></label>
          </div>
          {vendor && (
            <div>
              <div className="label">{vendor.name} の発注エリアごとの部数 ({vAreas.length} エリア。入れたエリアの合計が部数になります)</div>
              {vAreas.length === 0 ? (
                <p className="text-xs text-ink-3">この業者の区域表はまだありません (エリア設定で登録できます)。</p>
              ) : (
                <div className="max-h-[28rem] overflow-auto rounded-xl border border-line">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0"><tr className="bg-subtle text-ink-2"><th className="px-3 py-1.5 text-left font-medium">番号</th><th className="px-2 py-1.5 text-left font-medium">発注エリア</th><th className="px-2 py-1.5 text-left font-medium">町名</th><th className="px-2 py-1.5 text-right font-medium">世帯数</th><th className="px-3 py-1.5 text-right font-medium">部数</th></tr></thead>
                    <tbody>
                      {vAreas.map((a) => (
                        <tr key={a.id} className="border-t border-line">
                          <td className="px-3 py-1 tnum">{a.code ?? ""}</td>
                          <td className="px-2 py-1">{a.name}</td>
                          <td className="px-2 py-1 text-ink-3">{a.towns.join("・")}</td>
                          <td className="px-2 py-1 text-right tnum">{a.households?.toLocaleString("ja-JP") ?? ""}</td>
                          <td className="px-3 py-1 text-right"><input name={`va_${a.id}`} defaultValue={copiesOf.get(a.id) ?? ""} inputMode="numeric" className="field h-7 w-24 py-0 text-right text-xs" aria-label={`${a.name}の部数`} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
          <label className="block">
            <span className="label">区域表にないエリアの部数 (1 行「エリアの名前, 部数」。例: 合志市須屋, 3000)</span>
            <textarea name="freeAreas" rows={3} defaultValue={free.map((a) => `${a.name}, ${a.copies}`).join("\n")} className="field min-h-[72px] text-xs" />
          </label>
          <label className="block"><span className="label">メモ</span><input name="note" defaultValue={line?.note ?? ""} maxLength={300} className="field" /></label>
          {!locked && <Button type="submit">{line ? "変更を保存" : "追加する"}</Button>}
        </form>
        {line && !locked && (
          <form action={deletePlanLine} className="mt-4 border-t border-line pt-4">
            <input type="hidden" name="fy" value={fy} />
            <input type="hidden" name="id" value={line.id} />
            <input type="hidden" name="returnTo" value={back} />
            <ConfirmSubmit message="この計画の行を削除しますか？" className="h-9 rounded-lg px-3 text-sm text-critical hover:bg-critical-soft">この行を削除</ConfirmSubmit>
          </form>
        )}
      </Card>
    </div>
  );
}
