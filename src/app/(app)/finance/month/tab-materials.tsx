import Link from "@/components/ui/Link";
import type { Database, StoreId, User } from "@/lib/db/types";
import { canEditMaterialSheet, canManageFinance } from "@/lib/auth/permissions";
import { blockTotals, materialBlocks, materialItems, materialItemsText, type MaterialLine } from "@/lib/accountant/material-sheet";
import { canViewMgmt } from "@/lib/mgmt/access";
import { removeMaterialOther, saveMaterialItems, saveMaterialTatami } from "@/lib/actions/material-sheet";
import { fmtMonth } from "@/lib/format";
import { MaterialOtherForm } from "@/components/finance/MaterialOtherForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Button, Card, CardHeader, Field, Input, LinkButton, Note, Table, Td, Th, Tr } from "@/components/ui";

const money = (v: number) => `¥${v.toLocaleString("ja-JP", { maximumFractionDigits: 2 })}`;

/** 月次の資料「材料移動」: 店舗ごとの 襖材料・その他・内部受注・畳原価 と、その他の入力 */
export function MaterialsTab({ db, user, month, inScope, here, xlsx, csv }: { db: Database; user: User; month: string; inScope: (id: StoreId) => boolean; here: string; xlsx: string; csv: string }) {
  const blocks = materialBlocks(db, month, inScope);
  const items = materialItems(db.settings);
  const choices = items.map((x) => ({ name: x.name, price: x.price }));
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const mgmt = canViewMgmt(user);
  const section = (label: string, lines: MaterialLine[], total: number, editable: boolean) => (
    <div>
      <h3 className="mb-1 flex items-baseline gap-2 text-xs font-semibold text-ink-2">{label}<span className="ml-auto tnum">合計 {money(total)}</span></h3>
      <Table minWidth="min-w-[420px]">
        <thead><tr><Th>日付</Th><Th>品目</Th><Th align="right">数量</Th><Th align="right">単価</Th><Th align="right">合計</Th><Th>備考</Th></tr></thead>
        <tbody>
          {lines.length === 0 && <Tr><Td colSpan={6} className="text-center text-xs text-ink-3">この月の記録はありません</Td></Tr>}
          {lines.map((x, i) => (
            <Tr key={x.otherId ?? `${x.date}-${i}`}>
              <Td className="text-xs tnum">{`${Number(x.date.slice(5, 7))}/${Number(x.date.slice(8, 10))}`}</Td>
              <Td className="text-xs">{x.href && mgmt ? <Link href={x.href} className="hover:text-accent">{x.name}</Link> : x.name}</Td>
              <Td align="right" className="text-xs tnum">{x.qty ?? ""}</Td>
              <Td align="right" className="text-xs tnum">{x.unitPrice?.toLocaleString("ja-JP", { maximumFractionDigits: 4 }) ?? ""}</Td>
              <Td align="right" className="text-xs tnum">{money(x.amount)}</Td>
              <Td className="text-xs text-ink-2">
                {x.note}
                {editable && x.otherId && (
                  <form action={removeMaterialOther} className="inline">
                    <input type="hidden" name="month" value={month} />
                    <input type="hidden" name="id" value={x.otherId} />
                    <input type="hidden" name="returnTo" value={here} />
                    <button type="submit" className="ml-2 text-critical hover:underline" aria-label={`${x.name} を削除`}>削除</button>
                  </form>
                )}
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <LinkButton href={xlsx} size="sm" download>材料移動 Excel</LinkButton>
        <LinkButton href={csv} variant="secondary" size="sm" download>CSV</LinkButton>
        {mgmt && <LinkButton href={`/management?tab=stock&month=${month}`} variant="secondary" size="sm">店舗間の材料移動を登録する</LinkButton>}
        {mgmt && <LinkButton href="/management?tab=sales" variant="secondary" size="sm">内部受注 (売上配分)</LinkButton>}
      </div>
      <Note>
        {fmtMonth(month)} の材料移動の表です (お使いの「材料移動」と同じ並び)。襖材料とその他の材料は管理会計に登録した店舗間の材料移動から、内部受注は売上配分から、畳原価は管理会計の畳の材料費から自動で入ります。手で入れるのは、ほかの店舗が仕入れた材料をこの店舗で使ったもの (「その他に入力する」。この資料のための入力で、管理会計の損益には数えません) と、内部受注 (売上配分に登録) だけです。消耗品・販促品などは入れません。
      </Note>
      {blocks.map((b) => {
        const t = blockTotals(b);
        const edit = canEditMaterialSheet(user, b.store.id);
        return (
          <Card key={b.store.id}>
            <CardHeader title={b.title} />
            <div className="space-y-4" data-testid={`material-block-${b.store.id}`}>
              <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-3">
                {section("襖材料 (税別)", b.fusuma, t.fusuma, false)}
                {section("その他 (税別)", b.other, t.other, edit)}
                {section("内部受注 (税別)", b.internal, t.internal, false)}
              </div>
              {edit && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-xs text-accent">その他に入力する</summary>
                  <div className="mt-2"><MaterialOtherForm key={b.other.length} month={month} storeId={b.store.id} items={choices} from={`${month}-01`} to={`${month}-${String(last).padStart(2, "0")}`} returnTo={here} /></div>
                </details>
              )}
              <div className="flex flex-wrap items-end gap-3 border-t border-line pt-3 text-sm">
                <span>畳原価 <b className="tnum">{money(b.tatami.value)}</b></span>
                <span className="text-xs text-ink-3">{b.tatami.manual !== undefined ? `手で入れた額 (自動の計算は ${money(b.tatami.auto)})` : "管理会計の畳の材料費から自動"}</span>
                {edit && (
                  <form action={saveMaterialTatami} className="flex items-end gap-2">
                    <NoEnterSubmit />
                    <input type="hidden" name="month" value={month} />
                    <input type="hidden" name="storeId" value={b.store.id} />
                    <input type="hidden" name="returnTo" value={here} />
                    <Field label="手で入れる (空欄で自動)"><Input name="tatami" inputMode="numeric" defaultValue={b.tatami.manual ?? ""} className="w-32 text-right" /></Field>
                    <Button type="submit" size="sm" variant="secondary">保存</Button>
                  </form>
                )}
              </div>
            </div>
          </Card>
        );
      })}
      <Card>
        <CardHeader title={`品目と単価の一覧 (${items.length} 品目)`} description="その他に入力するときの単価の初期値になり、材料移動の表の右側にも出ます" />
        {items.length > 0 && (
          <Table minWidth="min-w-[560px]">
            <thead><tr><Th>欄</Th><Th>品目</Th><Th align="right">単価</Th><Th>備考</Th></tr></thead>
            <tbody>{items.map((x, i) => <Tr key={i}><Td className="text-xs">{x.section}</Td><Td>{x.name}</Td><Td align="right" className="tnum">{x.price}</Td><Td className="text-xs text-ink-2">{x.note}</Td></Tr>)}</tbody>
          </Table>
        )}
        {canManageFinance(user) && (
          <details className="mt-3 text-sm">
            <summary className="cursor-pointer text-xs text-accent">一覧を変更する</summary>
            <form action={saveMaterialItems} className="mt-2 space-y-2" data-testid="material-items-form">
              <NoEnterSubmit />
              <input type="hidden" name="month" value={month} />
              <input type="hidden" name="returnTo" value={here} />
              <Field label="1 行に 1 品目 (欄・品目・単価・備考)。お使いの表の右側の一覧を、欄の列からコピーして貼り付けられます"><textarea name="items" rows={12} defaultValue={materialItemsText(items)} className="field font-mono text-xs" /></Field>
              <Button type="submit" size="sm" variant="secondary">一覧を保存する</Button>
            </form>
          </details>
        )}
      </Card>
    </div>
  );
}
