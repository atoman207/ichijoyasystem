import { canManageAttendance, canManageAttendanceRules, canManagePunchDevices } from "@/lib/auth/permissions";
import { createPunchCode, registerCurrentDevice, updatePunchDevice } from "@/lib/actions/punch";
import { activePunchCodes, punchDeviceStores, punchDevices } from "@/lib/hr/devices";
import { fmtDateTime } from "@/lib/format";
import { saveAttendanceProfiles, saveAttendanceRules, saveExtraStaff, saveSharoushi } from "@/lib/actions/timecard";
import { attendanceEmployees, fixedOvertimeOf, hourlyRateOn, shiftOf, staffCategory, STAFF_CATEGORIES, STAFF_CATEGORY, WEEKDAY_JA } from "@/lib/hr/timecard";
import { PendingButton } from "@/components/ui/PendingButton";
import { Badge, Card, CardHeader, Field, Input, Note, Select, Textarea, buttonClass } from "@/components/ui";
import { documentSettings } from "@/lib/doc-settings";
import type { Ctx } from "./parts";

/** 勤怠の設定: 打刻端末 (店長は自店舗・本部・管理者は全店舗。店長に見えるのはこのカードだけ) / 決まり (管理者) / 社員ごと (区分・社員番号・シフト・固定残業・時給。本部・管理者) / 勤務表にだけ載せる社員 (アカウントなし) / 労務士の宛先と文面 (本部・管理者) */
export function SetupTab({ ctx }: { ctx: Ctx }) {
  const { db, user, today, settings: s, clerks } = ctx;
  const rules = canManageAttendanceRules(user);
  const users = attendanceEmployees(db);
  const back = "/attendance?tab=setup";
  const companyName = documentSettings(db).companyName;
  const shiftRows = [...s.shifts, { id: "", name: "", start: "", end: "", breaks: [] }];
  return (
    <div className="space-y-4">
      {canManagePunchDevices(user) && <DevicesCard ctx={ctx} />}
      {/* ここから下は本部・管理者 (店長は打刻端末だけ) */}
      {canManageAttendance(user) && (<>
      <Card>
        <CardHeader title="決まり" description={rules ? "シフト (始業・終業・休憩)・法定休日・固定残業・インセンティブの単価。変えた日から勤務表の計算が変わります (作った勤務表は作り直すと反映)" : "管理者が変更します"} />
        <form action={saveAttendanceRules} className="space-y-4">
          <input type="hidden" name="returnTo" value={back} />
          <fieldset disabled={!rules} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
              <Field label="打刻を使い始めた日" hint="この日より前は欠勤・打刻漏れを数えません">
                <Input type="date" name="startDate" defaultValue={s.startDate} />
              </Field>
              <Field label="法定休日の曜日" hint="ほかの休業日は所定休日">
                <Select name="legalHolidayWeekday" defaultValue={String(s.legalHolidayWeekday)}>
                  {WEEKDAY_JA.map((w, i) => (
                    <option key={i} value={i}>
                      {w}曜日
                    </option>
                  ))}
                </Select>
              </Field>
              <label className="flex items-center gap-2 self-end text-sm text-ink-2">
                <input type="checkbox" name="countEarlyStart" value="1" defaultChecked={s.countEarlyStart} /> 始業より前の時間もシフト外残業に数える
              </label>
              <Field label="打刻できる場所" hint="「打刻端末だけ」なら、個人のスマートフォン・パソコンからは打刻できません">
                <Select name="stampPolicy" defaultValue={s.stampPolicy}>
                  <option value="devices">店舗の打刻端末だけ</option>
                  <option value="anywhere">どこからでも (個人の端末からも)</option>
                </Select>
              </Field>
              <Field label="固定残業 (職人・時間/月)" hint="社員ごとの設定がない人の既定">
                <Input name="fixed_craft" inputMode="numeric" defaultValue={s.fixedOvertime.craft} />
              </Field>
              <Field label="固定残業 (事務・時間/月)">
                <Input name="fixed_office" inputMode="numeric" defaultValue={s.fixedOvertime.office} />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
              <fieldset className="space-y-1.5 rounded-lg border border-line p-3 text-sm text-ink-2">
                <legend className="px-1 text-sm font-medium text-ink">固定残業の対象に含めるもの</legend>
                <p className="text-xs text-ink-3">出勤日の終業より後の残業は、いつも対象です。実際の時間は、対象かどうかに関係なくすべて記録に残ります</p>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="scope_scheduled" value="1" defaultChecked={s.fixedScope.scheduledOff} /> 所定休日の労働 (休日出勤の日に働いた時間の全部)
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="scope_legal" value="1" defaultChecked={s.fixedScope.legalOff} /> 法定休日の労働 (休日出勤の日に働いた時間の全部)
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="scope_night" value="1" defaultChecked={s.fixedScope.night} /> 深夜 (22:00〜5:00) の残業 (外すと備考の「深夜残業」だけに出します)
                </label>
                <p className="text-xs text-ink-3">休日の労働を含めないときも、休日出勤の日の終業より後の残業は対象に数えます (休日出勤の時間内の分は振休で取ります)</p>
              </fieldset>
              <fieldset className="space-y-1.5 rounded-lg border border-line p-3 text-sm text-ink-2">
                <legend className="px-1 text-sm font-medium text-ink">締めのあとの自動化</legend>
                <label className="flex items-center gap-2">
                  <input type="checkbox" name="auto_build" value="1" defaultChecked={s.auto.build} /> 締めの翌日 (21 日) に、労務士へ送る勤務表を自動で作る
                </label>
                <label className="flex items-start gap-2">
                  <input type="checkbox" name="auto_send" value="1" defaultChecked={s.auto.send} className="mt-1" />
                  <span>確かめること (打刻漏れ・承認待ちなど) が 1 件もなければ、自動で確定して労務士へメールで送る</span>
                </label>
                <p className="text-xs text-ink-3">自動で作った勤務表は下書きです。手で直すまで毎日作り直します。2 つ目のチェックを外しているあいだは、自動では確定も送信もしません (本部・管理者が「労務士へ送る勤務表」で内容を確かめてから「確定」「送る」を押します)。チェックを入れても、確かめることがあるときは送らずに、本部・管理者にお知らせします</p>
              </fieldset>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-ink">シフト</h3>
              <div className="space-y-2">
                {shiftRows.map((sh, i) => (
                  <div key={i} className="grid grid-cols-2 gap-2 rounded-lg border border-line p-2 @3xl:grid-cols-[6rem_8rem_5rem_5rem_minmax(0,1fr)_auto]">
                    <Field label="ID">
                      <Input name={`shift_${i}_id`} defaultValue={sh.id} placeholder={i === s.shifts.length ? "新しいシフト" : ""} />
                    </Field>
                    <Field label="名前">
                      <Input name={`shift_${i}_name`} defaultValue={sh.name} />
                    </Field>
                    <Field label="始業">
                      <Input name={`shift_${i}_start`} defaultValue={sh.start} placeholder="08:00" />
                    </Field>
                    <Field label="終業">
                      <Input name={`shift_${i}_end`} defaultValue={sh.end} placeholder="17:00" />
                    </Field>
                    <div className="col-span-2 @3xl:col-span-1">
                      <span className="mb-1 block text-xs text-ink-2">休憩 (3 つまで)</span>
                      <div className="flex flex-wrap gap-1">
                        {[0, 1, 2].map((j) => (
                          <span key={j} className="inline-flex items-center gap-0.5">
                            <Input name={`shift_${i}_b${j}_start`} defaultValue={sh.breaks[j]?.start ?? ""} className="w-16" placeholder="10:30" aria-label={`休憩${j + 1}の始まり`} />
                            〜
                            <Input name={`shift_${i}_b${j}_end`} defaultValue={sh.breaks[j]?.end ?? ""} className="w-16" placeholder="10:45" aria-label={`休憩${j + 1}の終わり`} />
                          </span>
                        ))}
                      </div>
                    </div>
                    {i < s.shifts.length && (
                      <label className="flex items-center gap-1 self-end text-xs text-ink-2">
                        <input type="checkbox" name={`shift_${i}_remove`} value="1" /> 消す
                      </label>
                    )}
                  </div>
                ))}
              </div>
              <div className="mt-2 grid grid-cols-1 gap-2 @xl:grid-cols-2">
                <Field label="社員の既定のシフト">
                  <Select name="default_staff" defaultValue={s.defaultShift.staff}>
                    {s.shifts.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name} ({x.start}〜{x.end})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="パートの既定のシフト">
                  <Select name="default_part" defaultValue={s.defaultShift.part}>
                    {s.shifts.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name} ({x.start}〜{x.end})
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-ink">インセンティブ (勤務表の備考)</h3>
              <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-2">
                {(["review", "inspection"] as const).map((k) => {
                  const r = s.incentives[k];
                  return (
                    <div key={k} className="space-y-2 rounded-lg border border-line p-2">
                      <label className="flex items-center gap-2 text-sm font-medium text-ink">
                        <input type="checkbox" name={`${k}_enabled`} value="1" defaultChecked={r.enabled} /> {k === "review" ? "Google 口コミ (1 点あたり)" : "点検 (1 件あたり)"}
                      </label>
                      <div className="grid grid-cols-3 gap-2">
                        <Field label="円">
                          <Input name={`${k}_yen`} inputMode="numeric" defaultValue={r.yen} />
                        </Field>
                        <Field label="期間">
                          <Select name={`${k}_period`} defaultValue={r.period}>
                            <option value="prev_month">前月 1 日〜末日</option>
                            <option value="closing">締め (21 日〜20 日)</option>
                          </Select>
                        </Field>
                        <Field label="支給">
                          <Select name={`${k}_pay`} defaultValue={r.pay}>
                            <option value="cash">現金</option>
                            <option value="salary">成果給 (給与)</option>
                          </Select>
                        </Field>
                      </div>
                    </div>
                  );
                })}
                <div className="space-y-2 rounded-lg border border-line p-2">
                  <label className="flex items-center gap-2 text-sm font-medium text-ink">
                    <input type="checkbox" name="manday_enabled" value="1" defaultChecked={s.incentives.manDay.enabled} /> 月間人日 (店舗の職人・KPI の月次の手当)
                  </label>
                  <Field label="支給">
                    <Select name="manday_pay" defaultValue={s.incentives.manDay.pay}>
                      <option value="cash">現金</option>
                      <option value="salary">成果給 (給与)</option>
                    </Select>
                  </Field>
                </div>
                <div className="space-y-2 rounded-lg border border-line p-2">
                  <label className="flex items-center gap-2 text-sm font-medium text-ink">
                    <input type="checkbox" name="slip_enabled" value="1" defaultChecked={s.incentives.slip.enabled} /> 伝票件数 (事務・KPI の月次の手当)
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="支給">
                      <Select name="slip_pay" defaultValue={s.incentives.slip.pay}>
                        <option value="cash">現金</option>
                        <option value="salary">成果給 (給与)</option>
                      </Select>
                    </Field>
                    <Field label="この月の分まで (廃止)" hint="空 = 続ける">
                      <Input type="month" name="slip_until" defaultValue={s.incentives.slip.until ?? ""} />
                    </Field>
                  </div>
                </div>
              </div>
            </div>
          </fieldset>
          {rules && <PendingButton type="submit" className={buttonClass("primary", "md")}>決まりを保存</PendingButton>}
        </form>
      </Card>

      <Card padded={false}>
        <div className="p-4 pb-0">
          <CardHeader title="社員ごと" description="区分 (役員は労務士の勤務表に出しません)・労務士の勤務表の No・シフト・固定残業制 (適用する・しない / 時間 / 適用開始日)・パートの時給 (変更日から)。固定残業は、締めの始まりの日 (21 日) に有効な決まりをその月分に使います" />
        </div>
        <form action={saveAttendanceProfiles}>
          <input type="hidden" name="returnTo" value={back} />
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1080px] text-left text-xs">
              <thead className="bg-subtle text-ink-2">
                <tr>
                  <th className="px-2 py-2">社員</th>
                  <th className="px-2 py-2">区分</th>
                  <th className="px-2 py-2">No</th>
                  <th className="px-2 py-2">シフト</th>
                  <th className="px-2 py-2">固定残業制</th>
                  <th className="px-2 py-2">時間 / 月</th>
                  <th className="px-2 py-2">変更の適用開始日</th>
                  <th className="px-2 py-2">時給 (パート)</th>
                  <th className="px-2 py-2">時給の変更日</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const p = s.profiles[u.id] ?? {};
                  const cat = staffCategory(s, u, clerks);
                  const rate = hourlyRateOn(s, u.id, today);
                  return (
                    <tr key={u.id} className="border-t border-line">
                      <td className="px-2 py-1.5">
                        <input type="hidden" name="uid" value={u.id} />
                        <div className="font-medium text-ink">{u.name}</div>
                        <div className="text-[11px] text-ink-3">{db.stores.find((x) => x.id === u.storeId)?.shortName}</div>
                      </td>
                      <td className="px-2 py-1.5">
                        <Select name={`cat_${u.id}`} defaultValue={p.category ?? ""} aria-label={`${u.name} 区分`}>
                          <option value="">自動 ({STAFF_CATEGORY[cat].short})</option>
                          {STAFF_CATEGORIES.map((c) => (
                            <option key={c} value={c}>
                              {STAFF_CATEGORY[c].label}
                            </option>
                          ))}
                        </Select>
                      </td>
                      <td className="px-2 py-1.5">
                        <Input name={`no_${u.id}`} defaultValue={p.employeeNo ?? ""} className="w-16" aria-label={`${u.name} No`} />
                      </td>
                      <td className="px-2 py-1.5">
                        <Select name={`shift_${u.id}`} defaultValue={p.shiftId ?? ""} aria-label={`${u.name} シフト`}>
                          <option value="">既定 ({shiftOf(s, u, clerks).name})</option>
                          {s.shifts.map((x) => (
                            <option key={x.id} value={x.id}>
                              {x.name}
                            </option>
                          ))}
                        </Select>
                      </td>
                      {(() => {
                        const f = fixedOvertimeOf(s, u, clerks);
                        if (f.source === "none")
                          return (
                            <td className="px-2 py-1.5 text-ink-3" colSpan={3}>
                              {cat === "part" ? "パート (適用なし)" : "役員 (適用なし)"}
                            </td>
                          );
                        return (
                          <>
                            <td className="px-2 py-1.5">
                              <Select name={`fixedon_${u.id}`} defaultValue={f.on ? "1" : "0"} aria-label={`${u.name} 固定残業制`}>
                                <option value="1">適用する</option>
                                <option value="0">適用しない</option>
                              </Select>
                            </td>
                            <td className="px-2 py-1.5">
                              <Input name={`fixed_${u.id}`} defaultValue={f.on ? f.hours : ""} placeholder="0" className="w-16" inputMode="decimal" aria-label={`${u.name} 固定残業の時間`} />
                            </td>
                            <td className="px-2 py-1.5">
                              <Input type="date" name={`fixedfrom_${u.id}`} defaultValue={f.from ?? ""} aria-label={`${u.name} 固定残業の適用開始日`} />
                              {(p.fixedHistory ?? []).length > 0 && (
                                <ul className="mt-1 space-y-0.5 text-[10px] text-ink-3">
                                  {p.fixedHistory!.map((r) => (
                                    <li key={r.from} className="flex items-center gap-1">
                                      {r.from.replace(/-/g, "/")}〜 {r.on ? `${r.hours} 時間` : "適用なし"}
                                      <label className="ml-1 inline-flex items-center gap-0.5 text-critical-ink">
                                        <input type="checkbox" name={`fixeddel_${u.id}`} value={r.from} /> 消す
                                      </label>
                                    </li>
                                  ))}
                                </ul>
                              )}
                              {f.source === "category" && <div className="mt-0.5 text-[10px] text-ink-3">区分の既定</div>}
                            </td>
                          </>
                        );
                      })()}
                      <td className="px-2 py-1.5">
                        <Input name={`rate_${u.id}`} defaultValue={rate?.yen ?? ""} className="w-20" inputMode="numeric" aria-label={`${u.name} 時給`} />
                        {(p.rates?.length ?? 0) > 1 && <div className="text-[10px] text-ink-3">{p.rates!.map((r) => `${r.from}〜 ${r.yen}`).join(" / ")}</div>}
                      </td>
                      <td className="px-2 py-1.5">
                        <Input type="date" name={`ratefrom_${u.id}`} defaultValue={rate?.from ?? ""} aria-label={`${u.name} 時給の変更日`} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="border-t border-line p-3">
            <PendingButton type="submit" className={buttonClass("primary", "md")}>社員ごとの設定を保存</PendingButton>
            <span className="ml-3 text-xs text-ink-3">時給を変えるときは新しい時給と変更日を入れます (前の時給は履歴に残り、勤務表の備考に「時給変更」と書きます)。</span>
          </div>
        </form>
      </Card>

      <Card padded={false}>
        <div id="extra-staff" className="p-4 pb-0">
          <CardHeader
            title="勤務表にだけ載せる社員 (アカウントなし)"
            description="アカウントがなく打刻しない社員。労務士へ送る勤務表に行を入れます (数字は手で入力)。以前の表を取り込むと、アカウントに当たらなかった人がここに入ります。退職などで載せなくなったら「最後の月」を入れるか削除します"
          />
        </div>
        <form action={saveExtraStaff}>
          <input type="hidden" name="returnTo" value={`${back}#extra-staff`} />
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-xs">
              <thead className="bg-subtle text-ink-2">
                <tr>
                  <th className="px-2 py-2">氏名</th>
                  <th className="px-2 py-2">区分</th>
                  <th className="px-2 py-2">No</th>
                  <th className="px-2 py-2">時給 (パート)</th>
                  <th className="px-2 py-2">最後の月 (空 = 続ける)</th>
                  <th className="px-2 py-2">削除</th>
                </tr>
              </thead>
              <tbody>
                {[...s.extraStaff, undefined].map((e, i) => (
                  <tr key={e?.key ?? "new"} className="border-t border-line">
                    <td className="px-2 py-1.5">
                      <Input name={`x_${i}_name`} defaultValue={e?.name ?? ""} placeholder={e ? undefined : "追加する人の氏名"} aria-label="氏名" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Select name={`x_${i}_kind`} defaultValue={e?.kind ?? "staff"} aria-label="区分">
                        <option value="staff">社員</option>
                        <option value="part">パート</option>
                      </Select>
                    </td>
                    <td className="px-2 py-1.5">
                      <Input name={`x_${i}_no`} defaultValue={e?.employeeNo ?? ""} className="w-16" aria-label="No" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input name={`x_${i}_rate`} defaultValue={e?.hourlyRate ?? ""} className="w-20" inputMode="numeric" aria-label="時給" />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="month" name={`x_${i}_until`} defaultValue={e?.until ?? ""} aria-label="最後の月" />
                    </td>
                    <td className="px-2 py-1.5">
                      {e && (
                        <label className="flex items-center gap-1 text-critical">
                          <input type="checkbox" name={`x_${i}_remove`} value="1" /> 削除
                        </label>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-line p-3">
            <PendingButton type="submit" className={buttonClass("primary", "md")}>勤務表にだけ載せる社員を保存</PendingButton>
            <span className="ml-3 text-xs text-ink-3">アカウントを作った人は打刻から計算するので、ここから外れます。</span>
          </div>
        </form>
      </Card>

      <Card>
        <CardHeader title="労務士" description="勤務表の宛名・送り先と、メールの件名・本文の既定。{月}・{期間}・{会社}・{宛名} を差し込みます" />
        <form action={saveSharoushi} className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          <input type="hidden" name="returnTo" value={back} />
          <Field label="宛名 (勤務表の「○○ 御中」)">
            <Input name="name" defaultValue={s.sharoushi.name} placeholder="○○労務士事務所" />
          </Field>
          <Field label="送り先のメールアドレス (複数はカンマ区切り)">
            <Input name="to" defaultValue={s.sharoushi.to} placeholder="roumu@example.jp" />
          </Field>
          <Field label="労務士事務所の住所" hint="控え (勤務表・メールには載せません)">
            <Input name="address" defaultValue={s.sharoushi.address} placeholder="〒000-0000 熊本県…" />
          </Field>
          <Field label="労務士事務所の電話番号" hint="控え">
            <Input name="tel" defaultValue={s.sharoushi.tel} placeholder="096-000-0000" inputMode="tel" />
          </Field>
          <Field label="勤務表の 2 行目の会社名" hint="空のときは帳票の会社名。以前の表を取り込むと、その表の書き方 (空白を含む) が入ります" className="@xl:col-span-2">
            <Input name="companyLine" defaultValue={s.sharoushi.companyLine} placeholder={companyName} />
          </Field>
          <Field label="件名" className="@xl:col-span-2">
            <Input name="subject" defaultValue={s.sharoushi.subject} />
          </Field>
          <Field label="本文" className="@xl:col-span-2">
            <Textarea name="body" rows={6} defaultValue={s.sharoushi.body} />
          </Field>
          <div className="@xl:col-span-2">
            <PendingButton type="submit" className={buttonClass("primary", "md")}>労務士の宛先・文面を保存</PendingButton>
          </div>
        </form>
        {!s.sharoushi.to && <div className="mt-3"><Note tone="warn">送り先がまだ設定されていません。</Note></div>}
      </Card>
      </>)}
    </div>
  );
}

/** 店舗の打刻端末 (登録・名前・登録を外す。お客様のご要望 2026-12-01「■5」)。src/lib/hr/devices.ts */
function DevicesCard({ ctx }: { ctx: Ctx }) {
  const { db, device, user } = ctx;
  // 店長は自店舗の端末だけ (登録番号・一覧・店舗の選択)。お客様のご連絡 2026-12-09
  const mine = (storeId: string) => canManagePunchDevices(user, storeId);
  const devices = punchDevices(db).filter((d) => mine(d.storeId));
  const codes = activePunchCodes(db).filter((c) => mine(c.storeId));
  const back = "/attendance?tab=setup#devices";
  const nameOf = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const allStores = punchDeviceStores(db.stores, user).length === db.stores.length;
  const storeOptions = punchDeviceStores(db.stores, user).map((st) => (
    <option key={st.id} value={st.id}>
      {st.name}
    </option>
  ));
  const stats = { live: devices.filter((d) => !d.revokedAt), gone: devices.filter((d) => d.revokedAt) };
  return (
    <Card id="devices">
      <CardHeader
        title={`打刻端末 (${stats.live.length})`}
        description={`打刻できる端末 (事務所のタブレット・店舗のデスクトップパソコン・店舗用携帯電話・店長のスマートフォン)。登録した端末では、ログインせずに全社員が名前を押して打刻できます (どの店舗の端末でも)。${allStores ? "" : "店長は自店舗に置く端末を登録・変更できます。"}`}
      />
      {codes.length > 0 && (
        <div className="mb-3 space-y-1 rounded-xl border-2 border-accent/40 bg-accent-soft/30 p-3">
          {codes.map((c) => (
            <p key={c.code} className="text-sm text-ink">
              {c.name} の登録番号 <span className="text-xl font-semibold tracking-widest tabular-nums" data-testid="punch-code">{c.code.slice(0, 4)}-{c.code.slice(4)}</span>
              <span className="ml-2 text-xs text-ink-3">{fmtDateTime(c.expiresAt)} まで・1 回だけ</span>
            </p>
          ))}
          <p className="text-xs text-ink-2">登録する端末のブラウザーで <span className="font-medium">ichijoya-system.jp/punch</span> を開き、この番号を入れてください。登録できたら、その画面をブックマークかホーム画面に置くと便利です。</p>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
        <form action={createPunchCode} className="space-y-2 rounded-lg border border-line p-3">
          <input type="hidden" name="returnTo" value={back} />
          <div className="text-sm font-medium text-ink">端末を登録する (登録番号を出す)</div>
          <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
            <Field label="端末の名前"><Input name="name" required placeholder="合志店 事務所のタブレット" /></Field>
            <Field label="置いてある店舗"><Select name="storeId" required>{storeOptions}</Select></Field>
          </div>
          <PendingButton type="submit" className={buttonClass("primary", "sm")}>登録番号を出す</PendingButton>
        </form>
        <div className="rounded-lg border border-line p-3">
          <div className="text-sm font-medium text-ink">今お使いの端末</div>
          {device ? (
            <p className="mt-1 text-sm text-ink-2">
              この端末は「{device.name}」として登録されています。<a href="/punch" className="text-accent hover:underline">打刻端末の画面を開く</a>
            </p>
          ) : (
            <form action={registerCurrentDevice} className="mt-1 space-y-2">
              <input type="hidden" name="returnTo" value={back} />
              <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
                <Field label="端末の名前"><Input name="name" required placeholder="中央店 デスクトップ" /></Field>
                <Field label="置いてある店舗"><Select name="storeId" required>{storeOptions}</Select></Field>
              </div>
              <PendingButton type="submit" className={buttonClass("secondary", "sm")}>この端末を打刻端末にする</PendingButton>
              <p className="text-xs text-ink-3">登録した端末では、ログインしないまま全社員の名前で打刻できます。打刻に使う端末だけを登録し、スマートフォンをなくしたとき・使わなくなったときは下の一覧で「登録を外す」を押してください。</p>
            </form>
          )}
        </div>
      </div>
      {stats.live.length === 0 ? (
        <div className="mt-3"><Note tone="warn">打刻端末がまだありません。{ctx.settings.stampPolicy === "devices" ? "登録するまで、だれも打刻できません。" : ""}</Note></div>
      ) : (
        <ul className="mt-3 divide-y divide-line text-sm">
          {stats.live.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-2 py-2">
              <form action={updatePunchDevice} className="flex flex-wrap items-center gap-2">
                <input type="hidden" name="id" value={d.id} />
                <input type="hidden" name="returnTo" value={back} />
                <Input name="name" defaultValue={d.name} className="w-56" aria-label="端末の名前" />
                <Select name="storeId" defaultValue={d.storeId} aria-label="店舗">{storeOptions}</Select>
                <PendingButton type="submit" name="op" value="save" className={buttonClass("ghost", "sm")}>名前を保存</PendingButton>
                <PendingButton type="submit" name="op" value="revoke" className={buttonClass("danger", "sm")}>登録を外す</PendingButton>
              </form>
              <span className="text-xs text-ink-3">
                登録 {fmtDateTime(d.createdAt)} ({nameOf(d.createdBy)}) · {d.lastUsedAt ? `最後の打刻 ${fmtDateTime(d.lastUsedAt)}` : "まだ打刻はありません"}
              </span>
              {device?.id === d.id && <Badge tone="good" dot={false}>この端末</Badge>}
            </li>
          ))}
        </ul>
      )}
      {stats.gone.length > 0 && <p className="mt-2 text-xs text-ink-3">登録を外した端末: {stats.gone.map((d) => `${d.name} (${fmtDateTime(d.revokedAt!)})`).join("・")}</p>}
    </Card>
  );
}
