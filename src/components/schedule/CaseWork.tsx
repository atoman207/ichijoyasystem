"use client";

import { useRef, useState, useTransition, type ReactNode } from "react";
import clsx from "clsx";
import Link from "@/components/ui/Link";
import { Camera, CircleAlert, CircleCheck, ClipboardCheck, CreditCard, FileImage, FileText, ImagePlus, Keyboard, LoaderCircle, Newspaper, PenLine, Printer, Receipt as ReceiptIcon, Send } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { captureCaseQuote } from "@/lib/actions/capture";
import { setReceiptWanted } from "@/lib/actions/receipts";
import { deleteAttachment } from "@/lib/actions/attachments";
import { prepareFile } from "@/components/attachments/image-prep";
import { AttachmentsPanel } from "@/components/attachments/AttachmentsPanel";
import { ReceiptForm } from "@/components/finance/ReceiptForm";
import { QuoteToOrderForm } from "./QuoteToOrderForm";
import { PdfLink } from "@/components/features/PdfLink";
import { PostingEntryForm } from "@/components/orders/PostingEntryForm";
import { ReissuePrintLink } from "@/components/finance/ReissuePrintLink";
import type { CasePanel, QuickWork } from "./quick-types";
import { reopenHref } from "@/lib/maps/links";

/**
 * 予定表の小さな画面の「この案件で」(お客様のご要望 2026-11-25: 予定表 → 案件 → 見積書撮影・登録 → 受注登録 → 日程登録 → 資料登録 → 帳票出力 を画面を移らずに)
 * ② 手書きの見積書を撮影 → AI で読み取り → 見積の作成 (保存すると予定表に戻る)
 * ③④ 受注にする: 品目ごとの引取日・納品日 (施工日) を手書きの日時から入れた案で、直して受注と一緒に予定表に載せる (同じ品目を分けて納品も)
 * ⑤ 資料・写真: 種類 (現場図面・採寸図・現場の写真・施工前・施工後・資料) を選んでその場で撮影・登録、登録済みの図面に番号・線を書き込む
 * ⑥⑦⑧ 帳票: 見積書・請求書・領収書の出力 (出力の記録つき)、請求書の発行、領収書の内訳つきの発行・発行する / しない
 */

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;

function Block({ title, icon, children, testId, defaultOpen = false, badge, open: openProp, onToggle, id }: { title: string; icon: ReactNode; children: ReactNode; testId?: string; defaultOpen?: boolean; badge?: ReactNode; open?: boolean; onToggle?: (open: boolean) => void; id?: string }) {
  const [openState, setOpenState] = useState(defaultOpen);
  const open = openProp ?? openState;
  const setOpen = (f: (o: boolean) => boolean) => (onToggle ? onToggle(f(open)) : setOpenState(f));
  return (
    <div className="border-t border-line first:border-t-0" data-testid={testId} id={id}>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-semibold text-ink hover:bg-subtle/60">
        {icon}
        <span className="min-w-0 flex-1">{title}</span>
        {badge}
        <span className="text-[11px] font-normal text-accent">{open ? "閉じる" : "開く"}</span>
      </button>
      {open && <div className="px-3 pb-3">{children}</div>}
    </div>
  );
}

/**
 * ② 手書きの見積書を撮影 (スマートフォン・タブレットは端末のカメラ、ほかは写真・PDF を選ぶ)、または手入力で見積を作成
 * (お客様のご要望 2026-11-26「■1」: どこから見積作成に入っても 撮影・AI の読み取り / 手入力 の 2 通り。どちらも保存のあとこの予定表に戻る)
 */
function CaptureQuote({ eventId, returnTo, capture }: { eventId: string; returnTo: string; capture: NonNullable<QuickWork["capture"]> }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const cam = useRef<HTMLInputElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  const manual = `/quotes/new?${new URLSearchParams({ ...(capture.customerId ? { customerId: capture.customerId } : {}), ...(capture.inquiryId ? { inquiryId: capture.inquiryId } : {}), ...(capture.caseId ? { caseId: capture.caseId } : {}), returnTo })}`;
  const send = async (files: FileList | null) => {
    const f = files?.[0];
    if (!f) return;
    setError("");
    try {
      const p = await prepareFile(f);
      const fd = new FormData();
      fd.set("file", p.file, p.file.name);
      if (p.thumb) fd.set("thumb", p.thumb, "thumb.jpg");
      if (p.takenAt) fd.set("takenAt", p.takenAt);
      fd.set("returnTo", returnTo);
      fd.set("eventId", eventId);
      if (capture.inquiryId) fd.set("inquiryId", capture.inquiryId);
      if (capture.customerId) fd.set("customerId", capture.customerId);
      if (capture.caseId) fd.set("caseId", capture.caseId);
      start(async () => {
        await captureCaseQuote(fd);
      });
    } catch {
      setError("写真を読み込めませんでした。もう一度撮影してください。");
    } finally {
      if (cam.current) cam.current.value = "";
      if (pick.current) pick.current.value = "";
    }
  };
  return (
    <div className="px-3 py-2.5" data-testid="case-capture">
      {pending ? (
        <p className="flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs font-medium text-accent-ink" aria-live="polite">
          <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
          見積書を AI で読み取っています (20〜40 秒)。終わると見積の作成の画面が開きます…
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <label className={clsx(buttonClass("primary", "md"), "cursor-pointer")}>
            <Camera />
            手書きの見積書を撮影
            <input ref={cam} type="file" accept="image/*" capture="environment" className="sr-only" onChange={(e) => send(e.target.files)} />
          </label>
          <label className={clsx(buttonClass("secondary", "sm"), "cursor-pointer")}>
            <FileImage />
            写真・PDF を選ぶ
            <input ref={pick} type="file" accept="image/*,application/pdf,.pdf" className="sr-only" onChange={(e) => send(e.target.files)} />
          </label>
          <Link href={manual} className={buttonClass("secondary", "sm")} data-testid="case-quote-manual">
            <Keyboard />
            手入力で見積を作成
          </Link>
        </div>
      )}
      {capture.placeholder && (
        <p className="mb-1.5 rounded-lg bg-warn-soft px-3 py-2 text-[11px] leading-relaxed text-warn-ink" data-testid="case-capture-placeholder">
          この案件のお客様は予定表から仮に登録したお客様です (名字と地区だけ)。見積書を撮影すると、読み取ったお名前・電話・住所で「既存のお客様に紐付ける」か「新しいお客様として登録する」を選べます (住所が一致するお客様を先に出します)。そのあと見積・受注を登録すると、この予定にそのままつながります (予定は増えません)。
        </p>
      )}
      <p className="mt-1.5 text-[11px] leading-relaxed text-ink-3">撮影すると AI が品名・数量・単価・引取日・納品日を読み取り (読めない行も空の行で残します)、この案件の見積の作成の画面を開きます。手入力はシステムの見積書の書式に直接入力します。どちらも保存すると、この予定表に戻ります。</p>
      {error && <p className="mt-1 text-[11px] text-critical-ink">{error}</p>}
    </div>
  );
}

/** 領収書の画面 (発行・印刷・宛名と内訳の修正・取り消し。戻り先 = この予定の小さな画面) */
const receiptPage = (orderId: string, returnTo: string) => `/orders/${orderId}/receipt?returnTo=${encodeURIComponent(returnTo)}`;

/**
 * 帳票の「領収書」(お客様のご要望 2026-11-30「予定表の帳票の領収書について、領収書ボタンも設置 (売上確定・請求書発行)」):
 * 発行済みなら印刷 + 宛名・内訳を直す、まだなら「領収書を発行」(領収書の画面。請求書がまだなければその画面から売上確定・請求書発行へ)
 */
function ReceiptButton({ receipt, invoice, confirmed, returnTo }: { receipt: NonNullable<NonNullable<QuickWork["docs"]>["receipt"]>; invoice?: NonNullable<QuickWork["docs"]>["invoice"]; confirmed: boolean; returnTo: string }) {
  const active = receipt.issued.filter((r) => r.status === "issued").at(-1);
  const page = receiptPage(receipt.orderId, returnTo);
  if (active)
    return (
      <div className="flex flex-col gap-1" data-testid="case-receipt">
        <PdfLink href={`/api/pdf/receipts/${active.id}`} returnTo={returnTo} className={clsx(buttonClass(active.outputs ? "secondary" : "primary", "md"), "justify-center")}>
          <ReceiptIcon />
          領収書 {active.number} {yen(active.amount)}
        </PdfLink>
        <Link href={active.canEdit ? `${page}&edit=${active.id}#rc-${active.id}` : page} className={clsx("text-center text-[11px] hover:underline", active.nameHint ? "font-semibold text-warn-ink" : "text-accent")} data-testid="case-receipt-fix">
          {active.nameHint ? `宛名が名字だけのようです (${active.addressee}) → 直す` : active.canEdit ? "宛名・内訳・金額を直す" : "領収書の画面"}
        </Link>
        <ReissuePrintLink receiptId={active.id} returnTo={returnTo} className="text-center" />
      </div>
    );
  return (
    <Link href={page} className={clsx(buttonClass(invoice && confirmed && receipt.wanted ? "primary" : "secondary", "md"), "justify-center")} data-testid="case-receipt">
      <ReceiptIcon />
      {invoice ? `領収書を発行${receipt.wanted ? "" : " (ご希望のとき)"}` : "領収書 (売上確定のあと)"}
    </Link>
  );
}

/** ポスティングの今の内容 (入れた人・日時。売上確定の画面にこの内容が入る) */
function PostingStatus({ entry }: { entry: NonNullable<QuickWork["posting"]> }) {
  return entry.done ? (
    <p className="mb-2 text-xs text-ink">
      {entry.stageLabel ? `${entry.stageLabel}: ` : ""}
      {entry.label}
      {entry.area ? ` · ${entry.area}` : ""}
      {entry.date ? ` · ${entry.date.slice(5).replace("-", "/")}` : ""}
      <span className="ml-1 text-[11px] text-ink-3">
        (入力: {entry.by}
        {entry.at ? ` ${new Date(entry.at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : ""})
      </span>
    </p>
  ) : (
    <p className="mb-2 text-[11px] text-ink-2">配った人が枚数を入れておくと、売上確定・請求書発行のときにそのまま入ります (電話での確認は不要です)。配っていなければ「配れてない」を選んでください。</p>
  );
}

export function CaseWorkSection({ work, order, eventId, returnTo: listReturn, onReload }: { work: QuickWork; order?: CasePanel["order"]; eventId: string; returnTo: string; onReload: () => void }) {
  // 保存のあとは同じ予定の小さな画面を開き直す (結果 = 受注・領収書の印刷などをその場で続けられるように)
  const returnTo = reopenHref(listReturn, eventId);
  const t = work.toOrder;
  const docs = work.docs;
  const files = work.files;
  const [orderOpen, setOrderOpen] = useState(false);
  const ordered = order?.ordered ?? Boolean(work.order);
  // 「受注登録する」: 見積があれば下の「受注にする」を開く、なければ手書きの見積書の撮影へ (お客様のご要望 2026-11-28「■7」)
  const goOrder = () => {
    if (t) {
      setOrderOpen(true);
      setTimeout(() => document.getElementById("case-to-order")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    } else document.querySelector<HTMLElement>("[data-testid='case-capture']")?.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  return (
    <div className="@container mb-3 overflow-hidden rounded-xl border border-accent/30 bg-panel" data-testid="event-quick-work">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-accent-soft/40 px-3 py-1.5">
        <span className="text-xs font-semibold text-ink">この案件で</span>
        <span className="text-[11px] text-ink-3">{work.caseLabel}</span>
        <span className="ml-auto flex flex-wrap gap-2 text-[11px]">
          {work.quote && (
            <Link href={work.quote.href} className="text-accent hover:underline">
              見積 {work.quote.number} ({work.quote.status})
            </Link>
          )}
          {work.order && (
            <Link href={work.order.href} className="text-accent hover:underline">
              受注 {work.order.number} ({work.order.status})
            </Link>
          )}
        </span>
      </div>

      {/* 受注済みか未受注か (お客様のご要望 2026-11-28「■7 受注登録漏れの防止」) */}
      {ordered ? (
        <p className="flex flex-wrap items-center gap-1.5 border-b border-line bg-good-soft/50 px-3 py-1.5 text-xs font-semibold text-good-ink" data-testid="case-ordered">
          <CircleCheck className="h-4 w-4" aria-hidden />
          受注済み {order?.number ?? work.order?.number}
          {work.order?.status ? <span className="font-normal">({work.order.status})</span> : null}
        </p>
      ) : (
        <div className="border-b border-critical/30 bg-critical-soft/40 px-3 py-2" data-testid="case-unordered">
          <p className="flex flex-wrap items-center gap-1.5 text-sm font-bold text-critical-ink">
            <CircleAlert className="h-4 w-4" aria-hidden />
            未受注
            {order?.warn && <span className="text-xs font-semibold">{order.warn}</span>}
          </p>
          {(t || work.capture) && (
            <button type="button" onClick={goOrder} className={clsx(buttonClass("primary", "md"), "mt-1.5 w-full justify-center")} data-testid="case-order-now">
              <ClipboardCheck />
              受注登録する{t ? ` (${yen(t.total)})` : " (手書きの見積書を撮影して)"}
            </button>
          )}
          {!t && work.capture && <p className="mt-1 text-[11px] text-ink-2">受注は見積から登録します。手書きの見積書を撮影すると、読み取った内容で見積を作り、そのまま受注 (引取・納品の日程つき) まで登録できます。</p>}
          {work.orderBlocked && <p className="mt-1 text-[11px] text-ink-2">{work.orderBlocked}</p>}
        </div>
      )}

      {/* 帳票 (見積書・納品書・売上確定・請求書発行) はいつも開いて上に (お客様のご要望 2026-11-28「■8」) */}
      {docs && (docs.quote?.canPrint || docs.quote?.canEdit || docs.delivery?.canPrint || docs.invoice?.canPrint || docs.sales || docs.receipt) && (
        <div className="border-b border-line bg-accent-soft/20 px-3 py-2.5" data-testid="case-docs-main">
          <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold text-ink">
            <Printer className="h-4 w-4 text-accent" aria-hidden />
            帳票
          </p>
          <div className="grid grid-cols-1 gap-2 @md:grid-cols-2">
            {docs.sales && !docs.sales.confirmed && docs.sales.canUse && (
              <Link href={`/orders/${docs.sales.orderId}/sales?returnTo=${encodeURIComponent(returnTo)}`} className={clsx(buttonClass("primary", "md"), "justify-center @md:col-span-2")} data-testid="case-sales">
                <ClipboardCheck />
                {docs.sales.batch || docs.invoice ? "売上確定" : "売上確定・請求書発行"} ({yen(docs.sales.total)})
              </Link>
            )}
            {docs.invoice && docs.invoice.canPrint && (
              <PdfLink href={`/api/pdf/invoices/${docs.invoice.id}`} returnTo={returnTo} className={clsx(buttonClass(docs.sales?.confirmed ? "primary" : "secondary", "md"), "justify-center")} testId="case-invoice">
                <FileText />
                請求書 {docs.invoice.number} {yen(docs.invoice.total)}
              </PdfLink>
            )}
            {/* 領収書 (お客様のご要望 2026-11-30「領収書ボタンも設置」。発行・宛名と内訳の修正は領収書の画面 /orders/<ID>/receipt) */}
            {docs.receipt && <ReceiptButton receipt={docs.receipt} invoice={docs.invoice} confirmed={Boolean(docs.sales?.confirmed)} returnTo={returnTo} />}
            {docs.quote && docs.quote.canPrint && (
              <PdfLink href={`/api/pdf/quotes/${docs.quote.id}`} returnTo={returnTo} className={clsx(buttonClass("secondary", "md"), "justify-center")}>
                <FileText />
                見積書 {docs.quote.number}
                {docs.quote.draft ? " (承認前)" : ""}
              </PdfLink>
            )}
            {/* 見積書の修正 (編集の画面へ。保存するとこの予定表の画面に戻る。お客様のご要望 2026-12-11「■10」) */}
            {docs.quote && docs.quote.canEdit && (
              <Link href={`/quotes/${docs.quote.id}/edit?returnTo=${encodeURIComponent(returnTo)}`} className={clsx(buttonClass("secondary", "md"), "justify-center")} data-testid="case-quote-edit">
                <PenLine />
                見積書を修正
              </Link>
            )}
            {docs.delivery && docs.delivery.canPrint && (
              <PdfLink href={`/api/pdf/delivery/${docs.delivery.orderId}`} returnTo={returnTo} className={clsx(buttonClass("secondary", "md"), "justify-center")} testId="case-delivery-note">
                <FileText />
                納品書
              </PdfLink>
            )}
            {docs.sales?.confirmed && docs.sales.canUse && (
              <Link href={`/orders/${docs.sales.orderId}/sales?returnTo=${encodeURIComponent(returnTo)}`} className={clsx(buttonClass("ghost", "sm"), "justify-center")} data-testid="case-sales-fix">
                修正 (内容・金額・担当{docs.sales.posting ? "・ポスティング" : ""})
              </Link>
            )}
          </div>
          {/* お客様へ送る (FAX・メール・LINE。送信先は顧客情報から・FAX の送付状とメールの文面は自動。お客様のご要望 2026-12-13「■3」) */}
          {((docs.quote && docs.quote.canPrint && !docs.quote.draft) || (docs.invoice && docs.invoice.canPrint) || (docs.delivery && docs.delivery.canPrint)) && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="case-docs-send">
              <span className="flex items-center gap-1 text-[11px] font-semibold text-ink-2">
                <Send className="h-3.5 w-3.5 text-accent" aria-hidden />
                FAX・メール・LINE で送る:
              </span>
              {docs.quote && docs.quote.canPrint && !docs.quote.draft && (
                <Link href={`/docs/send?doc=q:${docs.quote.id}&back=${encodeURIComponent(returnTo)}`} className={buttonClass("secondary", "sm")} data-testid="case-send-quote">
                  見積書
                </Link>
              )}
              {docs.invoice && docs.invoice.canPrint && (
                <Link href={`/docs/send?doc=i:${docs.invoice.id}&back=${encodeURIComponent(returnTo)}`} className={buttonClass("secondary", "sm")} data-testid="case-send-invoice">
                  請求書
                </Link>
              )}
              {docs.delivery && docs.delivery.canPrint && (
                <Link href={`/docs/send?doc=d:${docs.delivery.orderId}&back=${encodeURIComponent(returnTo)}`} className={buttonClass("secondary", "sm")} data-testid="case-send-delivery">
                  納品書
                </Link>
              )}
            </div>
          )}
          {docs.sales && !docs.sales.canUse && docs.sales.reason && <p className="mt-1 text-[11px] text-ink-3">{docs.sales.reason}</p>}
          {docs.sales?.confirmed && docs.sales.batch && !docs.invoice && <p className="mt-1 text-[11px] text-ink-3">売上確定済み。まとめ請求のお客様のため、請求書は締め日にまとめて発行します。</p>}
          {(docs.quote?.outputs || docs.invoice?.outputs || docs.delivery?.outputs) ? (
            <p className="mt-1 text-[10px] text-ink-3">
              出力の回数: {[docs.quote?.outputs ? `見積書 ${docs.quote.outputs}` : "", docs.delivery?.outputs ? `納品書 ${docs.delivery.outputs}` : "", docs.invoice?.outputs ? `請求書 ${docs.invoice.outputs}` : ""].filter(Boolean).join("・")} 回
            </p>
          ) : null}
        </div>
      )}

      {/* カード・PayPay の決済の確認 (決済会社の明細・お知らせで確かめた入金か) と、カードの加盟店控えの撮影 (src/lib/cashless/match.ts) */}
      {work.cashless && (
        <div className="border-b border-line px-3 py-2" data-testid="case-cashless">
          {work.cashless.label && (
            <p className={clsx("flex items-center gap-1.5 text-xs font-bold", work.cashless.state === "confirmed" ? "text-good-ink" : "text-warn-ink")}>
              {work.cashless.state === "confirmed" ? <CircleCheck className="h-4 w-4" aria-hidden /> : <CreditCard className="h-4 w-4" aria-hidden />}
              {work.cashless.label}
            </p>
          )}
          {work.cashless.detail && <p className="mt-0.5 text-[11px] text-ink-3">{work.cashless.detail}</p>}
          {(work.cashless.slipInvoiceId || work.cashless.slipOrderId) && (
            <Link href={`/finance/card-slip?${work.cashless.slipInvoiceId ? `invoice=${work.cashless.slipInvoiceId}` : `order=${work.cashless.slipOrderId}`}&returnTo=${encodeURIComponent(returnTo)}`} className={clsx(buttonClass("secondary", "sm"), "mt-1.5")} data-testid="case-card-slip">
              <Camera />
              カードの控えを撮影して記録
            </Link>
          )}
        </div>
      )}

      {/* 請求書・領収書まとめ印刷 (お客様のご要望 2026-12-07「■2」: ポスティングの上に置き、押すとすぐ「帳票をまとめて印刷」の画面へ。戻るとこの予定の小さな画面) */}
      {docs && (
        <div className="border-b border-line px-3 py-2">
          <Link href={`${docs.batchHref}&returnTo=${encodeURIComponent(returnTo)}`} className={clsx(buttonClass("secondary", "md"), "w-full justify-center")} data-testid="case-batch-print">
            <Printer />
            請求書・領収書まとめ印刷
          </Link>
        </div>
      )}

      {/* ポスティング (お客様のご要望 2026-12-01「■2」: 実際に配った現場の担当者がその場で入れる。売上確定・請求書発行の画面にそのまま入る) */}
      {work.posting && (
        <Block
          id="case-posting"
          title="ポスティング (チラシの配布)"
          icon={<Newspaper className="h-3.5 w-3.5 text-accent" aria-hidden />}
          testId="case-posting"
          defaultOpen={!work.posting.done && work.posting.canEdit}
          badge={
            work.posting.done ? (
              <span className="rounded bg-good-soft px-1.5 py-0.5 text-[11px] font-normal text-good-ink">入力済み</span>
            ) : (
              <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[11px] font-normal text-warn-ink">未入力</span>
            )
          }
        >
          <PostingStatus entry={work.posting} />
          {work.posting.pickup && (
            <p className="mb-2 text-[11px] text-ink-2" data-testid="pickup-posting-status">
              引取時のポスティング: {work.posting.pickup.done ? work.posting.pickup.label : "未登録"}
            </p>
          )}
          {work.posting.canEdit ? (
            <PostingEntryForm entry={work.posting} returnTo={returnTo} via="schedule" />
          ) : (
            work.posting.reason && <p className="text-[11px] text-ink-3">{work.posting.reason}</p>
          )}
        </Block>
      )}

      {work.capture &&
        (work.capture.additional ? (
          // 見積・受注のある案件の別の見積 (追加工事・別の案)。いつもは閉じておく
          <details className="border-b border-line" data-testid="case-capture-more">
            <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-accent hover:bg-subtle/60">＋ この案件に別の見積を作る (追加工事・仕様や金額の違う案)</summary>
            <CaptureQuote eventId={eventId} returnTo={returnTo} capture={work.capture} />
          </details>
        ) : (
          <CaptureQuote eventId={eventId} returnTo={returnTo} capture={work.capture} />
        ))}

      {t && (
        <Block id="case-to-order" open={orderOpen} onToggle={setOrderOpen} title={t.onsite ? "現場で受注にする (日程も一緒に登録)" : "受注にする (日程も一緒に登録)"} icon={<ClipboardCheck className="h-3.5 w-3.5 text-accent" aria-hidden />} testId="case-to-order" badge={<span className="text-[11px] font-normal text-ink-2 tnum">{yen(t.total)}</span>}>
          <QuoteToOrderForm plan={t} returnTo={returnTo} />
        </Block>
      )}
      {work.orderBlocked && ordered && <p className="border-t border-line px-3 py-2 text-[11px] text-ink-3">{work.orderBlocked}</p>}

      {files && (
        <Block title={`資料・写真 (図面・採寸図・施工前後)${files.items.length ? ` ${files.items.length + files.more} 件` : ""}`} icon={<ImagePlus className="h-3.5 w-3.5 text-accent" aria-hidden />} testId="case-files" defaultOpen>
          {/* フォルダを作って整理できる (お客様のご要望 2026-12-13「■6」) */}
          <AttachmentsPanel
            items={files.items}
            folders={files.folders}
            uploader={files.canAdd ? { parentType: files.parentType, parentId: files.parentId, accept: files.accept, categories: true, note: `${files.parentLabel}に登録します。写真は自動で縮小します。登録済みの図面は写真を押して「書き込む」で番号・線を書けます。` } : undefined}
            deleteAction={deleteAttachment}
            returnTo={returnTo}
            onChanged={onReload}
          />
          {files.more > 0 && <p className="mt-1 text-[11px] text-ink-3">ほか {files.more} 件は案件の画面で見られます。</p>}
        </Block>
      )}

      {docs?.receipt && (
        <Block title="領収書 (発行する・しない・発行済みの一覧)" icon={<ReceiptIcon className="h-3.5 w-3.5 text-accent" aria-hidden />} testId="case-docs">
          <div className="space-y-2.5 text-xs">
            {docs.receipt && (
              <div className="space-y-1.5 rounded-lg border border-line p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ReceiptIcon className="h-3.5 w-3.5 text-ink-3" aria-hidden />
                  <span className="font-semibold text-ink">領収書</span>
                  <span className={docs.receipt.wanted ? "text-good-ink" : "text-ink-3"}>{docs.receipt.wanted ? "発行する" : "発行しない"}</span>
                  <span className="text-[11px] text-ink-3">({docs.receipt.reason})</span>
                  {docs.receipt.canSetWanted && (
                    <form action={setReceiptWanted.bind(null, docs.receipt.orderId)} className="ml-auto flex items-center gap-1">
                      <input type="hidden" name="returnTo" value={returnTo} />
                      <select name="wanted" defaultValue={docs.receipt.auto ? "" : docs.receipt.wanted ? "1" : "0"} className="field h-8 w-auto py-0.5 text-xs" aria-label="領収書を発行するか">
                        <option value="">自動 (支払方法から)</option>
                        <option value="1">発行する</option>
                        <option value="0">発行しない</option>
                      </select>
                      <button type="submit" className="rounded px-1.5 py-1 text-[11px] text-accent hover:bg-accent-soft">
                        変える
                      </button>
                    </form>
                  )}
                </div>
                {docs.receipt.checks.map((c) => (
                  <p key={c.text} className={c.tone === "warn" ? "text-[11px] text-warn-ink" : "text-[11px] text-ink-2"}>
                    {c.tone === "warn" ? "⚠ " : ""}
                    {c.text}
                  </p>
                ))}
                {docs.receipt.issued.length > 0 && (
                  <ul className="space-y-1">
                    {docs.receipt.issued.map((r) => (
                      <li key={r.id} className="flex flex-wrap items-center gap-2">
                        <span className="font-mono">{r.number}</span>
                        <span className="tnum">{yen(r.amount)}</span>
                        <span className="text-ink-3">{r.parts}</span>
                        {r.status === "issued" && (
                          <span className={r.nameHint ? "rounded bg-warn-soft px-1 text-warn-ink" : "text-ink-3"}>
                            宛名 {r.addressee}
                            {r.nameHint ? " (名字だけ?)" : ""}
                          </span>
                        )}
                        {r.canEdit && (
                          <Link href={`${receiptPage(docs.receipt!.orderId, returnTo)}&edit=${r.id}#rc-${r.id}`} className="text-[11px] text-accent hover:underline" data-testid="case-receipt-edit">
                            宛名・内訳を直す
                          </Link>
                        )}
                        {r.status === "void" ? (
                          <span className="text-critical-ink">取り消し</span>
                        ) : (
                          <PdfLink href={`/api/pdf/receipts/${r.id}`} returnTo={returnTo} className={clsx(buttonClass(r.outputs ? "secondary" : "primary", "sm"), "ml-auto")}>
                            <Printer />
                            {r.outputs ? "もう一度印刷" : "印刷"}
                          </PdfLink>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {docs.receipt.form ? (
                  <ReceiptForm {...docs.receipt.form} returnTo={returnTo} today={new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" })} compact />
                ) : (
                  !docs.invoice && <p className="text-[11px] text-ink-3">請求書を発行すると、領収書を発行できます。</p>
                )}
                {docs.invoice && (
                  <Link href={receiptPage(docs.receipt.orderId, returnTo)} className="inline-flex text-[11px] text-accent hover:underline">
                    領収書の修正・取り消し・入金の記録・出力の記録は領収書の画面で
                  </Link>
                )}
              </div>
            )}
          </div>
        </Block>
      )}

    </div>
  );
}
