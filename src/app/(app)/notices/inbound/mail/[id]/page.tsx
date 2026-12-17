import type { Metadata } from "next";
import { Mail, Paperclip } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageMailSenders } from "@/lib/auth/permissions";
import { mailAccess } from "@/lib/inbound/mail-access";
import { loadMailMessage } from "@/lib/inbound/mail-view";
import { MAIL_SENDER_KINDS, MAIL_SENDER_KIND_LABEL } from "@/lib/inbound/senders";
import { blockMailSender, receptionFromMail, saveMailSender } from "@/lib/actions/inbound";
import { isSitePath } from "@/lib/site-path";
import { registerMailToCase } from "@/lib/actions/mail-case";
import { caseOptionsForCustomer } from "@/lib/case-choice";
import { personsOf } from "@/lib/customer-contacts";
import { toDateKey } from "@/lib/format";
import { CaseRegisterPanel, type CaseRegisterCandidate } from "@/components/features/CaseRegisterPanel";
import { fmtDateTime } from "@/lib/format";
import { QuoteFileViewer } from "@/components/costing/QuoteFileViewer";
import { Button, Card, CardHeader, EmptyState, Input, LinkButton, Note, PageHeader, Select } from "@/components/ui";

export const metadata: Metadata = { title: "届いたメール" };
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * 届いたメールの全文と添付ファイル (お客様のご要望 2026-12-14「■2」)。メールボックスから読み取り専用で読む (src/lib/inbound/mail-view.ts)。
 * 見られるのは「届いたメッセージ」で見られる人と、登録のない差出人のメールは本部・管理者 (mail-access.ts)
 */
export default async function InboundMailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ returnTo?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const acc = mailAccess(db, user, id);
  const list = acc?.waiting ? "/notices/inbound/check" : "/notices/inbound?channel=email";
  const back = sp.returnTo && isSitePath(sp.returnTo) ? sp.returnTo : list;
  if (!acc)
    return (
      <div className="max-w-4xl space-y-4">
        <PageHeader title="届いたメール" actions={<LinkButton href="/notices/inbound" size="sm" variant="secondary">届いたメッセージ</LinkButton>} />
        <Card><EmptyState title="このメールは表示できません" description="表示の期間 (30 日) が過ぎたか、見る権限がないメールです。" /></Card>
      </div>
    );
  const got = await loadMailMessage(id, { fromAddress: acc.fromAddress, at: acc.at });
  const m = got.ok ? got.mail : undefined;
  const url = `/api/inbound/mail/${encodeURIComponent(id)}`;
  const viewable = (f: { type: string; name: string }) => f.type === "application/pdf" || /\.pdf$/i.test(f.name) || /^image\/(jpeg|png|webp|gif)$/.test(f.type);
  const files = (m?.files ?? []).map((f, i) => ({ ...f, i, pdf: f.type === "application/pdf" || /\.pdf$/i.test(f.name) }));
  const shown = files.filter(viewable);
  const self = `/notices/inbound/mail/${id}`;
  const manage = Boolean(acc.waiting) && canManageMailSenders(user);
  const received = db.documents.some((d) => d.id === `doc_${id}`.slice(0, 80));
  // 案件へ登録 (お客様のご要望 2026-12-17「■6」): 押したときに出す候補 = 差出人のアドレスのお客様 (お客様・先方の担当者のメール) の案件
  const addr = (acc.fromAddress ?? "").trim().toLowerCase();
  const senders = addr ? db.customers.filter((c) => (c.email ?? "").trim().toLowerCase() === addr || personsOf(c).some((p) => (p.email ?? "").trim().toLowerCase() === addr)).slice(0, 3) : [];
  const today = toDateKey(new Date());
  const candidates: CaseRegisterCandidate[] = senders.flatMap((c) => {
    const o = caseOptionsForCustomer(db, user, c.id, today);
    return [...o.open, ...o.past.slice(0, 3)].map((x) => ({ caseId: x.id, number: x.number, href: x.href, customer: c.name, title: x.title, storeName: x.storeName, detail: x.stageLabel, reasons: ["差出人のメールアドレスが登録されているお客様"], strong: x.open }));
  });

  return (
    <div className="max-w-4xl space-y-4">
      <PageHeader
        title={m?.subject || acc.subject || "(件名なし)"}
        description={`${acc.from}${acc.fromAddress ? ` <${acc.fromAddress}>` : ""} · ${fmtDateTime(acc.at)}`}
        actions={
          <span className="flex flex-wrap gap-2">
            {acc.canReply && <LinkButton href={`/mail/new?reply=${encodeURIComponent(id)}&returnTo=${encodeURIComponent(self)}`} size="sm">返信する</LinkButton>}
            {acc.href && <LinkButton href={acc.href} size="sm" variant="secondary">関係する画面を開く</LinkButton>}
            <LinkButton href={back} size="sm" variant="secondary">一覧に戻る</LinkButton>
          </span>
        }
      />
      {m && m.auth.result === "fail" && (
        <Note tone="warn">
          送信元を確認できないメールです ({m.auth.reason})。{m.auth.dmarcFail ? "なりすましの可能性が高いため、本文のリンクや添付ファイルを開かないでください。" : "転送されたメールや、送信元の設定のない会社のメールでも表示されます。振込先の変更・リンクなどにはご注意ください。"}
        </Note>
      )}
      {manage && (
        <Card id="triage">
          <CardHeader title="この差出人のメールをどうしますか" description="登録のない差出人のメールです。" />
          <div className="space-y-3">
            <form action={saveMailSender} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="returnTo" value="/notices/inbound/check" />
              <input type="hidden" name="address" value={acc.fromAddress ?? ""} />
              <label className="block"><span className="label">名前</span><Input name="name" defaultValue={acc.from === acc.fromAddress ? "" : acc.from} className="w-56" maxLength={80} /></label>
              <label className="block">
                <span className="label">種類</span>
                <Select name="kind" defaultValue="business" className="w-44">{MAIL_SENDER_KINDS.map((k) => <option key={k} value={k}>{MAIL_SENDER_KIND_LABEL[k]}</option>)}</Select>
              </label>
              <label className="block">
                <span className="label">知らせる店舗</span>
                <Select name="storeId" defaultValue="" className="w-44">
                  <option value="">本部・管理者</option>
                  {db.stores.filter((s) => s.kind !== "hq").map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </Select>
              </label>
              <Button type="submit">今後もシステムに表示する</Button>
            </form>
            <div className="flex flex-wrap gap-2 border-t border-line pt-3">
              {received ? (
                <LinkButton href={`/inquiries/reception/${encodeURIComponent(`doc_${id}`.slice(0, 80))}`} variant="secondary">問合せ登録を開く</LinkButton>
              ) : (
                <form action={receptionFromMail}>
                  <input type="hidden" name="id" value={id} />
                  <input type="hidden" name="returnTo" value={self} />
                  <Button type="submit" variant="secondary">お客様の問い合わせとして登録する</Button>
                </form>
              )}
              <form action={blockMailSender}>
                <input type="hidden" name="address" value={acc.fromAddress ?? ""} />
                <Button type="submit" variant="secondary" className="text-critical">今後表示しない</Button>
              </form>
            </div>
          </div>
        </Card>
      )}
      {m && (
        <Card id="case">
          <CardHeader title="案件へ登録" description="このメールの本文を案件のやりとりに、添付ファイル (写真・PDF・Excel など 4 MB まで) を案件の資料に登録します。" />
          <CaseRegisterPanel action={registerMailToCase} hidden={{ id, returnTo: self }} candidates={candidates} submitLabel="この案件に登録する" testId="mail-register" />
        </Card>
      )}
      <Card>
        <CardHeader title="本文" icon={<Mail />} />
        {m ? (
          <>
            <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-ink-2">
              <dt className="text-ink-3">差出人</dt><dd className="break-all">{m.fromName ? `${m.fromName} <${m.fromAddress ?? ""}>` : m.fromAddress}</dd>
              {m.to && <><dt className="text-ink-3">宛先</dt><dd className="break-all">{m.to}</dd></>}
              {m.cc && <><dt className="text-ink-3">CC</dt><dd className="break-all">{m.cc}</dd></>}
            </dl>
            <p className="text-sm leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="mail-body">{m.text || "(本文なし)"}</p>
          </>
        ) : (
          <Note tone="warn">{got.ok ? "" : got.error}</Note>
        )}
      </Card>
      {files.length > 0 && (
        <Card id="files">
          <CardHeader title={`添付ファイル (${files.length})`} icon={<Paperclip />} description={acc.waiting ? "差出人に心当たりのないメールの添付ファイルは開かないでください。" : undefined} />
          <ul className="mb-3 space-y-1 text-sm" data-testid="mail-files">
            {files.map((f) => (
              <li key={f.i} className="flex flex-wrap items-center gap-2">
                <a href={`${url}/${f.i}`} target="_blank" rel="noopener" className="text-accent hover:underline [overflow-wrap:anywhere]">{f.name}</a>
                <span className="text-[11px] text-ink-3">{size(f.size)}</span>
              </li>
            ))}
          </ul>
          {shown.length > 0 && !acc.waiting && <QuoteFileViewer files={shown.map((f) => ({ name: f.name, url: `${url}/${f.i}`, pdf: f.pdf, info: f.pdf ? `${url}/${f.i}?info=1` : undefined }))} />}
        </Card>
      )}
      {m?.cut && <Note tone="warn">大きいメールのため、途中までしか読めませんでした。添付ファイルが足りないときは、メールソフトでご確認ください。</Note>}
      <p className="text-xs text-ink-3">メールボックスを読み取るだけで、メールソフトの未読・フォルダは変わりません。</p>
    </div>
  );
}
