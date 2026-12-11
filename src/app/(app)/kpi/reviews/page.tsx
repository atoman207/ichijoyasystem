import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canManageIntegrations, canManageKpi, canViewStaffKpi, scopeByStore } from "@/lib/auth/permissions";
import { createReview, deleteReview } from "@/lib/actions/kpi";
import { disconnectGoogleReviews, saveGoogleReviewSetup, setReviewPhoto, setReviewStaff, syncGoogleReviewsNow } from "@/lib/actions/google-reviews";
import { defaultCountFrom, isGoogleCreated, isReviewUnassigned, isReviewUnreplied, jstToday, reviewMonthCheck, uncountedLabel } from "@/lib/google-reviews";
import { gbpStatus } from "@/lib/google/business-reviews";
import { fmtDateTime } from "@/lib/format";
import { inPeriod, reviewMonths } from "@/lib/kpi";
import { isPayable, kpiSettings } from "@/lib/kpi-settings";
import { resolvePeriod } from "@/lib/kpi-period";
import { staffOptions } from "@/lib/kpi-options";
import { fmtDate, toDateKey, yen } from "@/lib/format";
import { userName } from "@/lib/db/queries";
import { KpiTabs } from "@/components/kpi/KpiTabs";
import { PeriodSelect } from "@/components/kpi/PeriodSelect";
import { Badge, Button, Card, CardHeader, Field, Flash, Input, LinkButton, PageHeader, Pager, Select, StoreTag, Textarea, paginate } from "@/components/ui";

export default async function ReviewsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const settings = kpiSettings(db);
  const today = toDateKey(new Date());
  const rp = resolvePeriod(sp, settings.fiscalStartMonth, today);
  const users = new Map(db.users.map((u) => [u.id, u]));
  const visible = scopeByStore(user, db.reviews).filter((r) => inPeriod(r.postedOn, rp.period));
  // 支給対象外 (経営者の家族など) は記録だけ残し、支給額に入れない
  const payableReviews = visible.filter((r) => {
    const u = users.get(r.userId);
    return u && isPayable(u, settings);
  });
  const months = reviewMonths(payableReviews, settings.reviewYenPerPoint, null).filter((m) => {
    const u = users.get(m.userId);
    return u && canViewStaffKpi(user, u);
  });
  // 一覧の絞り込み: 返信なし・担当者未確定 (お客様のご要望 2026-12-11「■12」)
  const pending = (r: (typeof visible)[number]) => isReviewUnassigned(r) && r.staffBy !== "manual";
  const list = [...visible].filter((r) => (sp.unreplied !== "1" || isReviewUnreplied(r)) && (sp.unassigned !== "1" || pending(r))).sort((a, b) => b.postedOn.localeCompare(a.postedOn));
  const paged = paginate(list, sp.page, 50);
  const manage = canManageKpi(user);
  const admin = canManageIntegrations(user);
  const gbp = gbpStatus();
  const countFrom = gbp.settings.countFrom ?? defaultCountFrom(jstToday());
  const confirmed = Boolean(gbp.settings.mappingConfirmedAt);
  // 集計の確認: 選んだ月 (既定は前の月 = 今月末に支給する月) の 1 日〜末日の投稿
  const prevMonth = (() => {
    const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - 1);
    return d.toISOString().slice(0, 7);
  })();
  const cm = /^\d{4}-\d{2}$/.test(sp.cm ?? "") ? sp.cm! : prevMonth;
  const cmEnd = new Date(Date.UTC(Number(cm.slice(0, 4)), Number(cm.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const check = reviewMonthCheck(scopeByStore(user, db.reviews), `${cm}-01`, cmEnd);
  const checkOpen = check.unassigned.filter((r) => r.staffBy !== "manual");
  const staffChoices = staffOptions(db, user.storeId);
  const here = `/kpi/reviews?${new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "msg" && k !== "err") as [string, string][]).toString()}`;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="KPI · Google 口コミ" description="口コミの返信で名前を出した担当者にポイント (星の評価・コメント・写真で 1 点ずつ・最大 3 点)。投稿日 (手入力の口コミは入力日) の月で集計し、翌月末に現金で支給します" />
      <KpiTabs current="/kpi/reviews" sp={sp} user={user} />
      <PeriodSelect action="/kpi/reviews" value={rp.value} startMonth={settings.fiscalStartMonth} today={today} />

      {manage && (
        <div className="mb-4 grid grid-cols-1 gap-4 @4xl:grid-cols-2">
          <Card id="google">
            <CardHeader
              title="Google からの自動の取り込み"
              description="投稿日・店舗・星の数・コメント・返信の文を Google から取り込みます (30 分ごと。1 日に 1 回はすべての口コミを読み直し、Google で削除された口コミは集計から外します)。写真の有無は Google から読めないため、下の一覧で「写真あり」にしてください。担当者は返信の文の名前 (「一畳屋の◯◯です」) だけで決め、決まらない口コミは担当者未確定です"
              action={gbp.connected ? <Badge tone="good">接続しています</Badge> : <Badge tone="neutral">未接続</Badge>}
            />
            {!gbp.clientReady && (
              <p className="rounded-lg bg-subtle px-3 py-2 text-xs text-ink-2">Google の API を使う準備 (Google の API の利用の申請の承認と、接続の設定) が済むと、ここから接続できます。それまでは下の「口コミを登録」で手入力してください。</p>
            )}
            {gbp.clientReady && !gbp.connected && admin && (
              <div className="space-y-2">
                <p className="text-xs text-ink-2">ビジネス プロフィールのオーナーか管理者の Google アカウントで接続してください。システムは口コミを読むだけで、Google 側の内容は変えません。</p>
                <LinkButton href="/api/integrations/google-business/connect" size="sm">Google のアカウントで接続する</LinkButton>
              </div>
            )}
            {gbp.clientReady && !gbp.connected && !admin && <p className="text-xs text-ink-2">Google との接続は管理者が行います。</p>}
            {gbp.connected && (
              <div className="space-y-3 text-sm">
                <p className="text-xs text-ink-2">
                  最後の取り込み: {gbp.settings.lastSyncAt ? fmtDateTime(gbp.settings.lastSyncAt) : "まだありません"}
                  {gbp.settings.lastResult ? ` (新しい口コミ ${gbp.settings.lastResult.created} 件・更新 ${gbp.settings.lastResult.updated} 件${gbp.settings.lastResult.removed ? `・Google で削除 ${gbp.settings.lastResult.removed} 件` : ""})` : ""}
                </p>
                {!confirmed && (
                  <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-ink">
                    Google の店舗とシステムの店舗の対応・集計を始める日を確かめて「保存する」を押すまで、口コミは取り込みません{admin ? "" : " (管理者が行います)"}。
                  </p>
                )}
                {confirmed && <p className="text-xs text-ink-2">集計を始める日: {fmtDate(countFrom)} (この日より前に投稿された口コミは取り込みますが、ポイント・支給には数えません)</p>}
                {gbp.settings.lastError && <p className="rounded-lg bg-critical-soft px-3 py-2 text-xs text-critical-ink">{gbp.settings.lastError}</p>}
                {admin ? (
                  <form action={saveGoogleReviewSetup} className="space-y-2">
                    <input type="hidden" name="returnTo" value="/kpi/reviews" />
                    {gbp.settings.locations.map((l) => (
                      <Field key={l.name} label={`${l.title}${l.address ? ` (${l.address})` : ""}`}>
                        <Select name={`loc:${l.name}`} defaultValue={l.storeId ?? ""}>
                          <option value="">取り込まない</option>
                          {db.stores.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
                        </Select>
                      </Field>
                    ))}
                    <Field label="集計を始める日" required hint="この日より前に投稿された口コミは取り込みますが、ポイント・支給には数えません (それまでの口コミは手入力・スプレッドシートの分で数えます)。月の途中から数えると同じ口コミを二重に数えるおそれがあるため、月の 1 日をおすすめします">
                      <Input type="date" name="countFrom" defaultValue={countFrom} required className="w-44" />
                    </Field>
                    <Field label="返信がないことを店舗に知らせる (投稿から何日)" hint="投稿された店舗の社員への業務依頼で知らせます (1 件につき 1 回)。返信を取り込むと依頼は自動で完了します">
                      <Input type="number" name="unrepliedDays" min={1} max={30} defaultValue={gbp.settings.unrepliedDays} className="w-24" />
                    </Field>
                    <Button type="submit" size="sm">{confirmed ? "保存する" : "保存して取り込みを始める"}</Button>
                  </form>
                ) : (
                  <ul className="text-xs text-ink-2">{gbp.settings.locations.map((l) => <li key={l.name}>{l.title} → {db.stores.find((st) => st.id === l.storeId)?.name ?? "取り込まない"}</li>)}</ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <form action={syncGoogleReviewsNow}>
                    <input type="hidden" name="returnTo" value="/kpi/reviews" />
                    <Button type="submit" size="sm" variant="secondary">今すぐ取り込む</Button>
                  </form>
                  {admin && (
                    <form action={disconnectGoogleReviews}>
                      <input type="hidden" name="returnTo" value="/kpi/reviews" />
                      <Button type="submit" size="sm" variant="ghost">接続を切る</Button>
                    </form>
                  )}
                </div>
              </div>
            )}
          </Card>

          <Card id="check">
            <CardHeader title={`集計の確認 (${Number(cm.slice(0, 4))}年${Number(cm.slice(5, 7))}月に投稿された口コミ)`} description="担当者未確定の口コミは支給に入りません。返信していない口コミは、返信の文に名前を書くと担当者が決まります" />
            <form method="get" action="/kpi/reviews" className="mb-3 flex items-end gap-2">
              <Field label="集計月"><Input type="month" name="cm" defaultValue={cm} /></Field>
              <Button type="submit" size="sm" variant="secondary">表示</Button>
            </form>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <a href={`/kpi/reviews?unassigned=1&month=${cm}`} className={`rounded-lg border px-3 py-2 ${checkOpen.length ? "border-warn bg-warn-soft text-warn-ink" : "border-line text-ink-2"}`}>担当者未確定 <span className="text-lg font-semibold tnum">{checkOpen.length}</span> 件</a>
              <a href={`/kpi/reviews?unreplied=1&month=${cm}`} className={`rounded-lg border px-3 py-2 ${check.unreplied.length ? "border-warn bg-warn-soft text-warn-ink" : "border-line text-ink-2"}`}>返信なし <span className="text-lg font-semibold tnum">{check.unreplied.length}</span> 件</a>
            </div>
          </Card>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
        <Card>
          <CardHeader title="口コミを登録" description={`1 ポイント = ${yen(settings.reviewYenPerPoint)}`} />
          {gbp.connected && confirmed && (
            <p className="mb-3 rounded-lg bg-subtle px-3 py-2 text-xs text-ink-2">
              Google と接続しています。{fmtDate(countFrom)} 以降に投稿された口コミは自動で取り込むため、ここで登録するのはそれより前の口コミだけにしてください (取り込んだ口コミと同じ店舗・同じ投稿者で、投稿日が 7 日以内の口コミは登録できません)。
            </p>
          )}
          <form action={createReview} className="space-y-3">
            <input type="hidden" name="returnTo" value="/kpi/reviews" />
            <div className="grid grid-cols-2 gap-2">
              <Field label="入力日 (集計月)" required><Input type="date" name="postedOn" defaultValue={today} required /></Field>
              <Field label="星の数"><Select name="rating" defaultValue="5"><option value="">-</option>{[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{"★".repeat(n)}</option>)}</Select></Field>
            </div>
            <Field label="担当者 (返信で名前を出した社員)" required>
              <Select name="userId" required defaultValue="">
                <option value="">選択してください</option>
                {staffOptions(db, user.storeId).map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
              </Select>
            </Field>
            <Field label="店舗 (空欄なら担当者の店舗)">
              <Select name="storeId" defaultValue="">
                <option value="">担当者の店舗</option>
                {db.stores.filter((s) => canAccessStore(user, s.id)).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label="投稿者のニックネーム"><Input name="reviewerName" /></Field>
            <Field label="コメント (あれば貼り付け)"><Textarea name="comment" rows={2} /></Field>
            <div className="flex flex-wrap gap-4 text-xs text-ink-2">
              <label className="flex items-center gap-2"><input type="checkbox" name="hasComment" className="h-4 w-4" /> コメントあり</label>
              <label className="flex items-center gap-2"><input type="checkbox" name="hasPhoto" className="h-4 w-4" /> 写真あり</label>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Field label="受注番号 (分かれば)"><Input name="orderRef" placeholder="O-2026-0123" /></Field>
              <Field label="ポイント (自動計算を上書き)"><Input type="number" name="points" min={0} max={10} placeholder="自動" /></Field>
            </div>
            <Field label="メモ"><Input name="note" /></Field>
            <Button type="submit">登録する</Button>
          </form>
        </Card>

        <Card className="@4xl:col-span-2" padded={false}>
          <div className="px-5 pt-5"><CardHeader title={`月ごとのポイント・支給額 (${rp.label})`} description="支給日は集計月の翌月末 (現金)。支給対象外に設定した社員は含めません" /></div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-4 py-2 text-left font-medium">集計月</th><th className="px-2 py-2 text-left font-medium">担当者</th><th className="px-2 py-2 text-right font-medium">件数</th><th className="px-2 py-2 text-right font-medium">ポイント</th><th className="px-2 py-2 text-right font-medium">支給額</th><th className="px-4 py-2 text-left font-medium">支給日</th></tr></thead>
              <tbody>
                {months.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-ink-3">この期間の口コミはありません</td></tr>}
                {months.map((m) => (
                  <tr key={`${m.month}_${m.userId}`} className="border-t border-line">
                    <td className="px-4 py-2 tnum">{m.month.replace("-", "年")}月</td>
                    <td className="px-2 py-2">{userName(m.userId)} <StoreTag store={db.stores.find((s) => s.id === users.get(m.userId)?.storeId)} short /></td>
                    <td className="px-2 py-2 text-right tnum">{m.count}</td>
                    <td className="px-2 py-2 text-right tnum">{m.points}</td>
                    <td className="px-2 py-2 text-right font-semibold tnum">{yen(m.yen)}</td>
                    <td className="px-4 py-2 text-xs tnum">{fmtDate(m.payOn)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="px-5 py-3 text-[11px] text-ink-3">口コミの件数の順位 (年間) はインセンティブの「口コミ MVP」になります。</p>
        </Card>
      </div>

      <Card className="mt-4" padded={false}>
        <div className="px-5 pt-5">
          <CardHeader
            title="登録した口コミ"
            description={`${list.length} 件${sp.unreplied === "1" ? " (返信なし)" : ""}${sp.unassigned === "1" ? " (担当者未確定)" : ""}`}
            action={sp.unreplied === "1" || sp.unassigned === "1" ? <a href="/kpi/reviews" className="text-xs text-accent hover:underline">すべて表示</a> : undefined}
          />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-4 py-2 text-left font-medium">投稿日</th><th className="px-2 py-2 text-left font-medium">担当者</th><th className="px-2 py-2 text-left font-medium">店舗</th><th className="px-2 py-2 text-left font-medium">星</th><th className="px-2 py-2 text-left font-medium">投稿者・コメント</th><th className="px-2 py-2 text-left font-medium">返信</th><th className="px-2 py-2 text-right font-medium">ポイント</th><th className="px-4 py-2" /></tr></thead>
            <tbody>
              {paged.items.length === 0 && <tr><td colSpan={8} className="px-4 py-8 text-center text-ink-3">登録はありません</td></tr>}
              {paged.items.map((r) => (
                <tr key={r.id} className="border-t border-line align-top">
                  <td className="px-4 py-2 text-xs tnum">
                    {fmtDate(r.postedOn)}
                    {uncountedLabel(r) && <span className="mt-1 block"><Badge tone="neutral" dot={false}>{uncountedLabel(r)}</Badge></span>}
                  </td>
                  <td className="px-2 py-2">
                    {r.userId ? userName(r.userId) : r.staffBy === "manual" ? <span className="text-ink-3">担当者なし (支給しない)</span> : <Badge tone="warn" dot={false}>担当者未確定</Badge>}
                    {users.get(r.userId) && !isPayable(users.get(r.userId)!, settings) && <span className="ml-1 text-[10px] text-ink-3">(支給対象外)</span>}
                    {r.googleId && <span className="block text-[10px] text-ink-3">{r.staffBy === "manual" ? "人が選んだ担当者" : r.userId ? "返信の名前から" : r.staffName ? `返信の名前「${r.staffName}」が決まりません` : r.reply ? "返信に名前がありません" : "返信がありません"}</span>}
                    {manage && canAccessStore(user, r.storeId) && (r.googleId || !r.userId) && (
                      <form action={setReviewStaff.bind(null, r.id)} className="mt-1 flex gap-1">
                        <input type="hidden" name="returnTo" value={here} />
                        <Select name="staff" defaultValue={r.userId || ""} className="h-7 w-36 text-xs">
                          <option value="" disabled>担当者を選ぶ</option>
                          {staffChoices.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
                          <option value="none">担当者なし (支給しない)</option>
                          {r.googleId && <option value="auto">返信の名前で決める</option>}
                        </Select>
                        <Button type="submit" size="sm" variant="secondary">変更</Button>
                      </form>
                    )}
                  </td>
                  <td className="px-2 py-2"><StoreTag store={db.stores.find((s) => s.id === r.storeId)} short /></td>
                  <td className="px-2 py-2 text-xs text-warn-ink">{r.rating ? "★".repeat(r.rating) : "-"}</td>
                  <td className="max-w-[20rem] px-2 py-2 text-xs text-ink-2">{r.reviewerName ?? ""}{r.comment ? ` 「${r.comment}」` : ""}{r.hasPhoto ? " (写真あり)" : ""}{r.note && <span className="block text-[11px] text-ink-3">{r.note}{r.sourceRef ? " · スプレッドシートから取込" : ""}</span>}{r.googleId && <span className="block text-[10px] text-ink-3">{isGoogleCreated(r) ? "Google から取り込み" : "Google の口コミとつなぎました (内容は登録のとき・スプレッドシートのまま)"}</span>}
                    {manage && isGoogleCreated(r) && canAccessStore(user, r.storeId) && (
                      <form action={setReviewPhoto.bind(null, r.id)} className="mt-1">
                        <input type="hidden" name="returnTo" value={here} />
                        <input type="hidden" name="photo" value={r.hasPhoto ? "0" : "1"} />
                        <button type="submit" className="text-[11px] text-accent hover:underline">{r.hasPhoto ? "写真なしにする" : "写真ありにする"}</button>
                      </form>
                    )}
                  </td>
                  <td className="max-w-[16rem] px-2 py-2 text-xs text-ink-2">{r.reply ? <span>「{r.reply.length > 60 ? `${r.reply.slice(0, 60)}…` : r.reply}」{r.repliedAt && <span className="block text-[10px] text-ink-3">{fmtDateTime(r.repliedAt)}</span>}</span> : r.googleId ? <Badge tone="warn" dot={false}>返信なし</Badge> : <span className="text-ink-3">-</span>}</td>
                  <td className="px-2 py-2 text-right tnum">{r.points}</td>
                  <td className="px-4 py-2 text-right">
                    {!r.googleId && (manage || r.createdBy === user.id) && (
                      <form action={deleteReview.bind(null, r.id)}>
                        <input type="hidden" name="returnTo" value="/kpi/reviews" />
                        <button type="submit" className="text-xs text-critical hover:underline">削除</button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="px-5 pb-4"><Pager paged={paged} path="/kpi/reviews" sp={sp} /></div>
      </Card>
    </div>
  );
}
