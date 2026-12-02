"use client";

import { useState } from "react";
import { sendProposal } from "@/lib/actions/documents";
import { Card, CardHeader, Field, Input, Note, Select, Textarea, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";

/**
 * 提案資料 (見積書 + 工程表 + 商品資料を 1 つの PDF) をお客様へ送る (メール: PDF を添付 / LINE: 期限つきの PDF のリンク)。
 * 載せる工程表・商品資料を選び、「送る PDF を確かめる」で中身を見てから送る。原価・粗利は入らない
 */
export interface ProposalSendProps {
  quoteId: string;
  number: string;
  mail: boolean;
  line: boolean;
  email?: string;
  lineId?: string;
  preferLine: boolean;
  kouteis: { id: string; title: string; tasks: number }[];
  docs: { id: string; label: string; present: "ok" | "ng" | "unknown"; presentLabel: string; forProposal: boolean }[];
  defaultMessage: string;
}

export function ProposalSendCard(p: ProposalSendProps) {
  const [koutei, setKoutei] = useState(p.kouteis[0]?.id ?? "");
  const [docs, setDocs] = useState<string[]>(p.docs.filter((d) => d.forProposal && d.present !== "ng").map((d) => d.id));
  const [channel, setChannel] = useState(p.preferLine ? "line" : p.mail ? "email" : "line");
  const [to, setTo] = useState((p.preferLine ? p.lineId : p.mail ? p.email : p.lineId) ?? "");
  const toggle = (id: string, on: boolean) => setDocs((cur) => (on ? [...cur.filter((x) => x !== id), id] : cur.filter((x) => x !== id)));
  const preview = `/api/pdf/proposal/${p.quoteId}?koutei=${encodeURIComponent(koutei)}&docs=${encodeURIComponent(docs.join(","))}`;
  const nothing = !koutei && docs.length === 0;
  const unknown = p.docs.some((d) => docs.includes(d.id) && d.present === "unknown");
  return (
    <Card id="send-proposal">
      <CardHeader title="提案資料をお客様へ送信 (見積書 + 工程表 + 商品資料)" description="見積書・工程表・選んだ商品資料を 1 つの PDF にまとめて送ります。メールは PDF を添付 (大きいときは開くリンク)、LINE は PDF を開くリンク (14 日間有効) です。原価・粗利は入りません。送信するとやりとり履歴・送信履歴に残ります" />
      {!p.mail && !p.line ? (
        <Note>メール・LINE の送信設定がありません (設定 → 外部連携・AI)。印刷してお渡しするときは「提案資料を印刷」をお使いください。</Note>
      ) : (
        <form action={sendProposal.bind(null, p.quoteId)} className="space-y-3" data-testid="proposal-send">
          <div className="space-y-2 rounded-lg border border-line p-3 text-sm">
            <div className="font-semibold text-ink">載せるもの</div>
            <div className="text-ink-2">見積書 {p.number} (いつもの見積書の PDF と同じ内容)</div>
            <label className="flex flex-wrap items-center gap-2">
              工程表
              <select name="koutei" value={koutei} onChange={(e) => setKoutei(e.target.value)} className="rounded-md border border-line bg-white px-2 py-1 text-sm">
                <option value="">載せない</option>
                {p.kouteis.map((k) => (
                  <option key={k.id} value={k.id}>{k.title} ({k.tasks} 工程)</option>
                ))}
              </select>
              {!p.kouteis.length && <span className="text-xs text-ink-3">まだ工程表がありません (上の「工程表を作る」から作れます)</span>}
            </label>
            {p.docs.length > 0 && (
              <fieldset className="space-y-1">
                <legend className="text-ink-2">商品資料 (PDF は 1 件 20 ページまで)</legend>
                {p.docs.map((d) => (
                  <label key={d.id} className={`flex items-center gap-2 ${d.present === "ng" ? "text-ink-3" : ""}`}>
                    <input type="checkbox" name="docs" value={d.id} checked={docs.includes(d.id)} disabled={d.present === "ng"} onChange={(e) => toggle(d.id, e.target.checked)} />
                    <span className="min-w-0 break-words">{d.label}</span>
                    <span className={`shrink-0 text-xs ${d.present === "ok" ? "text-ink-3" : "text-warn"}`}>({d.presentLabel})</span>
                  </label>
                ))}
              </fieldset>
            )}
            {unknown && <p className="text-xs text-warn">利用条件を確認していないメーカーの資料が入っています。お客様にお送りする前に、メーカーの利用条件を確かめてください。</p>}
            <a href={nothing ? undefined : preview} target="_blank" rel="noreferrer" aria-disabled={nothing} className={`${buttonClass("secondary", "sm")} ${nothing ? "pointer-events-none opacity-50" : ""}`} data-testid="proposal-preview">送る PDF を確かめる</a>
            {nothing && <p className="text-xs text-ink-3">工程表か商品資料を 1 つ以上選んでください (見積書だけを送るときは上の「見積書をお客様へ送信」)。</p>}
          </div>
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
            <Field label="送信方法">
              <Select
                name="channel"
                value={channel}
                onChange={(e) => {
                  const v = e.target.value;
                  setChannel(v);
                  setTo((v === "line" ? p.lineId : p.email) ?? "");
                }}
              >
                {p.mail && <option value="email">メール (PDF を添付)</option>}
                {p.line && <option value="line">LINE (PDF のリンク)</option>}
              </Select>
            </Field>
            <Field label="宛先" hint="メールアドレス、または LINE のユーザー ID" className="@xl:col-span-2">
              <Input name="to" value={to} onChange={(e) => setTo(e.target.value)} placeholder="例: customer@example.com" required />
            </Field>
          </div>
          <Field label="件名 (メールのみ)"><Input name="subject" defaultValue={`ご提案資料 ${p.number} 株式会社一畳屋`} /></Field>
          <Field label="本文"><Textarea name="message" defaultValue={p.defaultMessage} rows={6} required /></Field>
          <PendingButton type="submit" className={buttonClass("primary", "sm")} disabled={nothing}>提案資料を送信する</PendingButton>
        </form>
      )}
    </Card>
  );
}
