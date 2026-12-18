import type { CommLog, User } from "@/lib/db/types";
import { CHANNEL_LABEL } from "@/lib/constants";
import { fmtDateTime } from "@/lib/format";
import { canDeleteCommLog } from "@/lib/auth/permissions";
import { CASE_COMM_CHANNELS, isHandWrittenComm } from "@/lib/case-comms";
import { addCaseCommLog, deleteCaseCommLog } from "@/lib/actions/case-comms";
import { Badge, Button, Card, CardHeader, ChannelTag, Field, Input, Select, Textarea } from "@/components/ui";
import Link from "@/components/ui/Link";
import { sentMailHref } from "@/lib/sent-mails";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";
import { TimeSelect } from "@/components/ui/TimeSelect";

/**
 * 案件の「やりとり」(お客様のご要望 2026-12-13「■2」): 日付・手段・相手・内容を自由に書いて履歴に残す (例「12月12日 見積書 FAX 送信済み」)。
 * 帳票の送信 (メール・LINE・FAX) の記録もここに出る。書いた本人・その店舗の店長・管理者が削除できる (変更履歴に残る。メール・LINE の送信の記録は削除しない)
 */
export function CaseCommsCard({
  recordId,
  logs,
  user,
  userName,
  canEdit,
  today,
  returnTo,
}: {
  /** 案件のどの記録の ID でも (案件の最初の記録 = 案件の ID) */
  recordId: string;
  logs: CommLog[];
  user: User;
  userName: (id?: string) => string;
  canEdit: boolean;
  /** 今日 (日本時間 YYYY-MM-DD) */
  today: string;
  returnTo: string;
}) {
  return (
    <Card id="history">
      <CardHeader title="やりとり (この案件)" description="お客様とのやりとり・対応の記録 (新しい順)。電話・FAX・来店などの内容を書いて残せます。帳票をメール・LINE・FAX で送った記録も自動で入ります。受注の経過メモは受注の画面にあります" />
      {canEdit && (
        <form action={addCaseCommLog.bind(null, recordId)} className="mb-4 grid grid-cols-1 gap-3 rounded-xl border border-line bg-subtle/40 p-3 @xl:grid-cols-4" data-testid="case-comm-form">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={returnTo} />
          <Field label="日付" required>
            <Input type="date" name="date" defaultValue={today} max={today} required />
          </Field>
          <Field label="時刻" hint="空欄でもよい">
            <TimeSelect name="time" aria-label="時刻" />
          </Field>
          <Field label="手段">
            <Select name="channel" defaultValue="phone">
              {CASE_COMM_CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {CHANNEL_LABEL[c]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="方向">
            <Select name="direction" defaultValue="outbound">
              <option value="outbound">こちらから (送信・連絡)</option>
              <option value="inbound">お客様から (受信・ご連絡)</option>
            </Select>
          </Field>
          <Field label="相手の名前" hint="法人の担当者など (空欄でもよい)">
            <Input name="contactName" maxLength={60} placeholder="例: 工事部 山田様" />
          </Field>
          <Field label="内容" required className="@xl:col-span-3">
            <Textarea name="body" required rows={2} maxLength={2000} placeholder="例: 見積書 FAX 送信済み / お客様から日程変更のお電話。12/20 午後に変更" data-testid="case-comm-body" />
          </Field>
          <div className="@xl:col-span-4">
            <Button type="submit" size="sm" data-testid="case-comm-submit">
              やりとりを記録する
            </Button>
          </div>
        </form>
      )}
      {logs.length === 0 ? (
        <p className="text-sm text-ink-3">まだやりとりの記録はありません。</p>
      ) : (
        <ul className="space-y-2" data-testid="case-comm-list">
          {logs.map((c) => (
            <li key={c.id} className="rounded-lg bg-subtle/60 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
                <span className="tnum font-medium text-ink-2">{fmtDateTime(c.at)}</span>
                <ChannelTag channel={c.channel} />
                <Badge dot={false} tone={c.direction === "inbound" ? "info" : "neutral"}>
                  {c.direction === "inbound" ? "お客様から" : "こちらから"}
                </Badge>
                {c.contactName && <span>相手: {c.contactName}</span>}
                {c.deliveryId && c.channel === "email" && <Link href={sentMailHref(c.deliveryId, returnTo)} className="text-accent hover:underline">送ったメールを見る</Link>}
                <span>{userName(c.userId) || (c.userId === "system" ? "システム" : "")}</span>
                {isHandWrittenComm(c) && canDeleteCommLog(user, c) && (
                  <form action={deleteCaseCommLog.bind(null, c.id)} className="ml-auto">
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <ConfirmSubmit message={`このやりとりの記録を削除します。よろしいですか？\n(${fmtDateTime(c.at)} ${CHANNEL_LABEL[c.channel] ?? c.channel})\n削除したことは変更履歴に残ります。`} className="text-[11px] text-critical hover:underline">
                      削除
                    </ConfirmSubmit>
                  </form>
                )}
              </div>
              <div className="mt-0.5 whitespace-pre-line text-ink">{c.body}</div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
