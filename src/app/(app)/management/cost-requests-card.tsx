import { TriangleAlert } from "lucide-react";
import type { Database, MaterialKind } from "@/lib/db/types";
import { Badge, Button, Card, CardHeader, Field, Input, Select } from "@/components/ui";
import { MATERIAL_KIND_LABEL, SIZE_LABEL } from "@/lib/mgmt/costing";
import { COST_REQUEST_KIND_LABEL, costRequestLabel, costRequests, newMaterialDraft, type CostRequest } from "@/lib/mgmt/cost-requests";
import { isLiveMaterial } from "@/lib/mgmt/material-usable";
import { lastClosedMonth } from "@/lib/mgmt/close";
import { resolveCostRequest } from "@/lib/actions/material-costs";
import { userNameOf } from "./parts";

/**
 * 管理会計 → マスタ の上の「原価未設定」(お客様のご要望 2026-12-06「③」)。売上確定のときに登録した、原価表にない縁・畳床・明細の銘柄。
 * 本部・管理者が 原価表の材料に結び付ける / 新しい材料として登録 / 決まった原価 / 対応不要 を選ぶ (src/lib/actions/material-costs.ts の resolveCostRequest)。
 * 単価のない材料 (原価未設定の材料) は下の一覧の上にそのまま金額を入れる欄を出す
 */

const KINDS: Record<CostRequest["kind"], MaterialKind[]> = { heri: ["heri"], doko: ["doko"], omote: ["omote", "chem_omote"], other: ["omote", "chem_omote", "heri", "doko", "sub", "other"] };

function nextMonthStart(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return d.toISOString().slice(0, 10);
}

export function CostRequestsCard({ db, canEdit, back, today, unpricedCount }: { db: Database; canEdit: boolean; back: string; today: string; unpricedCount: number }) {
  const all = costRequests(db);
  const open = all.filter((r) => r.status === "open").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const dismissed = all.filter((r) => r.status === "dismissed").sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? "")).slice(0, 20);
  if (!open.length && !unpricedCount && !dismissed.length) return null;
  const lc = lastClosedMonth(db);
  const minFrom = lc ? nextMonthStart(lc) : undefined;
  const fromOf = (r: CostRequest) => {
    const first = r.uses.map((u) => u.salesDate).filter((d): d is string => Boolean(d)).sort()[0] ?? today;
    return minFrom && first < minFrom ? minFrom : first;
  };
  const hidden = (r: CostRequest) => (
    <>
      <input type="hidden" name="back" value={back} />
      <input type="hidden" name="id" value={r.id} />
    </>
  );
  return (
    <Card id="cost-requests" className="border-critical/40" data-testid="cost-requests">
      <CardHeader
        title={`原価未設定 (${open.length + unpricedCount} 件)`}
        icon={<TriangleAlert />}
        description="売上確定のときに登録された、原価表にない縁の品番・畳床と、明細の銘柄が原価表にない材料です。原価を設定すると原価表に登録され、その案件と次からの案件で自動で計算します。単価のない材料は下の一覧の上で金額を入れてください"
      />
      {!open.length && <p className="text-sm text-ink-2">原価表にない材料の登録はありません。{unpricedCount ? `単価のない材料が ${unpricedCount} 件あります (下の一覧の上)。` : ""}</p>}
      <div className="space-y-3">
        {open.map((r, i) => {
          const label = costRequestLabel(r);
          const draft = newMaterialDraft(r);
          const candidates = db.materials.filter((m) => isLiveMaterial(m) && KINDS[r.kind].includes(m.kind)).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, "ja"));
          const wordy = r.kind === "omote" || r.kind === "other";
          return (
            <details key={r.id} open={i === 0} className="rounded-xl border border-line bg-white p-3" data-testid={`cost-request-${r.id}`}>
              <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                <Badge tone="critical">{COST_REQUEST_KIND_LABEL[r.kind]}</Badge>
                <span className="font-medium text-ink">{label}</span>
                <span className="text-xs text-ink-3">
                  {r.uses.length} 件の明細 · {r.createdAt.slice(0, 10)} {userNameOf(db, r.createdBy)}
                </span>
              </summary>
              <ul className="mt-2 space-y-0.5 text-xs text-ink-2">
                {r.uses.slice(0, 6).map((u) => (
                  <li key={`${u.orderId}:${u.lineKey}`}>
                    <a className="text-accent underline" href={`/orders/${u.orderId}/sales`}>
                      {u.number}
                    </a>{" "}
                    {u.label} · {db.stores.find((s) => s.id === u.storeId)?.shortName ?? db.stores.find((s) => s.id === u.storeId)?.name ?? u.storeId}
                    {u.salesDate ? ` · 売上日 ${u.salesDate}` : " · 売上確定の前"}
                  </li>
                ))}
                {r.uses.length > 6 && <li>ほか {r.uses.length - 6} 件</li>}
              </ul>
              {canEdit ? (
                <div className="mt-3 grid grid-cols-1 gap-3 @4xl:grid-cols-2">
                  {r.kind !== "other" && (
                    <form action={resolveCostRequest} className="space-y-2 rounded-lg border border-line p-2">
                      {hidden(r)}
                      <input type="hidden" name="mode" value="link" />
                      <p className="text-sm font-medium">① 原価表の材料に結び付ける</p>
                      <p className="text-[11px] text-ink-3">書き方が違うだけで、原価表に同じ材料があるとき。「{wordy ? "明細の言葉" : label}」= 選んだ材料 として読み替えに登録し、次から自動で当てます。</p>
                      <Field label={`原価表の${COST_REQUEST_KIND_LABEL[r.kind]}`} required>
                        <Select name="materialId" required defaultValue="">
                          <option value="" disabled>
                            選んでください
                          </option>
                          {candidates.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                              {m.kind !== r.kind && r.kind !== "doko" ? ` (${MATERIAL_KIND_LABEL[m.kind]})` : ""}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      {wordy && (
                        <Field label="明細の言葉 (この言葉を含む明細に当てる)" required>
                          <Input name="word" defaultValue={r.text} maxLength={40} required />
                        </Field>
                      )}
                      <details className="text-xs">
                        <summary className="cursor-pointer text-ink-2">選んだ材料に単価がないときは、ここで単価も登録</summary>
                        <div className="mt-2 flex flex-wrap items-end gap-2">
                          <Field label="単価 (円・税抜)">
                            <Input name="unitCost" inputMode="decimal" className="w-28" />
                          </Field>
                          <Field label="適用開始日">
                            <Input type="date" name="validFrom" defaultValue={fromOf(r)} min={minFrom} />
                          </Field>
                        </div>
                      </details>
                      <Button type="submit" size="sm" data-testid={`cost-request-link-${r.id}`}>
                        結び付ける
                      </Button>
                    </form>
                  )}
                  <form action={resolveCostRequest} className="space-y-2 rounded-lg border border-line p-2">
                    {hidden(r)}
                    <input type="hidden" name="mode" value="new" />
                    <p className="text-sm font-medium">{r.kind === "other" ? "① " : "② "}新しい材料として原価表に登録する</p>
                    <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
                      <Field label="材料の名前" required>
                        <Input name="name" defaultValue={draft.name} maxLength={80} required />
                      </Field>
                      {KINDS[r.kind].length > 1 && (
                        <Field label="種類">
                          <Select name="kind" defaultValue={draft.kind}>
                            {KINDS[r.kind].map((k) => (
                              <option key={k} value={k}>
                                {MATERIAL_KIND_LABEL[k]}
                              </option>
                            ))}
                          </Select>
                        </Field>
                      )}
                      {r.kind === "doko" && (
                        <>
                          <Field label="規格 (サイズ)">
                            <Select name="size" defaultValue={draft.size ?? ""}>
                              <option value="">-</option>
                              {Object.entries(SIZE_LABEL).map(([k, v]) => (
                                <option key={k} value={k}>
                                  {v}
                                </option>
                              ))}
                            </Select>
                          </Field>
                          <Field label="厚み (mm)">
                            <Input name="thickness" inputMode="numeric" defaultValue={draft.thickness ? String(draft.thickness) : ""} className="w-24" />
                          </Field>
                        </>
                      )}
                      {wordy && (
                        <Field label="明細の言葉 (名前と違うとき読み替えに登録)">
                          <Input name="word" defaultValue={r.text} maxLength={40} />
                        </Field>
                      )}
                      <Field label="単価 (円・税抜)" required>
                        <Input name="unitCost" inputMode="decimal" required className="w-28" data-testid={`cost-request-cost-${r.id}`} />
                      </Field>
                      <Field label="単価の種類">
                        <Select name="costKind" defaultValue={draft.kind === "omote" ? "provisional" : "standard"}>
                          <option value="standard">原価単価</option>
                          <option value="provisional">仮原価</option>
                        </Select>
                      </Field>
                      <Field label="適用開始日" hint="この日からの売上の原価に使います (初めは、この材料を使った案件の一番早い売上日)">
                        <Input type="date" name="validFrom" defaultValue={fromOf(r)} min={minFrom} required />
                      </Field>
                    </div>
                    <Button type="submit" size="sm" data-testid={`cost-request-new-${r.id}`}>
                      原価表に登録する
                    </Button>
                  </form>
                  {wordy && (
                    <form action={resolveCostRequest} className="space-y-2 rounded-lg border border-line p-2">
                      {hidden(r)}
                      <input type="hidden" name="mode" value="fixed" />
                      <p className="text-sm font-medium">{r.kind === "other" ? "② " : "③ "}決まった原価として登録する</p>
                      <p className="text-[11px] text-ink-3">材料ではなく、1 つあたりの原価で数えるもの (ミニ畳の体験など)。品名にこの言葉がある明細を 数量 × 原価 で計算します。</p>
                      <div className="flex flex-wrap items-end gap-2">
                        <Field label="品名の言葉" required>
                          <Input name="word" defaultValue={r.text} maxLength={40} required />
                        </Field>
                        <Field label="1 つあたりの原価 (円・税抜)" required>
                          <Input name="unitCost" inputMode="decimal" required className="w-28" />
                        </Field>
                      </div>
                      <Button type="submit" size="sm" variant="secondary">
                        決まった原価として登録
                      </Button>
                    </form>
                  )}
                  <form action={resolveCostRequest} className="space-y-2 rounded-lg border border-line p-2">
                    {hidden(r)}
                    <input type="hidden" name="mode" value="dismiss" />
                    <p className="text-sm font-medium">対応不要にする</p>
                    <Field label="理由" required>
                      <Input name="reason" maxLength={200} required placeholder="例: 入力の誤り (売上確定の画面で直す)・材料を使わない明細" />
                    </Field>
                    <Button type="submit" size="sm" variant="ghost">
                      対応不要にする
                    </Button>
                  </form>
                </div>
              ) : (
                <p className="mt-2 text-xs text-ink-3">原価の設定は本部スタッフ・管理者が行います。</p>
              )}
            </details>
          );
        })}
      </div>
      {dismissed.length > 0 && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-ink-2">対応不要にしたもの ({dismissed.length} 件)</summary>
          <ul className="mt-2 space-y-1">
            {dismissed.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2">
                <span>
                  {COST_REQUEST_KIND_LABEL[r.kind]}「{costRequestLabel(r)}」· {r.reason} · {(r.resolvedAt ?? "").slice(0, 10)} {userNameOf(db, r.resolvedBy)}
                </span>
                {canEdit && (
                  <form action={resolveCostRequest}>
                    {hidden(r)}
                    <input type="hidden" name="mode" value="reopen" />
                    <Button type="submit" size="sm" variant="ghost">
                      未対応に戻す
                    </Button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}
