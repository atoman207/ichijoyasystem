import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canManageIntegrations, canManageKpi, canViewStaffKpi, scopeByStore } from "@/lib/auth/permissions";
import { createReview, deleteReview } from "@/lib/actions/kpi";
import { disconnectGoogleReviews, saveGoogleReviewSetup, setReviewPhoto, setReviewStaff, syncGoogleReviewsNow } from "@/lib/actions/google-reviews";
import { defaultCountFrom, isCountedReview, isDeptLocation, isDeptReview, isGoogleCreated, isReviewUnreplied, jstToday, reviewMonthCheck, reviewNeedsStaff, uncountedLabel } from "@/lib/google-reviews";
import { gbpStatus } from "@/lib/google/business-reviews";
import { fmtDateTime } from "@/lib/format";
import { inPeriod, reviewMonths } from "@/lib/kpi";
import { isPayable, isZeroPay, kpiSettings } from "@/lib/kpi-settings";
import { competitionRanks, computeIncentives } from "@/lib/incentive";
import { readIncentiveYear } from "@/lib/incentive-year";
import { RankingBoard } from "@/components/kpi/RankingBoard";
import { Camera } from "lucide-react";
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
  const gbp = gbpStatus();
  // 集計・支給から外す社員 (設定) は記録だけ残し、一覧に出さない。支給額を 0 円にする社員 (役員など) は件数・ポイントを出し、支給額は 0 円
  // (お客様のご要望 2026-12-17 夜「■3」)
  const payableReviews = visible.filter((r) => {
    const u = users.get(r.userId);
    return u && isPayable(u, settings);
  });
  const months = reviewMonths(payableReviews, settings.reviewYenPerPoint, null)
    .filter((m) => {
      const u = users.get(m.userId);
      return u && canViewStaffKpi(user, u);
    })
    .map((m) => (isZeroPay(m.userId, settings) ? { ...m, yen: 0, zeroPay: true } : { ...m, zeroPay: false }));
  const monthList = [...new Set(months.map((m) => m.month))];
  // MVP ベスト 3 (お客様のご指示 2026-12-19: 累計点数 = 口コミのポイントの合計。インセンティブの「口コミ MVP」・ランキングと同じ基準。支給の対象の社員だけ)
  const counted = db.reviews.filter((r) => isCountedReview(r) && inPeriod(r.postedOn, rp.period));
  const mvpCounts = new Map<string, { n: number; points: number }>();
  for (const r of counted) {
    const u = r.userId ? users.get(r.userId) : undefined;
    if (!u || !isPayable(u, settings) || isZeroPay(u.id, settings)) continue;
    const cur = mvpCounts.get(u.id) ?? { n: 0, points: 0 };
    mvpCounts.set(u.id, { n: cur.n + 1, points: cur.points + r.points });
  }
  let mvpRows: { rank: number; name: string; storeId?: string; points: number; detail: string }[];
  if (rp.fy !== null && rp.period) {
    // 年度: インセンティブの計算そのもの (入社 4 か月目からの支給の対象・所属の月割りも同じ)
    const year = readIncentiveYear(db, rp.fy);
    const inc = computeIncentives(db, rp.period, settings, year.adjust, undefined, year);
    mvpRows = (inc.rankings.find((x) => x.key === "reviews")?.rows ?? []).filter((x) => x.rank <= 3).map((x) => ({ rank: x.rank, name: x.name ?? userName(x.userId), storeId: users.get(x.userId)?.storeId, points: x.points, detail: `${mvpCounts.get(x.userId)?.n ?? 0} 件` }));
  } else {
    const mvpIds = [...mvpCounts.keys()].filter((id) => mvpCounts.get(id)!.points > 0);
    const mvpRank = competitionRanks(mvpIds, (id) => mvpCounts.get(id)!.points);
    mvpRows = mvpIds
      .map((id) => ({ rank: mvpRank.get(id)!, name: userName(id), storeId: users.get(id)?.storeId, points: mvpCounts.get(id)!.points, detail: `${mvpCounts.get(id)!.n} 件` }))
      .filter((x) => x.rank <= 3)
      .sort((a, b) => a.rank - b.rank || b.points - a.points);
  }
  // 会社全体の口コミの件数 (担当者なし・部署の口コミ・支給対象外の社員の口コミも数える)
  const noStaff = counted.filter((r) => !r.userId).length;
  const deptCount = counted.filter((r) => !r.userId && isDeptReview(r, gbp.settings)).length;
  // 一覧の絞り込み: 返信なし・担当者未確定 (お客様のご要望 2026-12-11「■12」)。部署 (ショールーム) の口コミは名前がなくてよい
  const pending = (r: (typeof visible)[number]) => reviewNeedsStaff(r, gbp.settings);
  const list = [...visible].filter((r) => (sp.unreplied !== "1" || isReviewUnreplied(r)) && (sp.unassigned !== "1" || pending(r))).sort((a, b) => b.postedOn.localeCompare(a.postedOn));
  const paged = paginate(list, sp.page, 50);
  const manage = canManageKpi(user);
  const admin = canManageIntegrations(user);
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
  const check = reviewMonthCheck(scopeByStore(user, db.reviews), `${cm}-01`, cmEnd, gbp.settings);
  const checkOpen = check.unassigned.filter((r) => r.staffBy !== "manual");
  const staffChoices = staffOptions(db, user.storeId);
  const here = `/kpi/reviews?${new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "msg" && k !== "err") as [string, string][]).toString()}`;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="KPI · Google 口コミ" description="口コミの返信で名前を出した担当者にポイント (星の評価・コメント・写真で 1 点ずつ・最大 3 点)。投稿日 (手入力の口コミは入力日) の月で集計し、翌月末に現金で支給します" />
      <KpiTabs current="/kpi/reviews" sp={sp} user={user} />
      <PeriodSelect action="/kpi/reviews" value={rp.value} startMonth={settings.fiscalStartMonth} today={today} />

      {/* MVP ベスト 3 と口コミの件数 (お客様のご要望 2026-12-17 夜「■3」: 日常的に確かめる情報を上に) */}
      <RankingBoard
        testId="review-mvp"
        title={`Google 口コミ MVP ベスト 3 (${rp.label})`}
        description={`この期間の口コミ 合計 ${counted.length} 件${noStaff ? ` (うち担当者のいない口コミ ${noStaff} 件${deptCount ? `・そのうちショールームなど部署の口コミ ${deptCount} 件` : ""})` : ""}。順位は累計点数 (口コミのポイントの合計。年間インセンティブの口コミ MVP と同じ基準) で、支給の対象外の社員は順位に入れません`}
        rankings={[{ key: "reviews", label: "口コミの累計点数", unit: "点", rows: mvpRows }]}
        stores={db.stores}
      />
      <Card padded={false} id="months">
        <div className="px-5 pt-5"><CardHeader title={`月ごとのポイント・支給額 (${rp.label})`} description="支給日は集計月の翌月末 (現金)。月を押すと担当者ごとの内訳を開きます。支給額を 0 円にする社員 (役員など) は件数・ポイントだけを表示します" /></div>
        {monthList.length === 0 && <p className="px-5 pb-6 text-center text-sm text-ink-3">この期間の口コミはありません</p>}
        <div className="divide-y divide-line border-t border-line">
          {monthList.map((month, i) => {
            const rows = months.filter((m) => m.month === month);
            const sum = rows.reduce((a, m) => ({ count: a.count + m.count, points: a.points + m.points, yen: a.yen + m.yen }), { count: 0, points: 0, yen: 0 });
            return (
              <details key={month} open={i === 0} className="group" data-testid="review-month">
                <summary className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5 text-sm hover:bg-subtle/60">
                  <span className="font-semibold tnum text-ink">{month.replace("-", "年")}月</span>
                  <span className="text-xs text-ink-2 tnum">{sum.count} 件 · {sum.points} ポイント</span>
                  <span className="ml-auto font-semibold tnum text-ink">支給 {yen(sum.yen)}</span>
                  <span className="text-[11px] text-accent group-open:hidden">開く</span>
                  <span className="hidden text-[11px] text-accent group-open:inline">閉じる</span>
                </summary>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[520px] text-sm">
                    <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-5 py-1.5 text-left font-medium">担当者</th><th className="px-2 py-1.5 text-right font-medium">件数</th><th className="px-2 py-1.5 text-right font-medium">ポイント</th><th className="px-2 py-1.5 text-right font-medium">支給額</th><th className="px-5 py-1.5 text-left font-medium">支給日</th></tr></thead>
                    <tbody>
                      {rows.map((m) => (
                        <tr key={`${m.month}_${m.userId}`} className="border-t border-line">
                          <td className="px-5 py-1.5">{userName(m.userId)} <StoreTag store={db.stores.find((s) => s.id === users.get(m.userId)?.storeId)} short /></td>
                          <td className="px-2 py-1.5 text-right tnum">{m.count}</td>
                          <td className="px-2 py-1.5 text-right tnum">{m.points}</td>
                          <td className="px-2 py-1.5 text-right font-semibold tnum">{m.zeroPay ? <span className="text-xs font-normal text-ink-3">支給対象外 · 0 円</span> : yen(m.yen)}</td>
                          <td className="px-5 py-1.5 text-xs tnum">{m.zeroPay ? "-" : fmtDate(m.payOn)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            );
          })}
        </div>
        <p className="px-5 py-3 text-[11px] text-ink-3">口コミのポイントの合計 (年間の累計点数) の順位が、インセンティブの「口コミ MVP」になります。担当者のいない口コミ (部署の口コミ・担当者なし) は支給に入りませんが、口コミの件数には入ります。</p>
      </Card>
      <Card className="mt-4" padded={false} id="list">
        <div className="px-5 pt-5">
          <CardHeader
            title="登録した口コミ"
            description={`${list.length} 件${sp.unreplied === "1" ? " (返信なし)" : ""}${sp.unassigned === "1" ? " (担当者未確定)" : ""}`}
            action={sp.unreplied === "1" || sp.unassigned === "1" ? <a href="/kpi/reviews" className="text-xs text-accent hover:underline">すべて表示</a> : undefined}
          />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-4 py-2 text-left font-medium">投稿日</th><th className="px-2 py-2 text-left font-medium">担当者</th><th className="px-2 py-2 text-left font-medium">店舗</th><th className="px-2 py-2 text-left font-medium">星</th><th className="px-2 py-2 text-left font-medium">写真</th><th className="px-2 py-2 text-left font-medium">投稿者・コメント</th><th className="px-2 py-2 text-left font-medium">返信</th><th className="px-2 py-2 text-right font-medium">ポイント</th><th className="px-4 py-2" /></tr></thead>
            <tbody>
              {paged.items.length === 0 && <tr><td colSpan={9} className="px-4 py-8 text-center text-ink-3">登録はありません</td></tr>}
              {paged.items.map((r) => (
                <tr key={r.id} className="border-t border-line align-top">
                  <td className="px-4 py-2 text-xs tnum">
                    {fmtDate(r.postedOn)}
                    {uncountedLabel(r) && <span className="mt-1 block"><Badge tone="neutral" dot={false}>{uncountedLabel(r)}</Badge></span>}
                  </td>
                  <td className="px-2 py-2">
                    {r.userId ? userName(r.userId) : r.staffBy === "manual" ? <span className="text-ink-3">担当者なし (支給しない)</span> : isDeptReview(r, gbp.settings) ? <span className="text-ink-2"><Badge tone="neutral" dot={false}>部署の口コミ</Badge><span className="block text-[10px] text-ink-3">担当者なし (支給しない・件数に入ります)</span></span> : <Badge tone="warn" dot={false}>担当者未確定</Badge>}
                    {users.get(r.userId) && (!isPayable(users.get(r.userId)!, settings) || isZeroPay(r.userId, settings)) && <span className="ml-1 text-[10px] text-ink-3">(支給対象外)</span>}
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
                  <td className="px-2 py-2">
                    {/* 写真の有無 (Google の API に写真の有無がないため人が決める。お客様のご要望 2026-12-17 夜「■3」: 目立つボタンに) */}
                    {manage && isGoogleCreated(r) && canAccessStore(user, r.storeId) ? (
                      <form action={setReviewPhoto.bind(null, r.id)}>
                        <input type="hidden" name="returnTo" value={here} />
                        <input type="hidden" name="photo" value={r.hasPhoto ? "0" : "1"} />
                        <button
                          type="submit"
                          data-testid="review-photo-toggle"
                          aria-pressed={Boolean(r.hasPhoto)}
                          title={r.hasPhoto ? "押すと「写真なし」に戻します" : "写真つきの口コミなら押してください (1 ポイント増えます)"}
                          className={r.hasPhoto ? "inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-good bg-good-soft px-2.5 py-1 text-xs font-semibold text-good-ink hover:opacity-80" : "inline-flex items-center gap-1 whitespace-nowrap rounded-full border-2 border-accent bg-panel px-2.5 py-1 text-xs font-semibold text-accent hover:bg-accent-soft"}
                        >
                          <Camera className="h-3.5 w-3.5" aria-hidden />
                          {r.hasPhoto ? "写真あり ✓" : "写真ありにする"}
                        </button>
                      </form>
                    ) : r.hasPhoto ? (
                      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-good-soft px-2 py-0.5 text-xs text-good-ink"><Camera className="h-3.5 w-3.5" aria-hidden />写真あり</span>
                    ) : (
                      <span className="text-xs text-ink-3">なし</span>
                    )}
                  </td>
                  <td className="max-w-[20rem] px-2 py-2 text-xs text-ink-2">{r.reviewerName ?? ""}{r.comment ? ` 「${r.comment}」` : ""}{r.note && <span className="block text-[11px] text-ink-3">{r.note}{r.sourceRef ? " · スプレッドシートから取込" : ""}</span>}{r.googleId && <span className="block text-[10px] text-ink-3">{isGoogleCreated(r) ? "Google から取り込み" : "Google の口コミとつなぎました (内容は登録のとき・スプレッドシートのまま)"}</span>}</td>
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

      {/* 日常的に使わない項目は下に (Google からの自動の取り込み・集計の確認・口コミの手動登録。お客様のご要望 2026-12-17 夜「■3」) */}
      <div className="mt-6 grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        {manage && (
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
                    <input type="hidden" name="deptSent" value="1" />
                    {gbp.settings.locations.map((l) => (
                      <Field key={l.name} label={`${l.title}${l.address ? ` (${l.address})` : ""}`}>
                        <Select name={`loc:${l.name}`} defaultValue={l.storeId ?? ""}>
                          <option value="">取り込まない</option>
                          {db.stores.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
                        </Select>
                        <label className="mt-1 flex items-center gap-2 text-[11px] text-ink-2">
                          <input type="checkbox" name={`dept:${l.name}`} defaultChecked={isDeptLocation(l)} className="h-3.5 w-3.5" />
                          部署の口コミ (返信に担当者の名前がなくてもよい・支給しない・件数には入れる。名前を書いた返信はその社員の口コミ)
                        </label>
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
                  <ul className="text-xs text-ink-2">{gbp.settings.locations.map((l) => <li key={l.name}>{l.title} → {db.stores.find((st) => st.id === l.storeId)?.name ?? "取り込まない"}{isDeptLocation(l) ? " (部署の口コミ)" : ""}</li>)}</ul>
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
        )}
        {manage && (
          <Card id="check">
            <CardHeader title={`集計の確認 (${Number(cm.slice(0, 4))}年${Number(cm.slice(5, 7))}月に投稿された口コミ)`} description="担当者未確定の口コミは支給に入りません。返信していない口コミは、返信の文に名前を書くと担当者が決まります。ショールームなど部署の口コミは、名前がなくても担当者未確定にしません" />
            <form method="get" action="/kpi/reviews" className="mb-3 flex items-end gap-2">
              <Field label="集計月"><Input type="month" name="cm" defaultValue={cm} /></Field>
              <Button type="submit" size="sm" variant="secondary">表示</Button>
            </form>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <a href={`/kpi/reviews?unassigned=1&month=${cm}`} className={`rounded-lg border px-3 py-2 ${checkOpen.length ? "border-warn bg-warn-soft text-warn-ink" : "border-line text-ink-2"}`}>担当者未確定 <span className="text-lg font-semibold tnum">{checkOpen.length}</span> 件</a>
              <a href={`/kpi/reviews?unreplied=1&month=${cm}`} className={`rounded-lg border px-3 py-2 ${check.unreplied.length ? "border-warn bg-warn-soft text-warn-ink" : "border-line text-ink-2"}`}>返信なし <span className="text-lg font-semibold tnum">{check.unreplied.length}</span> 件</a>
            </div>
          </Card>
        )}
        <div className="@4xl:col-span-2">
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
        </div>
      </div>
    </div>
  );
}
