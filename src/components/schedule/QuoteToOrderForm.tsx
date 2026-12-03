"use client";

import { useState } from "react";
import type { OrderHandover } from "@/lib/db/types";
import { HANDOVER_ROLE_LABEL, cleanHandovers, handoverGroups, type HandoverGroup } from "@/lib/handover";
import { matchOutcomes, type EventOutcome } from "@/lib/handover-match";
import { convertQuoteToOrder } from "@/lib/actions/quotes";
import { HandoverEditor } from "./HandoverEditor";
import { Button } from "@/components/ui";
import type { PlanEvent, QuoteOrderPlan } from "./quick-types";

/**
 * 見積を受注にする (品目ごとの引取日・納品日 (施工日) を同じ画面で。お客様のご要望 2026-11-25「③④」・2026-11-26「③ 受注登録時の日程設定」)。
 * 予定表の小さな画面 (CaseWork) と見積の画面 (#to-order) で共通。材料は src/lib/quote-order-plan.ts の quoteOrderPlan。
 * - 日程の案は 手書きの日時 → 同じ案件の登録済みの引き取り・納品の予定 (引き継ぐ) → 訪問の日。引取日・納品日はそれぞれ「未定」にもできる
 * - 同じ案件の登録済みの予定 (訪問・引き取り・納品・施工) が、上の日程で受注登録するとどうなるかを予定ごとに出す (PlanNote。サーバーと同じ判定 = src/lib/handover-match.ts)。
 *   お客様のご要望 2026-12-03: チェックなし (既定) = 登録済みの予定に紐付け、予定や作業数量を二重に登録しない・違う日程を入れたらその日程に移る /
 *   チェックあり = 同じ日程に追加の予定として登録する (existingEvents = add。src/lib/db/handover-events.ts の noAdopt)
 * - 「日程未定」(お客様のご要望 2026-12-02「■2」: 受注していても日程が決まっていないことがある): 日程の欄を出さずに、品目だけ (日付なし) で受注登録する。
 *   予定表には載せず、登録済みの予定にも触れない。日程が決まったら受注の画面の「引取・納品の日程」で入れる
 * - errorTo = 入力の誤りで戻る先 (見積の登録のあとの選択の画面 QuoteNextGate から開いたとき)
 */

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const groupText = (g: HandoverGroup) => `${md(g.date)} ${HANDOVER_ROLE_LABEL[g.role]}${g.start ? ` (${g.start})` : g.slot ? ` (${g.slot === "am" ? "午前" : "午後"})` : ""}`;

/** 登録済みの予定がどうなるか (1 件分の文) */
function outcomeText(x: EventOutcome): { text: string; note: string; used: boolean } {
  const g = x.group;
  const role = g ? HANDOVER_ROLE_LABEL[g.role] : "";
  if (x.how === "same" && g) return { text: "この予定に紐付けます", note: "新しい予定は足しません", used: true };
  if (x.how === "visit" && g) return g.role === "delivery" ? { text: "この受注の「納品」の予定にします", note: "新しい予定は足しません", used: true } : { text: "「現見」に切り替えて、この受注の予定にします", note: "同じ日の作業のため、新しい予定は足しません", used: true };
  if (x.how === "move" && g) return { text: `${md(g.date)} に日程を移します`, note: `この${role}の予定を使います。${md(x.event.date)} には残りません`, used: true };
  if (x.how === "absorb" && g) return { text: `${md(g.date)} の予定にまとめます`, note: `${md(x.event.date)} には残りません`, used: true };
  return { text: "そのまま残ります", note: "", used: false };
}

/**
 * 受注にしたとき、同じ案件の登録済みの予定がどうなるか・新しく載る予定。
 * 使わない予定は、これからの予定と 31 日以内の訪問 (見積・現調・現見) だけ出す
 */
export function PlanNote({ rows, plan, addNew }: { rows: OrderHandover[]; plan: Pick<QuoteOrderPlan, "visits" | "existing" | "today">; addNew: boolean }) {
  const all: PlanEvent[] = [...plan.visits, ...plan.existing];
  if (!all.length) return null;
  const clean = cleanHandovers(rows).rows;
  const groups = handoverGroups(clean);
  const out = matchOutcomes(groups, clean, all, { today: plan.today, addNew });
  const labelOf = (id: string) => all.find((e) => e.id === id)!;
  const recent = new Date(Date.parse(plan.today) - 31 * 864e5).toISOString().slice(0, 10);
  const visitIds = new Set(plan.visits.map((v) => v.id));
  const shown = out.events.filter((x) => x.how !== "keep" || (x.event.linked && x.event.date >= plan.today) || (visitIds.has(x.event.id) && x.event.date >= recent)).sort((a, b) => a.event.date.localeCompare(b.event.date));
  const keptJobs = shown.filter((x) => x.how === "keep" && !visitIds.has(x.event.id));
  const work = groups.filter((g) => g.role === "pickup" || (g.role === "install" && !g.endDate));
  const openVisits = out.events.filter((x) => visitIds.has(x.event.id) && x.how === "keep" && x.event.date >= recent);
  const switched = out.events.some((x) => x.how === "visit");
  return (
    <div className="mt-2 space-y-1 rounded-lg border border-accent/30 bg-accent-soft/30 px-2.5 py-1.5 text-[11px] leading-relaxed text-ink" data-testid="plan-note">
      <p className="font-semibold text-accent-ink">{addNew ? "登録済みの予定はそのまま残し、上の日程に予定を追加します" : "この案件の登録済みの予定 (上の日程で受注登録すると)"}</p>
      {shown.length > 0 && (
        <ul className="space-y-0.5">
          {shown.map((x) => {
            const e = labelOf(x.event.id);
            const t = outcomeText(x);
            return (
              <li key={e.id} data-outcome={x.how}>
                ・{md(e.date)} {e.label}
                {e.time ? ` (${e.time})` : ""} → <span className={t.used ? "font-medium text-accent-ink" : "text-ink-2"}>{t.text}</span>
                {t.note && <span className="text-ink-2"> ({t.note})</span>}
              </li>
            );
          })}
        </ul>
      )}
      {out.added.length > 0 && (
        <p data-testid="plan-added">
          予定表に{addNew ? "追加で" : "新しく"}載る予定: {out.added.map(groupText).join("・")}
        </p>
      )}
      {!addNew && keptJobs.length > 0 && <p className="text-ink-2">残る予定が不要なときは、予定表でその予定を削除してください。</p>}
      {!addNew && !switched && openVisits.length > 0 && work.length > 0 && (
        <p className="text-ink-2">訪問の日にその場で作業する (現見になった) ときは、引取日 (施工日) を訪問の日 ({[...new Set(openVisits.map((x) => md(x.event.date)))].join("・")}) にしてください。訪問の予定がそのまま「現見」に切り替わります。</p>
      )}
    </div>
  );
}

export function QuoteToOrderForm({ plan, returnTo, submitLabel, errorTo }: { plan: QuoteOrderPlan; returnTo?: string; submitLabel?: string; errorTo?: string }) {
  const [addNew, setAddNew] = useState(false);
  const [undecided, setUndecided] = useState(false);
  const base = { ...(returnTo ? { returnTo } : {}), ...(errorTo ? { errorTo } : {}), onsite: plan.onsite ? "1" : "0" };
  const tab = (on: boolean) => `flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${on ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink hover:bg-subtle"}`;
  const choice = (
    <div className="mb-3 flex gap-2" role="group" aria-label="日程" data-testid="order-date-choice">
      <button type="button" className={tab(!undecided)} aria-pressed={!undecided} onClick={() => setUndecided(false)} data-testid="order-date-set">
        日程を登録する
      </button>
      <button type="button" className={tab(undecided)} aria-pressed={undecided} onClick={() => setUndecided(true)} data-testid="order-date-undecided">
        日程未定
      </button>
    </div>
  );
  if (undecided)
    return (
      <div>
        {choice}
        <form action={convertQuoteToOrder.bind(null, plan.quoteId)} className="space-y-3" data-testid="order-undecided-form">
          {Object.entries(base).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          {/* 品目だけ (日付なし)。日程が決まったら受注の画面で入れる */}
          <input type="hidden" name="handovers" value={JSON.stringify(plan.initial.map((r) => ({ id: r.id, item: r.item, label: r.label })))} />
          <input type="hidden" name="siteAddress" value={plan.siteAddress} />
          <p className="rounded-lg bg-info-soft px-3 py-2 text-[11px] leading-relaxed text-info-ink">
            見積 {plan.quoteNumber} ({yen(plan.total)}) を、日程未定のまま受注にします。{plan.approvalNote} 予定表にはまだ載りません。日程が決まったら、受注の画面の「引取・納品の日程」で登録してください (案件・予定表の画面からも開けます)。
          </p>
          <label className="block">
            <span className="label">メモ (任意)</span>
            <input name="note" maxLength={300} placeholder="例: 日程はお客様からのご連絡待ち" className="field" />
          </label>
          <Button type="submit" data-testid="order-undecided-submit">
            {plan.own ? "日程未定のまま受注を登録する" : "日程未定のまま受注を登録 (承認を申請) する"}
          </Button>
        </form>
      </div>
    );
  return (
    <div>
    {choice}
    <HandoverEditor
      action={convertQuoteToOrder.bind(null, plan.quoteId)}
      initial={plan.initial}
      saved={[]}
      suggested
      own={plan.own}
      workerIds={plan.workerIds}
      siteAddress={plan.siteAddress}
      users={plan.users}
      stores={plan.stores}
      storeId={plan.storeId}
      currentUserId={plan.currentUserId}
      submitLabel={submitLabel ?? (plan.own ? "受注を登録して予定表に載せる" : "受注を登録 (承認を申請) して予定表に載せる")}
      hidden={{ ...base, existingEvents: addNew ? "add" : "reuse" }}
      planNote={(rows) => <PlanNote rows={rows} plan={plan} addNew={addNew} />}
      extra={
        <div className="space-y-1.5">
          <p className="rounded-lg bg-info-soft px-3 py-2 text-[11px] leading-relaxed text-info-ink">
            見積 {plan.quoteNumber} ({yen(plan.total)}) を受注にします。{plan.approvalNote}
            {plan.sourceText ? ` 手書きの見積書の日時 (${plan.sourceText}) から日程の案を入れています。` : ""}
            {plan.inheritedText ? ` ${plan.inheritedText}の日程を引き継いでいます。` : ""}
            {!plan.sourceText && !plan.inheritedText ? " 引取日・納品日 (施工日) を品目ごとに入れてください。決まっていない日は「未定」にできます。" : " 必要なら変えてください (決まっていない日は「未定」)。"}
            畳は引取の当日納品、襖・障子・網戸は別の日、同じ品目を 2 日に分けるときは「分けて納品」。
          </p>
          {(plan.existing.length > 0 || plan.visits.length > 0) && (
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-line px-2.5 py-1.5 text-[11px] text-ink">
              <input type="checkbox" checked={addNew} onChange={(e) => setAddNew(e.target.checked)} className="mt-0.5 h-4 w-4 accent-accent" data-testid="existing-add-new" />
              <span>
                同じ日程に、追加の予定として登録する
                <span className="block text-ink-3">
                  (通常はチェックしません。チェックなし: 登録済みの予定に紐付けるので、予定や枚数は二重になりません。違う日程を入れたときは、その日程に予定が載ります。
                  チェックあり: 登録済みの予定はそのまま残し、上の日程に予定を追加します)
                </span>
              </span>
            </label>
          )}
          <label className="block">
            <span className="label">メモ (任意)</span>
            <input name="note" maxLength={300} placeholder="例: 現場でご注文いただきました" className="field" />
          </label>
        </div>
      }
    />
    </div>
  );
}
