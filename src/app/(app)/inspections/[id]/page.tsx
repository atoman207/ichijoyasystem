import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { Phone, PhoneOutgoing } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageInspectionStore, canRecordInspectionCall } from "@/lib/auth/permissions";
import { CATEGORY_LABEL } from "@/lib/constants";
import { toDateKey } from "@/lib/format";
import { isSitePath } from "@/lib/site-path";
import { createInquiryFromInspection, linkInspectionCase, linkInspectionEvent, recordInspectionVisit, removeInspectionAttempt, setInspectionCallState } from "@/lib/actions/inspections";
import { INSPECTION_RESULT, INSPECTION_STATUS, guideLines, jstDay, jstTime, phoneDigitsOf, readCampaigns, readInspectionGuide } from "@/lib/inspections/model";
import { isSoldOrder, phonesOfCall } from "@/lib/inspections/targets";
import { InspectionResultForm } from "@/components/inspections/InspectionResultForm";
import { InspectionBookForm } from "@/components/inspections/InspectionBookForm";
import { formStores, formUsers } from "@/components/schedule/form-data";
import { Badge, Button, Card, CardHeader, Field, Input, Note, PageHeader, Select, Textarea } from "@/components/ui";
import { ymd } from "../parts";

export const metadata: Metadata = { title: "点検電話" };

/** 点検電話の 1 件 (スマートフォンで: 電話をかける → 結果をワンタッチ → 点検の予定 / 問い合わせへ) */
export default async function InspectionCallPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const c = db.inspectionCalls.find((x) => x.id === id);
  if (!c) notFound();
  if (!canRecordInspectionCall(user, c)) redirect("/inspections");
  const today = toDateKey(new Date());
  const campaign = readCampaigns(db).find((x) => x.id === c.campaignId);
  const backHref = sp.back && isSitePath(sp.back) ? sp.back : `/inspections?campaign=${c.campaignId}`;
  const here = `/inspections/${c.id}${sp.back && isSitePath(sp.back) ? `?back=${encodeURIComponent(sp.back)}` : ""}`;
  const store = db.stores.find((s) => s.id === c.storeId);
  const userName = (uid?: string) => db.users.find((u) => u.id === uid)?.name ?? "-";
  const phones = phonesOfCall(db, c);
  const guide = readInspectionGuide(db);
  const manage = canManageInspectionStore(user, c.storeId);
  const customer = c.customerId ? db.customers.find((x) => x.id === c.customerId) : undefined;
  const ev = c.eventId ? db.schedule.find((e) => e.id === c.eventId) : undefined;
  const linkedEvents = new Set(db.inspectionCalls.filter((x) => x.eventId).map((x) => x.eventId));
  const openEvents = customer ? db.schedule.filter((e) => e.kind === "inspection" && e.customerId === customer.id && !linkedEvents.has(e.id)).sort((a, b) => b.date.localeCompare(a.date)) : [];
  const orders = customer ? db.orders.filter((o) => o.customerId === customer.id && !o.deleted).sort((a, b) => (b.salesDate ?? b.createdAt).localeCompare(a.salesDate ?? a.createdAt)) : [];
  const inquiries = customer ? db.inquiries.filter((i) => i.customerId === customer.id && !i.deleted).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)) : [];
  const linkedInquiry = c.inquiryId ? db.inquiries.find((i) => i.id === c.inquiryId) : undefined;
  const linkedOrder = c.orderId ? db.orders.find((o) => o.id === c.orderId) : undefined;
  const callers = db.users.filter((u) => u.active).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const callerChoices = manage ? callers.map((u) => ({ id: u.id, name: u.name })) : [{ id: user.id, name: user.name }];
  const defaultCaller = [...c.attempts].reverse().find((a) => a.result === "inspection")?.by ?? c.lastCalledBy ?? user.id;
  // 点検の電話をした人: 店長・本部・管理者は全社員から、ほかの社員は自分と、この行で電話した人
  const bookCallers = manage ? callerChoices : [{ id: user.id, name: user.name }, ...(defaultCaller !== user.id && callers.some((u) => u.id === defaultCaller) ? [{ id: defaultCaller, name: userName(defaultCaller) }] : [])];
  const notes = c.attempts.map((a) => a.note).filter((n): n is string => Boolean(n) && n !== "点検の予定を登録");
  const st = INSPECTION_STATUS[c.status];

  return (
    <div className="@container mx-auto max-w-4xl space-y-4">
      <PageHeader
        icon={<PhoneOutgoing />}
        back={{ href: backHref, label: "電話の一覧へ" }}
        title={`${c.name} 様`}
        badge={<Badge tone={st.tone}>{st.label}</Badge>}
        description={`${campaign?.name ?? ""} · ${store?.shortName ?? store?.name ?? c.storeId}${c.assigneeId ? ` · 担当 ${userName(c.assigneeId)}` : ""}`}
      />

      <Card>
        <div className="space-y-1 text-sm">
          <p>{c.address ?? customer?.address ?? "住所の登録なし"}</p>
          <p className="text-xs text-ink-3">
            前回の施工 {ymd(c.lastSaleDate) || "-"} · 初回 {ymd(c.firstSaleDate) || "-"}
            {customer && (
              <>
                {" · "}
                <Link href={`/customers/${customer.id}`} className="text-accent hover:underline">
                  お客様の画面
                </Link>
              </>
            )}
          </p>
          {c.note && <p className="rounded-lg bg-subtle px-2 py-1 text-xs text-ink-2">{c.note}</p>}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {phones.length === 0 && <Note tone="warn">電話番号の登録がありません。お客様の画面で電話番号を登録してください。</Note>}
          {phones.map((p) => (
            <a key={p.number} href={`tel:${phoneDigitsOf(p.number)}`} className="inline-flex h-12 items-center gap-2 rounded-xl bg-accent px-4 text-base font-semibold text-white shadow-xs hover:bg-accent-hover">
              <Phone className="h-5 w-5" aria-hidden />
              <span className="text-xs font-normal opacity-90">{p.label}</span>
              <span className="tnum">{p.number}</span>
            </a>
          ))}
        </div>
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-xs text-accent">留守番電話に残すメッセージ・話し方</summary>
          <div className="mt-2 space-y-1 rounded-lg bg-subtle px-3 py-2 text-xs leading-relaxed">
            {guideLines(guide.voicemail).map((l, i) => (
              <p key={i}>{l}</p>
            ))}
            <ul className="mt-2 list-disc pl-4 text-ink-2">
              {guideLines(guide.talk).map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </div>
        </details>
      </Card>

      <Card id="result">
        <CardHeader title="電話の結果を記録" description="電話のあとに、結果のボタンを 1 つ押します (メモは押す前に)。" />
        <InspectionResultForm callId={c.id} returnTo={here} phones={phones} concerns={guideLines(guide.concerns)} callers={manage ? callerChoices : undefined} currentUserId={user.id} />
      </Card>

      <Card id="book">
        <CardHeader title="点検の予定" description="点検の電話をした人が、点検のインセンティブの対象です (予定の日が過ぎて伺ったら 1 件)。" />
        {ev ? (
          <div className="space-y-3 text-sm">
            <p>
              <Link href={`/schedule/${ev.id}`} className="font-semibold text-accent hover:underline">
                {ymd(ev.date)} {ev.startTime ? `${ev.startTime}〜` : ev.slot === "am" ? "午前" : ev.slot === "pm" ? "午後" : ""} {ev.title}
              </Link>
              <span className="ml-2 text-xs text-ink-3">
                電話: {userName(ev.inspectionBy)} · 伺う人: {ev.assigneeIds.map(userName).join("・") || "未定"}
              </span>
            </p>
            {ev.date <= today ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-2">点検に伺えましたか？</span>
                {(["done", "missed"] as const).map((r) => (
                  <form key={r} action={recordInspectionVisit}>
                    <input type="hidden" name="callId" value={c.id} />
                    <input type="hidden" name="returnTo" value={`${here}#book`} />
                    <input type="hidden" name="result" value={r} />
                    <Button type="submit" size="sm" variant={c.visit?.result === r ? "primary" : "secondary"}>
                      {r === "done" ? "伺った" : "伺えなかった (数えない)"}
                    </Button>
                  </form>
                ))}
                {c.visit && (
                  <form action={recordInspectionVisit}>
                    <input type="hidden" name="callId" value={c.id} />
                    <input type="hidden" name="returnTo" value={`${here}#book`} />
                    <input type="hidden" name="result" value="clear" />
                    <Button type="submit" size="sm" variant="ghost">
                      記録を外す
                    </Button>
                  </form>
                )}
                {c.visit && (
                  <span className="text-xs text-ink-3">
                    {c.visit.result === "done" ? "伺った" : "伺えなかった"} ({userName(c.visit.by)} {ymd(jstDay(c.visit.at)).slice(5)})
                  </span>
                )}
              </div>
            ) : (
              <p className="text-xs text-ink-3">点検の日が過ぎると「伺った / 伺えなかった」を記録できます (記録しなければ伺ったものとして数えます)。</p>
            )}
            <form action={linkInspectionEvent}>
              <input type="hidden" name="callId" value={c.id} />
              <input type="hidden" name="returnTo" value={`${here}#book`} />
              <input type="hidden" name="eventId" value="" />
              <Button type="submit" size="sm" variant="ghost">
                予定との結び付けを外す
              </Button>
            </form>
          </div>
        ) : (
          <div className="space-y-4">
            <InspectionBookForm
              callId={c.id}
              customerId={c.customerId}
              storeId={c.storeId}
              title={`${c.name} 様 点検`}
              location={customer ? undefined : c.address}
              memo={notes.join("\n")}
              users={formUsers(db)}
              stores={formStores(db)}
              callers={bookCallers}
              defaultCaller={bookCallers.some((x) => x.id === defaultCaller) ? defaultCaller : user.id}
              currentUserId={user.id}
              returnTo={here}
            />
            {openEvents.length > 0 && (
              <form action={linkInspectionEvent} className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
                <input type="hidden" name="callId" value={c.id} />
                <input type="hidden" name="returnTo" value={`${here}#book`} />
                <Field label="予定表に先に入れた点検の予定を結び付ける">
                  <Select name="eventId" className="w-auto">
                    {openEvents.map((e) => (
                      <option key={e.id} value={e.id}>
                        {ymd(e.date)} {e.title}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button type="submit" size="sm" variant="secondary">
                  結び付ける
                </Button>
              </form>
            )}
          </div>
        )}
      </Card>

      <Card id="case">
        <CardHeader title="問い合わせ・受注につなげる" description="見積・工事のご依頼があったときは、問い合わせを登録します (媒体: テレアポ (電話のご案内))。" />
        {(linkedInquiry || linkedOrder) && (
          <p className="mb-3 text-sm">
            結び付けた案件:{" "}
            {linkedInquiry && (
              <Link href={`/inquiries/${linkedInquiry.id}`} className="text-accent hover:underline">
                問い合わせ {linkedInquiry.number} {linkedInquiry.summary}
              </Link>
            )}
            {linkedOrder && (
              <Link href={`/orders/${linkedOrder.id}`} className="ml-2 text-accent hover:underline">
                受注 {linkedOrder.number} {linkedOrder.title}
              </Link>
            )}
          </p>
        )}
        {customer ? (
          <div className="space-y-4">
            <form action={createInquiryFromInspection} className="space-y-2">
              <input type="hidden" name="callId" value={c.id} />
              <input type="hidden" name="returnTo" value={`${here}#case`} />
              <div className="grid grid-cols-1 gap-2 @xl:grid-cols-[1fr_auto]">
                <Field label="要件" required>
                  <Input name="summary" required maxLength={200} placeholder="例: 網戸の張替え・畳の表替え" />
                </Field>
                <Field label="種別">
                  <Select name="category" defaultValue="tatami" className="w-auto">
                    {Object.entries(CATEGORY_LABEL).map(([k, l]) => (
                      <option key={k} value={k}>
                        {l}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <Field label="内容">
                <Textarea name="detail" defaultValue={notes.join("\n")} maxLength={3000} rows={2} />
              </Field>
              <Button type="submit" size="sm">
                問い合わせを登録する
              </Button>
            </form>
            {(inquiries.length > 0 || orders.length > 0) && (
              <form action={linkInspectionCase} className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
                <input type="hidden" name="callId" value={c.id} />
                <input type="hidden" name="returnTo" value={`${here}#case`} />
                <Field label="登録済みの案件を結び付ける">
                  <Select name="record" className="w-auto" defaultValue={c.orderId ? `order:${c.orderId}` : c.inquiryId ? `inquiry:${c.inquiryId}` : ""}>
                    <option value="">結び付けない</option>
                    {inquiries.slice(0, 8).map((i) => (
                      <option key={i.id} value={`inquiry:${i.id}`}>
                        問い合わせ {i.number} {i.summary.slice(0, 30)}
                      </option>
                    ))}
                    {orders.slice(0, 8).map((o) => (
                      <option key={o.id} value={`order:${o.id}`}>
                        受注 {o.number} {o.title.slice(0, 30)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button type="submit" size="sm" variant="secondary">
                  保存
                </Button>
              </form>
            )}
          </div>
        ) : (
          <Note>このお客様は顧客の登録に結び付いていません (以前のリストから取り込んだ行)。問い合わせの登録は、問合せ登録の画面から行ってください。</Note>
        )}
      </Card>

      {orders.length > 0 && (
        <Card>
          <CardHeader title="これまでの受注" />
          <ul className="divide-y divide-line text-sm">
            {orders.slice(0, 6).map((o) => (
              <li key={o.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                <Link href={`/orders/${o.id}`} className="text-accent hover:underline">
                  {o.number} {o.title}
                </Link>
                <span className="text-xs text-ink-3">
                  {isSoldOrder(o) ? `売上 ${ymd(o.salesDate)}` : "進行中"} · {db.stores.find((s) => s.id === o.storeId)?.shortName ?? o.storeId}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title="電話の記録" />
        {c.attempts.length === 0 ? (
          <p className="text-sm text-ink-3">まだ電話の記録はありません。</p>
        ) : (
          <ul className="divide-y divide-line text-sm">
            {[...c.attempts].reverse().map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span className="min-w-0">
                  <Badge tone={INSPECTION_RESULT[a.result].tone}>{INSPECTION_RESULT[a.result].label}</Badge>{" "}
                  <span className="text-xs text-ink-2">
                    {ymd(jstDay(a.at))} {jstTime(a.at)} {userName(a.by)}
                    {a.phone ? ` · ${a.phone}` : ""}
                  </span>
                  {a.note && <span className="block text-xs text-ink-3">{a.note}</span>}
                </span>
                {(manage || a.by === user.id || a.recordedBy === user.id) && (
                  <form action={removeInspectionAttempt}>
                    <input type="hidden" name="callId" value={c.id} />
                    <input type="hidden" name="attemptId" value={a.id} />
                    <input type="hidden" name="returnTo" value={here} />
                    <Button type="submit" size="sm" variant="ghost">
                      取り消す
                    </Button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader title="メモ・対象外" />
        <form action={setInspectionCallState} className="space-y-2">
          <input type="hidden" name="callId" value={c.id} />
          <input type="hidden" name="returnTo" value={here} />
          <input type="hidden" name="op" value="note" />
          <Field label="メモ (この行のメモ。一覧にも出ます)">
            <Textarea name="note" defaultValue={c.note ?? ""} maxLength={1000} rows={2} />
          </Field>
          <Button type="submit" size="sm" variant="secondary">
            メモを保存
          </Button>
        </form>
        <div className="mt-3 border-t border-line pt-3">
          {c.status === "excluded" ? (
            <form action={setInspectionCallState} className="flex flex-wrap items-center gap-2">
              <input type="hidden" name="callId" value={c.id} />
              <input type="hidden" name="returnTo" value={here} />
              <input type="hidden" name="op" value="include" />
              <span className="text-xs text-ink-2">対象外: {c.excludedReason}</span>
              <Button type="submit" size="sm" variant="secondary">
                対象に戻す
              </Button>
            </form>
          ) : (
            <form action={setInspectionCallState} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="callId" value={c.id} />
              <input type="hidden" name="returnTo" value={here} />
              <input type="hidden" name="op" value="exclude" />
              <Field label="対象外にする理由" className="min-w-0 flex-1">
                <Input name="reason" required maxLength={300} placeholder="例: 転居された・電話はお断り" />
              </Field>
              <Button type="submit" size="sm" variant="danger">
                対象外にする
              </Button>
            </form>
          )}
        </div>
      </Card>
    </div>
  );
}
