import Link from "next/link";
import { fmtDate, fmtMonth, yen } from "@/lib/format";
import { salesFacts } from "@/lib/assistant/facts";
import { autoUsage, costingLines, countedUsages, planUsage, MATERIAL_KIND_LABEL, STAGE_LABEL, SIZE_LABEL } from "@/lib/mgmt/costing";
import { productionNoteIndex, productionNotes } from "@/lib/mgmt/doko";
import { autoCostsOrder, findFixedCost, migratedFromOf, tatamiCostDefaults, tatamiSpecHint, usesLegacyTatamiCost } from "@/lib/mgmt/tatami-auto";
import { canRecordUsage } from "@/lib/mgmt/access";
import { recordOrderCost, saveLineCategories } from "@/lib/actions/mgmt";
import { categoryName, itemCategories, lineItemCategory, orderLineSource } from "@/lib/mgmt/categories";
import { Badge, Button, Card, CardHeader, Field, Input, Note, Select, Table, Td, Th, Tr } from "@/components/ui";
import { Money, PeriodForm, back, qs, type Ctx } from "./parts";
import { isLiveMaterial } from "@/lib/mgmt/material-usable";

export function CostTab({ ctx }: { ctx: Ctx }) {
  const { db } = ctx;
  const facts = salesFacts(db).byId;
  const visible = (id: string) => !ctx.storeIds || ctx.storeIds.includes(id);
  const orderParam = ctx.sp.order ? db.orders.find((o) => o.id === ctx.sp.order || o.number === ctx.sp.order) : undefined;
  const orders = db.orders.filter((o) => o.status !== "cancelled" && (o.salesDate ?? o.contractDate) >= ctx.from && (o.salesDate ?? o.contractDate) <= ctx.to && visible(o.storeId));
  const notes = productionNoteIndex(db);
  const defaults = tatamiCostDefaults(db);
  const fromMonth = migratedFromOf(defaults);
  const rows = orders
    .map((o) => {
      const used = countedUsages(db, o.id);
      const fact = facts.get(o.id);
      // 畳の売上のある受注と、決まった原価 (ミニ畳の体験など) の明細のある受注
      const tatami = (fact?.amounts.tatami ?? (o.category === "tatami" ? o.total : 0)) > 0 || Boolean(defaults.fixed?.length && fact?.items.some((i) => findFixedCost(defaults.fixed, i.product)));
      const legacy = !used.length && usesLegacyTatamiCost(defaults, o);
      // 原価の行がない受注は、材料構成・明細の銘柄から自動で計算した原価 (店舗別損益にもこの金額が入る)。
      // 移行した受注は「自動計算を始める月」から (それより前の月は移行した畳原価のまま)
      const auto = !used.length && !legacy && tatami && autoCostsOrder(defaults, o) ? autoUsage(db, o, fact, o.salesDate ?? ctx.today, notes.get(o.id) ?? "") : undefined;
      return { o, used, tatami, legacy, auto };
    })
    .filter((r) => r.tatami || r.used.length);
  const status = (r: (typeof rows)[number]) =>
    r.used.length
      ? r.used.some((u) => u.needsReview) ? "review" : r.used[0].stage
      : r.legacy
        ? "legacy"
        : r.auto?.usages.length
          ? r.auto.usages.some((u) => u.needsReview) || r.auto.unmatched.length ? "review" : "auto"
          : r.auto?.unmatched.length
            ? "review"
            : "none";
  const counts = { none: 0, review: 0, auto: 0, estimate: 0, planned: 0, actual: 0, legacy: 0 } as Record<string, number>;
  for (const r of rows) counts[status(r)]++;
  const filter = ctx.sp.status ?? "";
  const list = rows.filter((r) => !filter || status(r) === filter);
  const docoMaterials = db.materials.filter((m) => isLiveMaterial(m) && m.kind === "doko");

  return (
    <div className="space-y-4">
      <PeriodForm ctx={ctx} />
      <Note>
        材料原価 = 使用数量 × 売上計上日 (売上日) の単価。<strong>見積の明細から自動で計算</strong>し、売上計上日に施工店舗の材料費として店舗別損益・税理士に渡す材料移動の「畳原価」に入ります (「自動計算」。入力はいりません)。
        明細の銘柄 (「畳表替え / きずな」「畳縁 / マス菊」) を材料・単価のタブの材料の名前で照合します: 表替え = 畳表 + 畳縁 + 副資材、裏返し = 畳縁 + 副資材、新調 = 畳表 + 畳縁 + 畳床 + 副資材、マイトスタットの明細はその枚数。半畳は畳表・畳床が 0.5 枚分 (畳縁・副資材は 1 枚)、縁無は畳縁なし。畳縁の明細がある受注は、縁をその明細で数えます。
        <strong>畳床</strong> (新調) は品名・手書きの見積書のサイズ・畳製造予定で入れた畳の仕様から 種類・厚み・寸法 を読みます。畳縁・畳床が明細から決まらなければ「既定の縁・既定の畳床」(材料・単価のタブ) で計算して「既定の仕様」と表示し、畳表の銘柄がない明細は「要確認」(金額なし) にします。下の「原価を見る・登録」で材料を選び直せます。
        材料構成 (BOM) を登録した商品は材料構成で計算します。段階は 予想原価 → 使用予定 → 実績 で、受注ごとに一番進んだ段階だけを原価に数えます。月次確定した月の原価は確定のときの金額のまま変わりません。
        売上台帳・販売管理ソフトから移行した受注は、{fmtMonth(fromMonth)}の売上から明細 (「畳 きずな」「畳 畳縁」「畳 防虫加工」など) で同じように自動で計算します (床の言葉のある明細と、床だけの明細 (「建材床」「古床処分」など) のある受注の畳の明細は新調、「裏返し」は裏返し、「畳縁」は縁、「防虫加工」はマイトスタット)。それより前の月は移行した畳原価をそのまま使います。
        ミニ畳の体験など、1 つあたりの原価が決まっているものは、材料・単価のタブの「決まった原価」の言葉が品名にあれば 数量 × 原価 で数えます。
      </Note>
      <div className="flex flex-wrap gap-2 text-xs">
        {[["", `すべて (${rows.length})`], ["auto", `自動計算 (${counts.auto})`], ["none", `計算なし (${counts.none})`], ["review", `要確認 (${counts.review})`], ["estimate", `予想 (${counts.estimate})`], ["planned", `使用予定 (${counts.planned})`], ["actual", `実績 (${counts.actual})`], ["legacy", `移行の畳原価 (${counts.legacy})`]].map(([k, l]) => (
          <Link key={k} href={qs(ctx, { status: k || undefined })} className={`rounded-full border px-2.5 py-1 ${filter === k ? "border-accent bg-accent-soft" : "border-line"}`}>
            {l}
          </Link>
        ))}
      </div>
      {orderParam && <OrderCosting ctx={ctx} orderId={orderParam.id} docoIds={docoMaterials.map((m) => m.id)} />}
      <Table minWidth="min-w-[820px]">
        <thead>
          <tr>
            <Th>受注</Th>
            <Th>売上計上日</Th>
            <Th>店舗</Th>
            <Th align="right">売上 (税込)</Th>
            <Th>原価の段階</Th>
            <Th align="right">材料原価</Th>
            <Th />
          </tr>
        </thead>
        <tbody>
          {list.slice(0, 150).map((r) => {
            const st = status(r);
            const amount = r.used.length ? r.used.reduce((a, u) => a + (u.amount ?? 0), 0) : r.legacy ? Math.round(r.o.tatamiCost ?? 0) : r.auto?.usages.length ? r.auto.usages.reduce((a, u) => a + (u.amount ?? 0), 0) : null;
            return (
              <Tr key={r.o.id}>
                <Td>
                  <Link className="text-accent hover:underline" href={`/orders/${r.o.id}`}>{r.o.number}</Link>
                  <div className="text-xs text-ink-2">{r.o.title}</div>
                </Td>
                <Td>{r.o.salesDate ? fmtDate(r.o.salesDate) : "未完了"}</Td>
                <Td>{db.stores.find((s) => s.id === r.o.storeId)?.shortName}</Td>
                <Td align="right">{yen(r.o.total)}</Td>
                <Td>
                  {st === "review" ? <Badge tone="warn">要確認</Badge> : st === "none" ? <Badge tone="neutral">計算なし</Badge> : st === "legacy" ? <Badge tone="info">移行の畳原価</Badge> : st === "auto" ? <Badge tone="info">自動計算{r.auto?.usages.some((u) => u.assumed) ? " (既定の仕様)" : ""}</Badge> : <Badge tone={st === "actual" ? "good" : "info"}>{STAGE_LABEL[st as "actual"]}</Badge>}
                </Td>
                <Td align="right"><Money v={amount} /></Td>
                <Td>
                  <Link className="text-xs text-accent hover:underline" href={qs(ctx, { order: r.o.id }) + "#costing"}>原価を見る・登録</Link>
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      {list.length > 150 && <p className="text-xs text-ink-2">先頭の 150 件を表示しています。</p>}
    </div>
  );
}

function OrderCosting({ ctx, orderId, docoIds }: { ctx: Ctx; orderId: string; docoIds: string[] }) {
  const { db } = ctx;
  const o = db.orders.find((x) => x.id === orderId)!;
  if (ctx.storeIds && !ctx.storeIds.includes(o.storeId)) return <Note tone="warn">この受注は見られません。</Note>;
  const fact = salesFacts(db).byId.get(o.id);
  const lines = costingLines(db, o, fact);
  const date = o.salesDate ?? ctx.today;
  const docos = db.materials.filter((m) => docoIds.includes(m.id));
  const hint = [productionNotes(db, o.id), tatamiSpecHint(db, o)].filter(Boolean).join(" / ");
  const plan = planUsage(db, lines, date, {}, { hintText: hint });
  const choices = (u: (typeof plan.usages)[number]) => {
    const part = u.lineKey.slice(u.lineKey.lastIndexOf(":") + 1);
    if (part === "omote") return db.materials.filter((m) => isLiveMaterial(m) && (m.kind === "omote" || m.kind === "chem_omote"));
    if (part === "heri") return db.materials.filter((m) => isLiveMaterial(m) && m.kind === "heri");
    if (part === "doko") return docos;
    // 材料構成の畳床の行 (行番号のキー): 仕様が決まっていない・推定した行だけ選ぶ
    if (u.materialKind === "doko" && (u.needsReview || u.spec?.inferred)) return docos;
    return [];
  };
  const all = db.materialUsages.filter((u) => u.orderId === o.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const counted = new Set(countedUsages(db, o.id).map((u) => u.id));
  const editable = canRecordUsage(ctx.user, o);
  return (
    <Card id="costing">
      <CardHeader title={`材料原価: ${o.number} ${o.title}`} description={`明細 ${lines.length} 行 · ${date} 時点の単価で計算${o.tatamiCost ? ` · 移行の畳原価 ${yen(Math.round(o.tatamiCost))}${usesLegacyTatamiCost(tatamiCostDefaults(db), o) ? "" : " (この月からは使わず、自動計算)"}` : ""}`} />
      {lines.length === 0 && <Note tone="warn">原価を計算できる明細がありません (見積の明細・売上台帳の明細がない受注)。</Note>}
      {hint && <p className="mb-2 text-xs text-ink-2">製造の予定・サイズ・畳の仕様 (畳床の判定に使用): {hint}</p>}
      <LineCategories ctx={ctx} orderId={o.id} />
      {plan.unmatched.length > 0 && <Note tone="warn">材料が分からない畳の明細: {plan.unmatched.map((l) => `${l.label} ×${l.qty}`).join("・")} — 明細の品名に表替え・裏返し・新調・縁などの言葉と銘柄を書くか、材料・単価・材料構成のタブで材料構成を登録してください。</Note>}
      {editable && plan.usages.length > 0 && (
        <form action={recordOrderCost} className="space-y-3">
          {back(ctx, { order: o.id })}
          <input type="hidden" name="orderId" value={o.id} />
          <Table minWidth="min-w-[760px]">
            <thead>
              <tr>
                <Th>明細</Th>
                <Th>材料</Th>
                <Th align="right">数量</Th>
                <Th align="right">単価</Th>
                <Th align="right">金額</Th>
                <Th>計算</Th>
              </tr>
            </thead>
            <tbody>
              {plan.usages.map((u) => (
                <Tr key={u.lineKey}>
                  <Td className="text-xs">{u.productLabel} ×{u.sheets}</Td>
                  <Td>
                    {MATERIAL_KIND_LABEL[u.materialKind]}
                    {!u.needsReview && u.materialId && <span className="text-xs text-ink-2"> {db.materials.find((m) => m.id === u.materialId)?.name}</span>}
                    {choices(u).length > 0 && (
                      <div className="mt-1">
                        <Select name={`spec:${u.lineKey}`} defaultValue={u.needsReview || u.assumed ? "" : (u.materialId ?? "")} aria-label={`${u.productLabel ?? ""} の${MATERIAL_KIND_LABEL[u.materialKind]}`}>
                          <option value="">{u.assumed && u.materialId ? `${db.materials.find((m) => m.id === u.materialId)?.name ?? ""} (既定) のまま` : `${MATERIAL_KIND_LABEL[u.materialKind]}を選ぶ…`}</option>
                          {choices(u).map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name} {m.thickness ? `${m.thickness}mm` : ""} {m.size ? SIZE_LABEL[m.size] ?? m.size : ""}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                  </Td>
                  <Td align="right">{u.qty}</Td>
                  <Td align="right">{u.unitCost !== undefined ? yen(u.unitCost) : "-"}</Td>
                  <Td align="right"><Money v={u.amount} /></Td>
                  <Td className="text-xs">{u.needsReview ? <span className="text-warn-ink">要確認: {u.reviewNote}</span> : u.explain}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="登録する段階">
              <Select name="stage" defaultValue={o.salesDate ? "actual" : "planned"}>
                <option value="estimate">予想原価 (見積)</option>
                <option value="planned">使用予定 (施工・製造)</option>
                <option value="actual">使用実績 (確認済み)</option>
              </Select>
            </Field>
            <Button type="submit">この内容で登録</Button>
            <span className="text-xs text-ink-2">材料を選んだ行は、その材料の単価で計算し直して登録します (自動で選んだ材料のままでよければ、そのまま登録)。登録しなくても、店舗別損益と材料移動の畳原価には自動計算の原価が入ります。</span>
          </div>
        </form>
      )}
      {all.length > 0 && (
        <details className="mt-4 text-sm" open>
          <summary className="cursor-pointer text-accent">登録した原価の行 ({all.length} 行・原価に数えるのは一番進んだ段階の有効な行)</summary>
          <Table minWidth="min-w-[760px]" className="mt-2">
            <thead>
              <tr>
                <Th>段階</Th>
                <Th>材料</Th>
                <Th align="right">数量</Th>
                <Th align="right">単価 (当時)</Th>
                <Th align="right">金額</Th>
                <Th>状態</Th>
                <Th>登録</Th>
              </tr>
            </thead>
            <tbody>
              {all.map((u) => (
                <Tr key={u.id}>
                  <Td>{STAGE_LABEL[u.stage]}</Td>
                  <Td>
                    {db.materials.find((m) => m.id === u.materialId)?.name ?? MATERIAL_KIND_LABEL[u.materialKind]}
                    {u.spec?.thickness ? <span className="text-xs text-ink-2"> {u.spec.thickness}mm {u.spec.size ? SIZE_LABEL[u.spec.size] ?? u.spec.size : ""}</span> : null}
                  </Td>
                  <Td align="right">{u.qty}</Td>
                  <Td align="right">{u.unitCost !== undefined ? yen(u.unitCost) : "-"}</Td>
                  <Td align="right"><Money v={u.amount} /></Td>
                  <Td>{counted.has(u.id) ? <Badge tone="good">原価に数える</Badge> : <Badge tone="neutral">{u.status === "superseded" ? "次の段階で置き換え" : u.status === "reversed" ? "訂正で取消し" : "-"}</Badge>}{u.needsReview && <Badge tone="warn">要確認</Badge>}</Td>
                  <Td className="text-xs">{u.createdAt.slice(0, 10)} {db.users.find((x) => x.id === u.createdBy)?.name}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </details>
      )}
      <form method="get" className="mt-3 flex items-end gap-2">
        <input type="hidden" name="tab" value="cost" />
        <Field label="ほかの受注を開く (受注番号)"><Input name="order" /></Field>
        <Button type="submit" variant="secondary">開く</Button>
      </form>
    </Card>
  );
}

/** 受注の明細の品目 (管理会計)。見積の画面で直せない受注 (完了・入金済み) もここで直せる (本部スタッフ・管理者) */
function LineCategories({ ctx, orderId }: { ctx: Ctx; orderId: string }) {
  const { db } = ctx;
  const o = db.orders.find((x) => x.id === orderId)!;
  const src = orderLineSource(db, o);
  if (!src) return null;
  const products = new Map(db.products.map((p) => [p.id, p]));
  const cats = itemCategories(db).filter((c) => c.active);
  return (
    <details className="mb-3 rounded-lg border border-line p-3 text-sm" open={src.items.some((i) => !i.productId && !i.itemCategory)}>
      <summary className="cursor-pointer font-medium">明細の品目 (店舗別・品目別の集計に使う区分) · {src.kind === "quote" ? `見積 ${src.record.number}` : `請求書 ${src.record.number}`}</summary>
      <p className="mt-1 text-xs text-ink-2">「自動」は 商品の品目 → 見積の種別 で決まります。自社商品 (ミニ畳など) やクロス以外のリフォーム工事 (大工など) は品目を選んでください。見積の画面でも、明細ごとに選べます。</p>
      <form action={saveLineCategories} className="mt-2 space-y-2">
        {back(ctx, { order: o.id })}
        <input type="hidden" name="orderId" value={o.id} />
        <Table minWidth="min-w-[560px]">
          <thead>
            <tr>
              <Th>明細</Th>
              <Th align="right">金額</Th>
              <Th>品目</Th>
            </tr>
          </thead>
          <tbody>
            {src.items.map((it, k) => {
              const auto = lineItemCategory({ name: it.name, spec: it.spec }, it.productId ? products.get(it.productId) : undefined, o.category);
              return (
                <Tr key={it.id ?? k}>
                  <Td className="text-xs">{it.name}{it.spec ? ` ${it.spec}` : ""}</Td>
                  <Td align="right">{yen(it.amount)}</Td>
                  <Td>
                    {ctx.canEdit ? (
                      <Select name={`cat_${k}`} defaultValue={it.itemCategory ?? ""} aria-label={`${it.name} の品目`}>
                        <option value="">自動 ({categoryName(db, auto)})</option>
                        {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </Select>
                    ) : (
                      <span className="text-xs">{categoryName(db, it.itemCategory ?? auto)}{it.itemCategory ? "" : " (自動)"}</span>
                    )}
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        {ctx.canEdit && <Button type="submit" size="sm" variant="secondary">品目を保存</Button>}
      </form>
    </details>
  );
}
