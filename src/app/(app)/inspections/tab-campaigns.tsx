import Link from "@/components/ui/Link";
import { canManageInspectionCampaigns, canManageInspectionStore, canSeeAllStores } from "@/lib/auth/permissions";
import { createInspectionTargets, removeInspectionCampaign, saveInspectionCampaign } from "@/lib/actions/inspections";
import { periodText, type InspectionCampaign } from "@/lib/inspections/model";
import { planTargets } from "@/lib/inspections/targets";
import { InspectionImportForm } from "@/components/inspections/InspectionImportForm";
import { Badge, Button, Card, CardHeader, Field, Input, LinkButton, Note, Select, Table, Td, Textarea, Th, Tr } from "@/components/ui";
import { ymd, type Ctx } from "./parts";

const SKIP_LABEL: Record<string, string> = {
  newerSale: "施工時期より後にも施工 (次の回で)",
  corporate: "法人のお客様",
  placeholder: "予定表から仮に登録したお客様",
  tradeStopped: "取引停止",
  otherStore: "回の店舗の外",
  noPhone: "電話番号なし",
  already: "この回の一覧に入っている",
  otherCampaign: "ほかの回に入っている (除いた)",
};

function CampaignForm({ c, ctx }: { c?: InspectionCampaign; ctx: Ctx }) {
  const stores = ctx.db.stores.filter((s) => s.kind === "store");
  return (
    <form action={saveInspectionCampaign} className="space-y-3" data-testid="inspection-campaign-form">
      {c && <input type="hidden" name="id" value={c.id} />}
      <Field label="回の名前" required>
        <Input name="name" defaultValue={c?.name ?? ""} required maxLength={80} placeholder="例: 2027年 春の点検" />
      </Field>
      <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
        <Field label="対象の施工時期 (始め)" required hint="お客様の最新の売上日がこの範囲の方が対象">
          <Input type="date" name="salesFrom" defaultValue={c?.salesFrom ?? ""} required />
        </Field>
        <Field label="対象の施工時期 (終わり)" required>
          <Input type="date" name="salesTo" defaultValue={c?.salesTo ?? ""} required />
        </Field>
        <Field label="電話をかける期間 (始め)">
          <Input type="date" name="callFrom" defaultValue={c?.callFrom ?? ""} />
        </Field>
        <Field label="電話をかける期間 (終わり)">
          <Input type="date" name="callTo" defaultValue={c?.callTo ?? ""} />
        </Field>
      </div>
      <fieldset>
        <legend className="label">店舗 (何も選ばなければすべての店舗)</legend>
        <div className="flex flex-wrap gap-3 text-sm">
          {stores.map((s) => (
            <label key={s.id} className="inline-flex items-center gap-1.5">
              <input type="checkbox" name="storeIds" value={s.id} defaultChecked={c?.storeIds.includes(s.id)} className="h-4 w-4" />
              {s.shortName ?? s.name}
            </label>
          ))}
        </div>
      </fieldset>
      <Field label="メモ (目標の件数・進め方など)">
        <Textarea name="note" defaultValue={c?.note ?? ""} maxLength={1000} />
      </Field>
      {c && (
        <Field label="状態">
          <Select name="status" defaultValue={c.status} className="w-auto">
            <option value="open">進行中</option>
            <option value="closed">終了</option>
          </Select>
        </Field>
      )}
      <Button type="submit">{c ? "回を保存する" : "回を登録する"}</Button>
    </form>
  );
}

/** 回 (点検のご案内の期間) と対象の一覧の作成・以前のリストの取込 */
export function CampaignsTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, scope } = ctx;
  const admin = canManageInspectionCampaigns(user);
  const c = scope.campaign;
  const isNew = sp.edit === "new" || !c;
  const exclude = sp.exclude === "1";
  const plan = c && !isNew ? planTargets(db, c, { excludeOtherCampaigns: exclude, campaignNames: new Map(scope.campaigns.map((x) => [x.id, x.name])) }) : undefined;
  const mine = plan ? plan.candidates.filter((x) => canManageInspectionStore(user, x.storeId)) : [];
  const byStore = new Map<string, number>();
  for (const x of mine) byStore.set(x.storeId, (byStore.get(x.storeId) ?? 0) + 1);
  const callsOf = (id: string) => db.inspectionCalls.filter((x) => x.campaignId === id);
  const manageStores = (c?.storeIds.length ? c.storeIds : db.stores.filter((s) => s.kind === "store").map((s) => s.id)).filter((s) => canManageInspectionStore(user, s));
  const importStores = canSeeAllStores(user) ? db.stores.filter((s) => s.kind === "store") : db.stores.filter((s) => s.id === user.storeId);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="点検の回"
          description="回ごとに、対象の施工時期 (お客様の最新の売上日) と電話をかける期間を決めます。過去の点検リストの「2020.1.1〜2021.10.31 の施工」と同じ考え方です。"
          action={admin && c ? <LinkButton href={ctx.href({ tab: "campaigns", edit: "new" })} size="sm" variant="secondary">新しい回を登録</LinkButton> : undefined}
        />
        {scope.campaigns.length === 0 ? (
          <Note>まだ回がありません。</Note>
        ) : (
          <Table minWidth="min-w-[640px]">
            <thead>
              <tr>
                <Th>回</Th>
                <Th>施工時期</Th>
                <Th>電話の期間</Th>
                <Th align="right">対象</Th>
                <Th>状態</Th>
              </tr>
            </thead>
            <tbody>
              {scope.campaigns.map((x) => (
                <Tr key={x.id}>
                  <Td>
                    <Link href={ctx.href({ tab: "campaigns", campaign: x.id })} className={x.id === c?.id ? "font-semibold text-accent-ink" : "text-accent hover:underline"}>
                      {x.name}
                    </Link>
                  </Td>
                  <Td>{periodText(x.salesFrom, x.salesTo)}</Td>
                  <Td>{periodText(x.callFrom, x.callTo) || "-"}</Td>
                  <Td align="right">{callsOf(x.id).length}</Td>
                  <Td>{x.status === "closed" ? <Badge>終了</Badge> : <Badge tone="good">進行中</Badge>}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {admin && (
        <Card>
          <CardHeader title={isNew ? "新しい回を登録" : `「${c!.name}」を変更`} />
          <CampaignForm c={isNew ? undefined : c} ctx={ctx} />
          {!isNew && c && callsOf(c.id).every((x) => !x.attempts.length && !x.eventId && !x.inquiryId && !x.orderId) && (
            <form action={removeInspectionCampaign} className="mt-3 border-t border-line pt-3">
              <input type="hidden" name="id" value={c.id} />
              <Button type="submit" size="sm" variant="danger">
                この回を削除する{callsOf(c.id).length ? ` (まだかけていない対象 ${callsOf(c.id).length} 件も)` : ""}
              </Button>
            </form>
          )}
        </Card>
      )}

      {c && !isNew && manageStores.length > 0 && c.status === "open" && (
        <Card id="targets">
          <CardHeader
            title="対象の一覧を作る"
            description={`個人のお客様で、最新の売上日が ${periodText(c.salesFrom, c.salesTo)} の方 (移行した売上を含む)。電話番号がない・取引停止・法人のお客様は除きます。店舗 = 最新の売上の店舗。${canSeeAllStores(user) ? "" : "作るのは自店舗の分だけです。"}`}
          />
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <Link href={ctx.href({ tab: "campaigns", exclude: exclude ? undefined : "1" })} className={`rounded-full px-3 py-1.5 ${exclude ? "bg-info-soft font-semibold text-info-ink" : "border border-line bg-panel text-ink-2"}`}>
              {exclude ? "✓ " : ""}ほかの回に入っているお客様を除く
            </Link>
          </div>
          <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
            <div>
              <p className="text-sm">
                作る対象: <strong className="tnum text-lg">{mine.length}</strong> 件
              </p>
              <ul className="mt-1 text-xs text-ink-2">
                {[...byStore].map(([s, n]) => (
                  <li key={s}>
                    {ctx.storeName(s)}: {n} 件
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <p className="text-xs font-semibold text-ink-2">対象にしなかったお客様</p>
              <ul className="mt-1 text-xs text-ink-3">
                {Object.entries(plan!.skipped)
                  .filter(([, n]) => n > 0)
                  .map(([k, n]) => (
                    <li key={k}>
                      {SKIP_LABEL[k] ?? k}: {n} 件
                    </li>
                  ))}
              </ul>
            </div>
          </div>
          {mine.length > 0 && (
            <>
              <details className="mt-3">
                <summary className="cursor-pointer text-xs text-accent">対象の先頭 20 件を見る</summary>
                <Table minWidth="min-w-[640px]">
                  <thead>
                    <tr>
                      <Th>店舗</Th>
                      <Th>得意先名</Th>
                      <Th>住所</Th>
                      <Th>最新売上</Th>
                      <Th>電話</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {mine.slice(0, 20).map((x) => (
                      <Tr key={x.customerId}>
                        <Td>{ctx.storeName(x.storeId)}</Td>
                        <Td>{x.name}</Td>
                        <Td>{x.address ?? ""}</Td>
                        <Td>{ymd(x.lastSaleDate)}</Td>
                        <Td>{x.phones.map((p) => p.number).join(" / ")}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </details>
              <form action={createInspectionTargets} className="mt-3">
                <input type="hidden" name="campaignId" value={c.id} />
                <input type="hidden" name="expected" value={mine.length} />
                {exclude && <input type="hidden" name="excludeOther" value="1" />}
                <Button type="submit">対象の一覧を作る ({mine.length} 件)</Button>
              </form>
            </>
          )}
        </Card>
      )}

      {c && !isNew && manageStores.length > 0 && c.status === "open" && (
        <Card>
          <CardHeader
            title="以前の点検リストを取り込む (Excel・CSV)"
            description="過去の点検リストと同じ形 (得意先名・住所・郵便番号・最新売上年月日・初回売上年月日・ＴＥＬ－ＮＯ・携帯電話。あれば 店舗・担当・かけた日・反応・備考) を読みます。お客様は電話番号か、お名前と住所で 1 人に決まるときだけ結び付けます。かけた日・反応・備考はメモに残します。"
          />
          <InspectionImportForm campaignId={c.id} stores={importStores.map((s) => ({ id: s.id, name: s.shortName ?? s.name }))} defaultStore={importStores.some((s) => s.id === user.storeId) ? user.storeId : importStores[0]?.id} chooseStore={canSeeAllStores(user)} />
        </Card>
      )}
    </div>
  );
}
