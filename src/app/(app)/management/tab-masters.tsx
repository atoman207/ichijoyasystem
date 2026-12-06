import { fmtMonth, yen } from "@/lib/format";
import { MATERIAL_KIND_LABEL, SIZE_LABEL, costAt, unresolvedTatamiWords } from "@/lib/mgmt/costing";
import { itemCategories } from "@/lib/mgmt/categories";
import { DEFAULT_VALID_FROM } from "@/lib/mgmt/tatami-cost-sheet";
import { importMaterialsCsv, importTatamiCostSheet, saveBom, saveMaterial, saveTatamiCostDefaults, setMaterialCostAction } from "@/lib/actions/mgmt";
import { fixedCostsText, migratedFromOf, tatamiAliasesText, tatamiCostDefaults } from "@/lib/mgmt/tatami-auto";
import { salesFacts } from "@/lib/assistant/facts";
import { Button, Card, CardHeader, Field, Input, Note, Select, Table, Td, Th, Textarea, Tr } from "@/components/ui";
import { back, userNameOf, type Ctx } from "./parts";
import type { MaterialKind } from "@/lib/db/types";
import { MaterialCostTable, type DeletedMaterialRow, type MaterialCostRow } from "@/components/mgmt/MaterialCostTable";
import { isLiveMaterial } from "@/lib/mgmt/material-usable";
import { unpricedMaterials } from "@/lib/mgmt/cost-requests";
import { CostRequestsCard } from "./cost-requests-card";

export function MastersTab({ ctx }: { ctx: Ctx }) {
  const { db } = ctx;
  const b = back(ctx);
  const cats = itemCategories(db);
  const kindFilter = (ctx.sp.kind ?? "") as MaterialKind | "";
  const q = (ctx.sp.q ?? "").trim();
  const materials = db.materials
    .filter((m) => !m.deletedAt && (!kindFilter || m.kind === kindFilter) && (!q || m.name.includes(q) || m.code.includes(q)))
    .sort((a, b2) => a.kind.localeCompare(b2.kind) || a.name.localeCompare(b2.name, "ja"));
  const sel = ctx.sp.material ? db.materials.find((m) => m.id === ctx.sp.material) : undefined;
  const defaults = tatamiCostDefaults(db);
  const heris = db.materials.filter((m) => isLiveMaterial(m) && m.kind === "heri").sort((a, b2) => a.name.localeCompare(b2.name, "ja"));
  const dokos = db.materials.filter((m) => isLiveMaterial(m) && m.kind === "doko").sort((a, b2) => a.name.localeCompare(b2.name, "ja"));
  const since = new Date(Date.parse(`${ctx.today}T00:00:00Z`) - 120 * 86400000).toISOString().slice(0, 10);
  const facts = salesFacts(db).byId;
  const unresolved = unresolvedTatamiWords(db, since, 30, (id) => facts.get(id));
  const fromMonth = migratedFromOf(defaults);
  const nameOf = (id?: string) => (id ? db.materials.find((m) => m.id === id)?.name ?? "(削除された材料)" : "未設定");
  const boms = [...db.boms].sort((a, b2) => a.name.localeCompare(b2.name, "ja") || b2.validFrom.localeCompare(a.validFrom));
  const filterQs = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams({ tab: "masters" });
    const kind = extra.kind !== undefined ? extra.kind : kindFilter;
    const query = extra.q !== undefined ? extra.q : q;
    const material = extra.material !== undefined ? extra.material : ctx.sp.material;
    if (kind) p.set("kind", kind);
    if (query) p.set("q", query);
    if (material) p.set("material", material);
    return `/management?${p.toString()}`;
  };
  // 材料・単価一覧 (その場で単価を変える・削除・元に戻す。src/components/mgmt/MaterialCostTable.tsx)
  const costRows: MaterialCostRow[] = materials.map((m) => {
    const c = costAt(db, m.id, ctx.today);
    const next = db.materialCosts.filter((x) => x.materialId === m.id && x.validFrom > ctx.today).sort((a, b2) => a.validFrom.localeCompare(b2.validFrom))[0];
    return {
      id: m.id,
      code: m.code,
      supplierCode: m.supplierCode,
      name: m.name,
      kind: m.kind,
      kindLabel: MATERIAL_KIND_LABEL[m.kind],
      category: cats.find((x) => x.id === m.itemCategory)?.name,
      spec: [m.spec, m.thickness ? `${m.thickness}mm` : "", m.size ? (SIZE_LABEL[m.size] ?? m.size) : ""].filter(Boolean).join(" "),
      active: m.active,
      unitCost: c?.unitCost,
      costKind: c?.kind,
      validFrom: c?.validFrom,
      ...(next ? { upcoming: { unitCost: next.unitCost, validFrom: next.validFrom } } : {}),
      detailHref: filterQs({ material: m.id }) + "#material",
    };
  });
  const deletedRows: DeletedMaterialRow[] = db.materials
    .filter((m) => m.deletedAt)
    .sort((a, b2) => (b2.deletedAt ?? "").localeCompare(a.deletedAt ?? ""))
    .map((m) => ({ id: m.id, name: m.name, kindLabel: MATERIAL_KIND_LABEL[m.kind], deletedAt: (m.deletedAt ?? "").slice(0, 10), deletedBy: userNameOf(db, m.deletedBy) }));
  const unpricedCount = unpricedMaterials(db).length;
  return (
    <div className="space-y-4">
      <CostRequestsCard db={db} canEdit={ctx.canEdit} back="/management?tab=masters" today={ctx.today} unpricedCount={unpricedCount} />
      <Note>
        材料ごとの原価単価を一覧で管理します。単価を変えるときは「適用開始日」を付けて新しい行を登録します (前の単価は履歴に残ります)。すでに登録した受注・売上の原価 (当時の単価の写し) は変わりません。新しい受注から新しい単価が使われます。畳表 (い草) は仕入相場で変わるため「仮原価」で登録します。副資材 (1 枚 100 円) は設定タブで変えます。原価のデータは社外秘のため、リポジトリには入れず、ここで登録・取込します。
      </Note>
      <Card>
        <CardHeader title={`材料・単価一覧 (${materials.length} / ${db.materials.filter((m) => !m.deletedAt).length} 件)`} description="単価は「編集」でその場で変えて保存できます (まとめて直すときは「まとめて編集」)。単価の履歴・材料の情報は「詳細」から。品目の追加は下の「材料を追加」からできます。" />
        <form className="mb-3 flex flex-wrap items-end gap-2" method="get" action="/management">
          <input type="hidden" name="tab" value="masters" />
          <Field label="種類">
            <Select name="kind" defaultValue={kindFilter}>
              <option value="">すべて</option>
              {Object.entries(MATERIAL_KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <Field label="名前・コード"><Input name="q" defaultValue={q} placeholder="きずな・HERI など" /></Field>
          <Button type="submit" size="sm" variant="secondary">絞り込み</Button>
        </form>
        <MaterialCostTable rows={costRows} deleted={deletedRows} today={ctx.today} canEdit={ctx.canEdit} />
      </Card>

      {sel && (
        <Card id="material">
          <CardHeader title={`${sel.name} の単価の履歴`} description="新しい単価を登録しても、過去の日付の原価計算と確定済みの使用実績は当時の単価のままです。" />
          <ul className="mb-3 space-y-1 text-sm">
            {db.materialCosts.filter((c) => c.materialId === sel.id).sort((a, b2) => b2.validFrom.localeCompare(a.validFrom)).map((c) => (
              <li key={c.id}>
                {c.validFrom}〜{c.validTo ?? ""} {yen(c.unitCost)} ({c.kind === "provisional" ? "仮原価" : "原価単価"}) · {c.createdAt.slice(0, 10)} {userNameOf(db, c.createdBy)}{c.note ? ` · ${c.note}` : ""}
              </li>
            ))}
            {!db.materialCosts.some((c) => c.materialId === sel.id) && <li className="text-ink-2">まだ単価がありません。</li>}
          </ul>
          {ctx.canEdit && !sel.deletedAt && (
            <form action={setMaterialCostAction} className="flex flex-wrap items-end gap-2">
              {b}
              <input type="hidden" name="materialId" value={sel.id} />
              <Field label="単価 (円・税抜)" required><Input name="unitCost" inputMode="decimal" required className="w-28" /></Field>
              <Field label="種類">
                <Select name="kind" defaultValue={sel.kind === "omote" ? "provisional" : "standard"}>
                  <option value="provisional">仮原価</option>
                  <option value="standard">原価単価</option>
                </Select>
              </Field>
              <Field label="適用開始日" required><Input type="date" name="validFrom" defaultValue={ctx.today} required /></Field>
              <Field label="メモ"><Input name="note" placeholder="例: 2026-11 仕入値上げ" /></Field>
              <Button type="submit" size="sm">単価を登録</Button>
            </form>
          )}
        </Card>
      )}

      {ctx.canEdit && (
        <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
          <Card>
            <CardHeader title={sel ? `材料を編集: ${sel.name}` : "材料を追加"} description="一覧にない品目を追加するとき。コードは再取込で同じ材料に当てる目印です。" />
            <form action={saveMaterial} className="grid grid-cols-2 gap-2">
              {b}
              {sel && <input type="hidden" name="id" value={sel.id} />}
              <Field label="コード" required><Input name="code" defaultValue={sel?.code} required /></Field>
              <Field label="名前" required><Input name="name" defaultValue={sel?.name} required /></Field>
              <Field label="種類" required>
                <Select name="kind" defaultValue={sel?.kind ?? "omote"}>
                  {Object.entries(MATERIAL_KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
              </Field>
              <Field label="品目" required>
                <Select name="itemCategory" defaultValue={sel?.itemCategory ?? "tatami"}>
                  {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              </Field>
              <Field label="単位"><Input name="unit" defaultValue={sel?.unit ?? "枚"} /></Field>
              <Field label="仕様"><Input name="spec" defaultValue={sel?.spec} /></Field>
              <Field label="厚み (mm・畳床)"><Input name="thickness" defaultValue={sel?.thickness ? String(sel.thickness) : ""} /></Field>
              <Field label="規格 (畳床)">
                <Select name="size" defaultValue={sel?.size ?? ""}>
                  <option value="">-</option>
                  {Object.entries(SIZE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
              </Field>
              <Field label="仕入先の品番 (請求書の照合)"><Input name="supplierCode" defaultValue={sel?.supplierCode} /></Field>
              <Field label="状態">
                <Select name="active" defaultValue={sel && !sel.active ? "0" : "1"}>
                  <option value="1">使う</option>
                  <option value="0">使わない</option>
                </Select>
              </Field>
              <div className="col-span-2"><Button type="submit" size="sm">保存</Button></div>
            </form>
          </Card>
          {ctx.canAdmin && (
          <Card>
            <CardHeader title="新原本の単価表を取り込む" description="売上台帳 .xlsx のシート「新原本」右上の畳材料原価単価表。適用開始日より前の受注・確定済みの原価には影響しません。" />
            <form action={importTatamiCostSheet} className="space-y-2">
              {b}
              <Field label="売上台帳 (.xlsx)" required><Input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required /></Field>
              <Field label="適用開始日" required><Input type="date" name="validFrom" defaultValue={DEFAULT_VALID_FROM} required /></Field>
              <Button type="submit" size="sm">単価表を取り込む</Button>
            </form>
            <div className="mt-4 border-t border-line pt-3">
              <CardHeader title="材料と単価の一括取込 (CSV)" description="1 行 = コード,名前,種類,単位,品目,単価,単価の種類,適用開始日,厚み,規格,仕入先の品番 (UTF-8)。種類: omote・chem_omote・heri・doko・sub・cloth・paper・other / 単価の種類: provisional (仮原価)・standard" />
              <form action={importMaterialsCsv} className="space-y-2">
                {b}
                <Input type="file" name="file" accept=".csv,text/csv" />
                <Textarea name="csv" rows={4} placeholder="または貼り付け: DOKO-55G,畳床 55mm 五八,doko,枚,tatami,4000,standard,2026-07-01,55,gohachi," />
                <Button type="submit" size="sm">CSV を取り込む</Button>
              </form>
            </div>
          </Card>
          )}
        </div>
      )}

      <Card id="tatami-defaults">
        <CardHeader
          title="畳の材料原価の自動計算"
          description="受注の見積の明細 (「畳表替え / 銘柄」「畳縁 / 銘柄」「畳新調 / 銘柄＋床」など) の銘柄を上の材料の名前で照合し、表替え = 畳表 + 畳縁 + 副資材・裏返し = 畳縁 + 副資材・新調 = 畳表 + 畳縁 + 畳床 + 副資材 (半畳は畳表・畳床が 0.5 枚分、縁無は畳縁なし、マイトスタットは行の数量) で計算します。材料構成 (BOM) の登録は要りません (登録した BOM は優先します)。明細の銘柄が一覧にないときは要確認になるので、その材料を上の「材料を追加」で登録してください。"
        />
        <p className="text-sm">
          売上台帳・販売管理ソフトから移行した受注: <b>{fmtMonth(fromMonth)}</b>の売上から明細で自動計算 (それより前の月は移行した畳原価のまま)
          {defaults.fixed?.length ? <span> / 決まった原価: {defaults.fixed.length} 件</span> : null}
        </p>
        <p className="mt-1 text-xs text-ink-2">移行した明細は 1 行に 1 つの言葉なので、床の言葉のある明細 (「やすらぎ ワラ床」) は新調、床だけの明細 (「建材床」「古床処分」など) がある受注は畳の明細をすべて新調、「裏返し」は裏返し、「畳縁」は縁 (銘柄がなければ既定の縁)、「防虫加工」はマイトスタットとして数えます。</p>
        <p className="text-sm">
          既定の縁: <b>{nameOf(defaults.heriId)}</b> / 既定の畳床: <b>{nameOf(defaults.dokoId)}</b>
          {defaults.at ? <span className="text-xs text-ink-2"> ({userNameOf(db, defaults.by)}・{defaults.at.slice(0, 10)})</span> : null}
        </p>
        <p className="mt-1 text-xs text-ink-2">明細に縁の銘柄がない畳・仕様 (床の種類・厚み・寸法) が分からない新調に使い、受注の原価には「既定の仕様」(暫定) と表示します。未設定なら要確認になります。</p>
        {ctx.canEdit && (
          <form action={saveTatamiCostDefaults} className="mt-3 grid grid-cols-1 gap-2 @3xl:grid-cols-3">
            {b}
            <Field label="既定の縁">
              <Select name="heriId" defaultValue={defaults.heriId ?? ""}>
                <option value="">未設定 (要確認にする)</option>
                {heris.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </Select>
            </Field>
            <Field label="既定の畳床">
              <Select name="dokoId" defaultValue={defaults.dokoId ?? ""}>
                <option value="">未設定 (要確認にする)</option>
                {dokos.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </Select>
            </Field>
            <Field
              label="読み替え (1 行に「明細の言葉 = 材料の名前」)"
              hint="見積の明細の書き方が材料の名前と違うとき (例: 「コンフォート102 = コン10.50」「麻葉 = 麻ノ葉」)。寸法違いの畳表は寸法を外した名前でも書けます。畳床の種類の書き方 (例: 「建材 = 3型」) も書けます。"
              className="@3xl:col-span-3"
            >
              <Textarea name="aliases" rows={5} defaultValue={tatamiAliasesText(defaults.aliases)} placeholder={"コンフォート102 = コン10.50\n倉四季 = 暮四季"} />
            </Field>
            <Field
              label="決まった原価 (1 行に「品名の言葉 = 1 つあたりの原価 (円・税抜)」)"
              hint="ミニ畳の体験など、材料ではなく 1 つあたりの原価で数えるもの。品名にその言葉がある明細を 数量 × 原価 で畳の材料費にします (新システムの受注と、下の月からの移行した受注)。"
              className="@3xl:col-span-2"
            >
              <Textarea name="fixed" rows={3} defaultValue={fixedCostsText(defaults.fixed)} placeholder={"ミニ畳 = 1 つあたりの原価\nコースター = 1 つあたりの原価"} />
            </Field>
            <Field label="移行した受注を自動計算にする月" hint="この月の売上から、移行した畳原価の代わりに明細で計算します。">
              <Input type="month" name="migratedFrom" defaultValue={fromMonth} />
            </Field>
            <div><Button type="submit" size="sm">保存</Button></div>
          </form>
        )}
        {!ctx.canEdit && defaults.aliases?.length ? <p className="mt-2 text-xs text-ink-2">読み替え: {defaults.aliases.map((a) => `${a.from} = ${a.to}`).join(" / ")}</p> : null}
        <div className="mt-4">
          <p className="text-sm font-medium">明細の書き方で材料が決まらなかったもの (売上日が {since} 以降・まだ売上になっていない受注。移行した受注は{fmtMonth(fromMonth)}の売上から)</p>
          {unresolved.length ? (
            <Table minWidth="min-w-[640px]">
              <thead>
                <tr>
                  <Th>明細</Th>
                  <Th>決まらない材料</Th>
                  <Th>件数</Th>
                  <Th>受注</Th>
                </tr>
              </thead>
              <tbody>
                {unresolved.map((w) => (
                  <Tr key={`${w.part}:${w.label}`}>
                    <Td className="text-xs">{w.label}</Td>
                    <Td className="text-xs">{w.part}</Td>
                    <Td className="text-xs">{w.count}</Td>
                    <Td className="text-xs">
                      {w.orders.map((o, i) => (
                        <span key={o.id}>
                          {i ? "・" : ""}
                          <a className="text-accent underline" href={`/management?tab=cost&order=${o.id}`}>{o.number}</a>
                        </span>
                      ))}
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          ) : (
            <p className="mt-1 text-xs text-ink-2">ありません。</p>
          )}
          <p className="mt-1 text-xs text-ink-2">材料がマスタにないときは「材料を追加」で単価と一緒に登録し、書き方が違うだけなら上の「読み替え」に書いてください。受注ごとに材料を選ぶときは受注番号から。</p>
        </div>
      </Card>

      <Card>
        <CardHeader title={`材料構成 (BOM・${boms.length} 件)`} description="(なくても計算できます。決まった組み合わせの商品だけ) 商品 1 単位 (畳 1 枚) あたりの材料と使用量。半畳は材料ごとの係数 (例: 畳表 0.5・畳床 0.5・副資材 1)。畳床は種類だけを決めておき (doko)、受注ごとに品名・製造の予定 (床・サイズ) から自動で選びます。決まらないときに使う既定の畳床を行の 3 つ目に書けます" />
        <Table minWidth="min-w-[760px]">
          <thead>
            <tr>
              <Th>名前</Th>
              <Th>対象</Th>
              <Th>材料 × 使用量</Th>
              <Th>適用</Th>
            </tr>
          </thead>
          <tbody>
            {boms.map((x) => (
              <Tr key={x.id}>
                <Td>{x.name}</Td>
                <Td className="text-xs">{x.productId ? `商品: ${db.products.find((p) => p.id === x.productId)?.name ?? x.productId}` : `品名に「${x.matchName}」`}</Td>
                <Td className="text-xs">{x.lines.map((l) => `${l.materialId ? db.materials.find((m) => m.id === l.materialId)?.name : `${MATERIAL_KIND_LABEL[l.materialKind]} (仕様で選ぶ${l.defaultMaterialId ? `・既定 ${db.materials.find((m) => m.id === l.defaultMaterialId)?.name ?? "?"}` : ""})`} × ${l.qty}`).join(" / ")}</Td>
                <Td className="text-xs">{x.validFrom}〜{x.validTo ?? ""}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {ctx.canAdmin && (
          <form action={saveBom} className="mt-3 grid grid-cols-1 gap-2 @3xl:grid-cols-2">
            {b}
            <Field label="名前" required><Input name="name" required placeholder="例: 表替え 上級 (1 枚)" /></Field>
            <Field label="商品マスタの商品">
              <Select name="productId" defaultValue="">
                <option value="">-</option>
                {db.products.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}{p.grade ? ` ${p.grade}` : ""}{p.sizeLabel ? ` ${p.sizeLabel}` : ""}</option>)}
              </Select>
            </Field>
            <Field label="または品名に含まれる言葉 (移行データの明細)"><Input name="matchName" placeholder="例: 畳 上級" /></Field>
            <Field label="適用開始日"><Input type="date" name="validFrom" defaultValue={ctx.today} /></Field>
            <Field label="材料の行 (1 行に「材料コード または 種類, 使用量」。畳床など種類だけの行は「, 既定の材料コード」を足せる)" hint="既定の材料は、品名・製造の予定から仕様を判定できないときに使います (例: doko, 1, DOKO-KENZAI-55)" className="@3xl:col-span-2">
              <Textarea name="lines" rows={4} required placeholder={"OMOTE-A, 1\nHERI-KON, 1\ndoko, 1, DOKO-KENZAI-55\nsub, 1"} />
            </Field>
            <div><Button type="submit" size="sm">保存 (新しい版)</Button></div>
          </form>
        )}
      </Card>
    </div>
  );
}
