import Link from "@/components/ui/Link";
import { Mail, MessageCircle, Printer, Send } from "lucide-react";
import type { Database, User } from "@/lib/db/types";
import { docSendHref, sendDocInfo, type SendDocTarget } from "@/lib/doc-send";
import { Card, CardHeader } from "@/components/ui";

/**
 * 帳票をお客様へ送る入口 (お客様のご要望 2026-12-13「■3」): 帳票ごとに「FAX」「メール」「LINE」のボタン → 帳票の送信の画面 (/docs/send)。
 * 見積・請求書・受注 (納品書)・案件の画面に置く。送信先 (顧客情報) の登録の有無を小さく出す
 */
export function DocSendCard({ db, user, docs, returnTo, title, description, id }: { db: Database; user: User; docs: SendDocTarget[]; returnTo: string; title?: string; description?: string; id?: string }) {
  const rows = docs.map((t) => ({ t, info: sendDocInfo(db, user, t) })).filter((x): x is { t: SendDocTarget; info: Exclude<ReturnType<typeof sendDocInfo>, { error: string }> } => !("error" in x.info));
  if (!rows.length) return null;
  return (
    <Card id={id ?? "send-docs"}>
      <CardHeader title={title ?? "お客様へ送る (FAX・メール・LINE)"} description={description ?? "送信先は顧客情報から自動で入り、FAX の送付状・メールの件名と本文も帳票の内容から自動で作ります。送ると案件の「やりとり」に残ります"} />
      <ul className="space-y-3" data-testid="doc-send-card">
        {rows.map(({ t, info }) => {
          const r = info.recipients;
          const btn = (via: "fax" | "email" | "line", label: string, Icon: typeof Printer, has: boolean) => (
            <Link
              href={docSendHref(t, via, returnTo)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium ${has ? "border-accent/50 bg-accent-soft text-accent-ink hover:bg-accent-soft/70" : "border-line bg-panel text-ink-2 hover:bg-subtle"}`}
              data-testid={`doc-send-${via}`}
              title={has ? undefined : "顧客情報に送信先の登録がありません (送信の画面で入力できます)"}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {label}
            </Link>
          );
          return (
            <li key={info.ref} className="rounded-xl border border-line/70 p-3">
              <div className="mb-2 flex flex-wrap items-baseline gap-x-2 text-sm">
                <Send className="h-3.5 w-3.5 self-center text-ink-3" aria-hidden />
                <span className="font-semibold text-ink">
                  {info.label} {info.number}
                </span>
                {info.title && <span className="text-ink-3">{info.title}</span>}
                {info.sentNote && <span className="rounded bg-good-soft px-1.5 py-0.5 text-[11px] text-good-ink">{info.sentNote}</span>}
              </div>
              <div className="flex flex-wrap gap-2">
                {btn("fax", "FAX で送る", Printer, Boolean(r.fax))}
                {btn("email", "メールで送る", Mail, Boolean(r.email))}
                {btn("line", "LINE で送る", MessageCircle, Boolean(r.line))}
              </div>
              <p className="mt-1.5 text-[11px] text-ink-3">
                送信先: FAX {r.fax?.value ?? "未登録"} ・ メール {r.email?.value ?? "未登録"} ・ LINE {r.line ? "登録あり" : "未登録"}
                {info.sendBlock && <span className="ml-1 text-warn-ink">({info.sendBlock})</span>}
              </p>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
