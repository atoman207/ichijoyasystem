import type { Metadata } from "next";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { Mail, MessageCircle, Printer } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStores, canSendFax } from "@/lib/auth/permissions";
import { defaultVia, docSendHref, parseSendDoc, sendDocInfo } from "@/lib/doc-send";
import { faxConnection } from "@/lib/fax/adapter";
import { lineConfig, mailConfig } from "@/lib/notify/config";
import { sendDocumentMessage } from "@/lib/actions/documents";
import { isSitePath } from "@/lib/site-path";
import { yen } from "@/lib/format";
import { Button, Card, CardHeader, Field, Flash, Input, Note, PageHeader, Textarea, buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { PdfLink } from "@/components/features/PdfLink";
import { FaxConnectionNote } from "@/components/fax/FaxParts";
import { FaxSendForm } from "@/components/fax/FaxSendForm";

export const metadata: Metadata = { title: "帳票を送る" };

type SP = Record<string, string | undefined>;
type Via = "fax" | "email" | "line";

const VIA_LABEL: Record<Via, string> = { fax: "FAX", email: "メール", line: "LINE" };
const VIA_ICON = { fax: Printer, email: Mail, line: MessageCircle } as const;

/**
 * 帳票の送信 (お客様のご要望 2026-12-13「■3」「■4」): 見積書・請求書・納品書・領収書を FAX・メール・LINE のどれでも、この 1 つの画面から送る。
 * /docs/send?doc=<q:見積 | i:請求書 | d:受注 = 納品書 | r:領収書>&via=<fax|email|line>&back=<戻る画面>
 * - 送信先は顧客情報から自動で入る (src/lib/doc-send.ts)。違うときはその場で直すか、顧客情報を直す
 * - FAX は送付状 (頭紙) を自動で作って 1 枚目に付ける (件名・本文は直せる)。メール・LINE の件名・本文も帳票の種類と内容から自動で作る
 * - 送ったら案件の「やりとり」・送信履歴に残り、見積は「送付済」、請求書は「送付済み」になる
 */
export default async function DocSendPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const target = parseSendDoc(sp.doc);
  if (!target) redirect(`/?err=${encodeURIComponent("送る帳票が見つかりません。")}`);
  const info = sendDocInfo(db, user, target);
  if ("error" in info) redirect(`/?err=${encodeURIComponent(info.error)}`);
  const back = isSitePath(sp.back) ? sp.back! : info.backHref;
  const via: Via = sp.via === "fax" || sp.via === "email" || sp.via === "line" ? sp.via : defaultVia(info);
  const here = docSendHref(target, via, back);
  const mail = Boolean(mailConfig());
  const line = Boolean(lineConfig());
  const conn = faxConnection();
  const live = conn.mode === "mock" || conn.mode === "live";
  const customer = info.customer;
  const editCustomer = customer ? `/customers/${customer.id}/edit?returnTo=${encodeURIComponent(here)}` : undefined;
  const r = info.recipients;

  const recipientRow = (v: Via, value?: string, from?: string, note?: string) => {
    const Icon = VIA_ICON[v];
    return (
      <li key={v} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <Icon className="h-3.5 w-3.5 shrink-0 self-center text-ink-3" aria-hidden />
        <span className="w-14 shrink-0 text-ink-2">{VIA_LABEL[v]}</span>
        {value ? (
          <>
            <span className="tnum font-medium text-ink">{value}</span>
            <span className="text-[11px] text-ink-3">({from})</span>
          </>
        ) : (
          <span className="text-ink-3">{note ?? "顧客情報に登録がありません"}</span>
        )}
      </li>
    );
  };

  return (
    <div>
      <Flash err={sp.err} />
      <PageHeader
        title={`${info.label}を送る (FAX・メール・LINE)`}
        description="送る方法を選んでください。送信先は顧客情報から自動で入り、件名・本文 (FAX は送付状) も帳票の内容から自動で作ります。必要なら直してから送ってください"
        back={{ href: back, label: "戻る" }}
      />

      <Card className="mb-4">
        <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2">
          <div className="space-y-1 text-sm">
            <p className="text-xs text-ink-3">送る帳票</p>
            <p className="font-semibold text-ink">
              {info.label} {info.number}
              {info.sentNote && <span className="ml-2 rounded bg-good-soft px-1.5 py-0.5 text-[11px] font-normal text-good-ink">{info.sentNote}</span>}
            </p>
            {info.title && <p className="text-ink-2">{info.title}</p>}
            <p className="tnum text-ink-2">合計 {yen(info.total)} (税込)</p>
            <p className="text-ink-2">
              宛名: {info.addressee}
              {customer && (
                <Link href={`/customers/${customer.id}`} className="ml-2 text-xs text-accent hover:underline">
                  顧客情報を開く
                </Link>
              )}
            </p>
            <PdfLink href={info.pdfHref} returnTo={here} className={buttonClass("ghost", "sm")}>
              PDF を確認する
            </PdfLink>
          </div>
          <div className="text-sm">
            <p className="mb-1 text-xs text-ink-3">お客様の送信先 (顧客情報から自動で入ります)</p>
            <ul className="space-y-1" data-testid="doc-send-recipients">
              {recipientRow("fax", r.fax?.value, r.fax?.from)}
              {recipientRow("email", r.email?.value, r.email?.from)}
              {recipientRow("line", r.line?.value, r.line?.from, r.lineNote ? "LINE のユーザー ID が未登録" : undefined)}
            </ul>
            {editCustomer && (
              <Link href={editCustomer} className="mt-2 inline-block text-xs text-accent hover:underline">
                送信先 (FAX 番号・メールアドレス・LINE) を顧客情報に登録・変更する
              </Link>
            )}
          </div>
        </div>
      </Card>

      {info.sendBlock && (
        <div className="mb-4">
          <Note tone="warn">{info.sendBlock}</Note>
        </div>
      )}

      {/* 送る方法のタブ */}
      <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="送る方法">
        {(["fax", "email", "line"] as Via[]).map((v) => {
          const Icon = VIA_ICON[v];
          const active = v === via;
          return (
            <Link
              key={v}
              href={docSendHref(target, v, back)}
              role="tab"
              aria-selected={active}
              data-testid={`doc-send-tab-${v}`}
              className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-semibold ${active ? "border-accent bg-accent-soft text-accent-ink" : "border-line bg-panel text-ink-2 hover:bg-subtle"}`}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {VIA_LABEL[v]}で送る
            </Link>
          );
        })}
      </div>

      {via === "fax" && (
        <Card>
          <CardHeader title={`${info.label}を FAX で送る`} description="送付状 (頭紙) は自動で作って 1 枚目に付けます。「送る内容を確かめる」で、送付状を含めた FAX の内容 (1 つの PDF) を確かめられます。図面・写真などのファイルも一緒に送れます" />
          <div className="mb-3">
            <FaxConnectionNote />
          </div>
          {!live && (
            <div className="mb-3">
              <Note tone="warn">FAX サービスにつながるまでは、このシステムからは送信しません。「FAX 機で送る」を押すと、送付状と帳票を 1 つにまとめた PDF と送信の記録を残します。PDF を印刷して FAX 機で送ってください。</Note>
            </div>
          )}
          {!canSendFax(user) ? (
            <Note tone="warn">FAX を送る権限がありません。</Note>
          ) : info.sendBlock ? (
            <p className="text-sm text-ink-3">上の理由のため、この帳票はまだ送れません。</p>
          ) : (
            <FaxSendForm
              sendKey={randomUUID()}
              live={live}
              back={here}
              docs={[{ ref: info.ref, label: `${info.label} ${info.number}${info.title ? ` (${info.title})` : ""}` }]}
              suppliers={[]}
              initial={{ to: r.fax?.value ?? "", toName: info.addressee, supplierId: "", customerId: customer?.id ?? "", orderId: info.orderId ?? "", storeId: canSeeAllStores(user) ? info.storeId : user.storeId, subject: `${info.label} ${info.number}` }}
              customerLabel={customer ? `${customer.code} ${customer.name}` : undefined}
              stores={canSeeAllStores(user) ? db.stores.map((s) => ({ id: s.id, name: s.name })) : undefined}
              cover={{ on: true, subject: info.texts.coverSubject, body: info.texts.coverBody }}
              hideSuppliers
            />
          )}
        </Card>
      )}

      {via === "email" && (
        <Card>
          <CardHeader title={`${info.label}をメールで送る`} description="PDF を添付して送ります。送信元は会社のメールアドレスです。件名・本文は帳票の内容から自動で作っています" />
          {!mail ? (
            <Note tone="warn">メールの送信設定がありません (設定 → 外部連携・AI)。郵送・手渡しで送った場合は、案件の画面の「やりとり」に記録してください。</Note>
          ) : info.sendBlock ? (
            <p className="text-sm text-ink-3">上の理由のため、この帳票はまだ送れません。</p>
          ) : (
            <form action={sendDocumentMessage} className="space-y-3" data-testid="doc-send-mail">
              <NoEnterSubmit />
              <input type="hidden" name="doc" value={info.ref} />
              <input type="hidden" name="channel" value="email" />
              <input type="hidden" name="back" value={back} />
              <input type="hidden" name="errorTo" value={here} />
              <Field label="宛先 (メールアドレス)" required hint={r.email ? `${r.email.from}から入れました` : "顧客情報にメールアドレスがありません。入力するか、顧客情報に登録してください"}>
                <Input name="to" type="email" defaultValue={r.email?.value ?? ""} required placeholder="例: customer@example.com" data-testid="doc-send-mail-to" />
              </Field>
              <Field label="件名">
                <Input name="subject" defaultValue={info.texts.mailSubject} maxLength={150} />
              </Field>
              <Field label="本文" required>
                <Textarea name="message" defaultValue={info.texts.mailBody} rows={16} required maxLength={4000} />
              </Field>
              <p className="text-xs text-ink-3">添付: {info.label}_{info.number}.pdf (画面の PDF と同じ内容)</p>
              <Button type="submit" data-testid="doc-send-mail-submit">
                メールで送信する
              </Button>
            </form>
          )}
        </Card>
      )}

      {via === "line" && (
        <Card>
          <CardHeader title={`${info.label}を LINE で送る`} description="会社の LINE 公式アカウントから送ります。メッセージの最後に PDF を開くリンク (14 日間有効) を自動で付けます" />
          {!line ? (
            <Note tone="warn">LINE の送信設定がありません (設定 → 外部連携・AI)。</Note>
          ) : info.sendBlock ? (
            <p className="text-sm text-ink-3">上の理由のため、この帳票はまだ送れません。</p>
          ) : (
            <form action={sendDocumentMessage} className="space-y-3" data-testid="doc-send-line">
              <NoEnterSubmit />
              <input type="hidden" name="doc" value={info.ref} />
              <input type="hidden" name="channel" value="line" />
              <input type="hidden" name="back" value={back} />
              <input type="hidden" name="errorTo" value={here} />
              {r.lineNote && <Note tone="warn">{r.lineNote}</Note>}
              <Field label="宛先 (LINE のユーザー ID)" required hint={r.line ? `${r.line.from}から入れました` : "お客様が会社の LINE 公式アカウントを友だち追加すると、顧客情報に登録できます"}>
                <Input name="to" defaultValue={r.line?.value ?? ""} required placeholder="U から始まる 33 文字" data-testid="doc-send-line-to" />
              </Field>
              <Field label="メッセージ" required>
                <Textarea name="message" defaultValue={info.texts.lineBody} rows={14} required maxLength={4000} />
              </Field>
              <p className="text-xs text-ink-3">メッセージの最後に「{info.label} (PDF): https://…」と、リンクの有効期限を付けて送ります。</p>
              <Button type="submit" data-testid="doc-send-line-submit">
                LINE で送信する
              </Button>
            </form>
          )}
        </Card>
      )}
    </div>
  );
}
