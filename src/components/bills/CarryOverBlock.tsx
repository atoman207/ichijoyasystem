import type { BillCarry, CarryCheck } from "@/lib/payables/carryover";
import { CARRY_STATUS_LABEL } from "@/lib/payables/carryover";
import { Badge, Note } from "@/components/ui";
import { fmtDate } from "@/lib/format";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/**
 * 前回の繰越を含む請求書の内訳と繰越の照合 (仕入請求書の登録の画面。お客様のご要望 2026-12-13「■2」)。
 * 仕入請求書は当月分で登録し、繰越のうち未払いの残りだけを「前月までの繰越」として支払予定に入れる (createPurchase の carryReg)
 */
export function CarryOverBlock({ carry, check, supplierName }: { carry: BillCarry; check?: CarryCheck; supplierName?: string }) {
  const tone = !check ? "warn" : check.status === "open" || check.status === "paid" || check.status === "system" || check.status === "registered" ? "good" : "warn";
  const canRegister = Boolean(check && check.unregistered > 0 && !check.existing);
  return (
    <div className="rounded-md border border-line p-3 text-sm" data-testid="bill-carryover">
      <p className="font-medium">前回の繰越を含む請求書です</p>
      <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 text-xs @xl:grid-cols-3">
        <div><dt className="inline text-ink-3">今回御請求額: </dt><dd className="inline tnum">{yen(carry.total)}</dd></div>
        <div><dt className="inline text-ink-3">うち繰越: </dt><dd className="inline tnum">{yen(carry.carryover)}</dd></div>
        <div><dt className="inline text-ink-3">うち当月分 (登録する金額): </dt><dd className="inline tnum font-medium">{yen(carry.current)}</dd></div>
      </dl>
      {carry.current <= 0 && (
        <p className="mt-1 text-xs font-medium text-warn-ink" data-testid="carry-only">
          当月の御買上はありません (繰越だけの請求書です)。下の照合で繰越がすべて支払済み・システムで管理済みなら、仕入請求書には登録せず、請求書の受信箱で「破棄」(理由: 繰越だけで支払済み) にしてください。
        </p>
      )}
      {carry.warnings.length > 0 && <ul className="mt-1 list-disc pl-5 text-xs text-warn-ink">{carry.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      <p className="mt-2 text-xs text-ink-2">
        仕入請求書は当月分で登録します (当月分の支払日は仕入先の支払サイトで決まります)。繰越は、システムの未払いの請求書と、締め日のあとの実際の支払 (総合振込・個別の振込・前払金) と照らし合わせ、まだ払っていない分だけを支払予定に入れます。
      </p>
      {!check ? (
        <div className="mt-2"><Note tone="warn">仕入先と請求日を決めると、繰越の照合ができます。仕入先・請求日を選んでから、この画面を開き直してください。</Note></div>
      ) : (
        <div className="mt-2 space-y-1 text-xs">
          <p>
            繰越の照合{supplierName ? ` (${supplierName} / ${fmtDate(check.closeDate)} 締め)` : ""}: <Badge tone={tone}>{CARRY_STATUS_LABEL[check.status]}</Badge>
          </p>
          <ul className="list-disc pl-5 text-ink-2">
            <li>繰越 <span className="tnum">{yen(check.carryover)}</span></li>
            {check.openAtClose.length > 0 && <li>システムの未払いの請求書 (締め日の時点) <span className="tnum">{yen(check.openTotal)}</span>: {check.openAtClose.map((p) => `${p.number} ${yen(p.amount)}`).join("・")}</li>}
            {check.paidAfter.map((p, i) => <li key={i}>締め日のあとの支払 <span className="tnum">{yen(p.amount)}</span>: {p.label}</li>)}
            <li className="font-medium text-ink">
              繰越のうち未払いの残り <span className="tnum">{yen(Math.max(0, check.unregistered))}</span>
              {check.unregistered > 0 && <> (支払日 {fmtDate(check.dueDate)})</>}
            </li>
          </ul>
          {check.notes.map((n, i) => <p key={i} className="text-warn-ink">{n}</p>)}
          {check.existing && <p>この締めの「前月までの繰越」は登録済みです ({check.existing.number} {yen(check.existing.amount)})。</p>}
          {canRegister && (
            <label className="mt-1 flex items-start gap-2">
              <input type="checkbox" name="carryReg" value="1" defaultChecked={check.status === "open"} className="mt-0.5" data-testid="carry-register" />
              <span>
                未払いの繰越 <span className="tnum font-medium">{yen(check.unregistered)}</span> を「前月までの繰越」として支払予定に入れる (支払日 {fmtDate(check.dueDate)}。仕入の計上には数えません)
                {check.status === "unknown" && <span className="block text-warn-ink">総合振込の内訳が分からないため、初めはチェックを外しています。二重払いにならないことを確かめてからチェックしてください。</span>}
              </span>
            </label>
          )}
          {!canRegister && check.unregistered <= 0 && !check.existing && <p className="text-ink-2">繰越は支払予定に入れません (二重払いになりません)。</p>}
          <input type="hidden" name="carryover" value={check.carryover} />
        </div>
      )}
    </div>
  );
}
