import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageSettings, isDemoAccount, isReviewAccount } from "@/lib/auth/permissions";
import { updateScheduleDefault } from "@/lib/actions/schedule-default";
import { firstStoreId, ruleScheduleStore, scheduleDefaultSettings, selfAssignUsers, usesHqDefault } from "@/lib/schedule-default";
import { ROLE_LABEL } from "@/lib/constants";
import { Button, Card, CardHeader, Field, Note, Select } from "@/components/ui";

/**
 * 予定表の初期表示の店舗 (お客様のご要望 2026-12-01「■2」: 本部・管理者は合志店、社員ごとに本部なども)。
 * 決まりと設定は src/lib/schedule-default.ts。変更は管理者 (actions/schedule-default.ts)
 */
export async function DefaultStoreTab() {
  const user = await requireUser();
  const db = getDb();
  const admin = canManageSettings(user);
  const set = scheduleDefaultSettings(db);
  const storeName = (v: string) => (v === "all" ? "全社" : (db.stores.find((s) => s.id === v)?.name ?? v));
  const people = db.users.filter((u) => u.active && !isReviewAccount(u) && (isDemoAccount(u) === isDemoAccount(user)) && u.signupStatus !== "pending" && u.signupStatus !== "rejected");
  const selfIds = selfAssignUsers(db);
  const options = [...db.stores.map((s) => ({ id: s.id, name: s.name })), { id: "all", name: "全社" }];
  return (
    <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-[minmax(0,1fr)_340px]">
      <Card>
        <CardHeader title="予定表の初期表示の店舗" description="予定表を開いたときに最初に出す店舗です。開いたあとは、店舗のタブでいつでもほかの店舗・全社に切り替えられます" />
        <form action={updateScheduleDefault} className="space-y-4">
          <input type="hidden" name="selfSent" value="1" />
          <fieldset disabled={!admin} className="space-y-4">
            <div className="max-w-sm">
              <Field label="本部・管理者の初期表示" hint={`本部スタッフ・管理者・本部の所属の社員。既定は ${storeName(firstStoreId(db))}`}>
                <Select name="hq" defaultValue={set.hq ?? ""}>
                  <option value="">{storeName(firstStoreId(db))} (既定)</option>
                  {options.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm" data-testid="schedule-default-table">
                <thead>
                  <tr className="text-left text-xs text-ink-3">
                    <th className="py-1.5 pr-2 font-medium">社員</th>
                    <th className="py-1.5 pr-2 font-medium">ロール・所属</th>
                    <th className="py-1.5 pr-2 font-medium">決まりどおりのとき</th>
                    <th className="py-1.5 pr-2 font-medium">この社員の初期表示</th>
                    <th className="py-1.5 font-medium">予定の担当者の初期値</th>
                  </tr>
                </thead>
                <tbody>
                  {people.map((u) => (
                    <tr key={u.id} className="border-t border-line">
                      <td className="py-1.5 pr-2 whitespace-nowrap text-ink">{u.name}</td>
                      <td className="py-1.5 pr-2 text-xs whitespace-nowrap text-ink-2">
                        {ROLE_LABEL[u.role]} · {storeName(u.storeId)}
                      </td>
                      <td className="py-1.5 pr-2 text-xs whitespace-nowrap text-ink-2">
                        {storeName(ruleScheduleStore(db, u))}
                        {usesHqDefault(db, u) && <span className="text-ink-3"> (本部・管理者)</span>}
                      </td>
                      <td className="py-1.5">
                        <Select name={`u.${u.id}`} defaultValue={set.users[u.id] ?? ""} aria-label={`${u.name} さんの初期表示`} className="h-9 w-auto py-1">
                          <option value="">決まりどおり</option>
                          {options.map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.name}
                            </option>
                          ))}
                        </Select>
                      </td>
                      <td className="py-1.5 text-xs text-ink-2">
                        <input type="hidden" name={`selfShown.${u.id}`} value="1" />
                        <label className="inline-flex items-center gap-1.5 whitespace-nowrap">
                          <input type="checkbox" name={`self.${u.id}`} defaultChecked={selfIds.has(u.id)} className="h-4 w-4" data-testid="schedule-self-assign" />
                          自分 ({storeName(u.storeId)}の予定)
                        </label>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </fieldset>
          {admin ? <Button type="submit">保存</Button> : <p className="text-xs text-ink-3">変更は管理者が行います。</p>}
        </form>
      </Card>
      <Note>
        決まり: 合志店・中央店・西店・玉名店の社員はその店舗、本部・管理者は上の「本部・管理者の初期表示」。社員ごとに選んだ店舗があれば、そちらを先に使います。予定を登録するときの担当者の初期値は「未定」です。「予定の担当者の初期値」で「自分」にチェックした社員だけ、所属店舗の予定を登録するときに自分が初めから入ります (例: 本部の予定を入れる本部の社員)。ほかの画面から予定表を開くとき (「予定表で確認」など) は、その案件・予定の店舗の週の表示で開きます。
      </Note>
    </div>
  );
}
