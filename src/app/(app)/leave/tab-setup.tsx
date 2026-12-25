import { canManageLeaveGrants, canManageLeaveSettings } from "@/lib/auth/permissions";
import { fmtDate } from "@/lib/format";
import { fmtDays, OPENING_COLUMNS } from "@/lib/hr/leave";
import { applyLeaveImportBatch, editLeaveImportRow, importLeaveBalances, saveLeaveRules, uploadLeaveImport } from "@/lib/actions/leave";
import { balancePlanText, leavePlanText, planLeaveImport, type BalancePlanRow } from "@/lib/hr/leave-import";
import { readLeaveBatch } from "@/lib/hr/leave-import-batch";
import { PendingButton } from "@/components/ui/PendingButton";
import { Badge, Button, Card, CardHeader, Field, Input, Note, Select, Textarea } from "@/components/ui";
import type { Ctx } from "./parts";
import { TimeSelect } from "@/components/ui/TimeSelect";

/** 切り替え時点の残日数の取込 (本部・管理者) と、有給・振休のルール (管理者) */
export async function SetupTab({ ctx }: { ctx: Ctx }) {
  const { user, settings } = ctx;
  const hidden = <input type="hidden" name="returnTo" value={ctx.returnTo} />;
  return (
    <div className="space-y-4">
    {canManageLeaveGrants(user) && <ImportCard ctx={ctx} />}
    <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
      {canManageLeaveGrants(user) && (
        <Card>
          <CardHeader
            title="切り替え時点の残日数の取込 (貼り付け)"
            description="有給管理表 (社員ごとのシート) の「本年基準日」「当年度分の残日数」「繰越分の残日数」と、休日出勤管理表の未取得の振休を、社員 1 人 1 行で貼り付けます。同じ社員をもう一度取り込むと、前回の取込分を置き換えます"
          />
          <form action={importLeaveBalances} className="space-y-2">
            {hidden}
            <div className="rounded-lg border border-line bg-subtle/60 px-3 py-2 text-xs text-ink-2">
              列の順番: {OPENING_COLUMNS.map((c, i) => `${i + 1}. ${c}`).join("　")}
              <div className="mt-1 text-ink-3">例 (タブ区切り・カンマ区切りどちらでも。見出しの行は読み飛ばします): 山田 太郎, 2026/3/12, 16, 15, 2026/11/30, 1.5</div>
              <div className="mt-1 text-ink-3">日数は 0.5 日単位。社員は氏名 (空白は無視)・名字だけ (同じ名字がいなければ)・ログイン ID で指定できます。有効期限は当年度分 = 本年基準日から 2 年、繰越分 = 前年の基準日から 2 年です。</div>
            </div>
            <Field label="貼り付け"><Textarea name="text" rows={8} placeholder={"社員\t本年基準日\t当年度分の残\t繰越分の残\t時点\t振休の残"} /></Field>
            <Field label="または CSV ファイル (UTF-8・Shift_JIS)"><Input type="file" name="file" accept=".csv,text/csv,text/plain" /></Field>
            <label className="flex items-center gap-2 text-xs text-ink-2">
              <input type="checkbox" name="dryRun" value="1" defaultChecked /> 確認だけ (保存しない。読み取りの結果を表示)
            </label>
            {ctx.ready ? <Button type="submit" size="sm">取り込む</Button> : <Note tone="warn">データベースに有給・休日出勤の表がまだないため、取り込めません (デプロイ後に使えます)。</Note>}
          </form>
        </Card>
      )}
      <Card>
        <CardHeader title="有給・振休のルール" description={canManageLeaveSettings(user) ? "管理者が変更できます。変更は変更履歴に残ります" : "変更は管理者が行います"} />
        <form action={saveLeaveRules} className="space-y-2">
          {hidden}
          <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
            <Field label="振休のため込みの上限 (日)" hint="社内規定「振休ため込みは 3 日まで」。超えると一覧で警告します">
              <Input type="number" name="compLimit" step="0.5" min="0" max="60" defaultValue={settings.compLimit} disabled={!canManageLeaveSettings(user)} />
            </Field>
            <Field label="上限を超える休日出勤" hint="取る日が決まっていない振休が上限を超えるとき">
              <Select name="compOver" defaultValue={settings.compOver} disabled={!canManageLeaveSettings(user)}>
                <option value="require">振休を取る日の設定を必須にする (管理者の例外あり)</option>
                <option value="warn">知らせるだけ</option>
              </Select>
            </Field>
            <Field label="当日・過ぎた日の有給の申請" hint="振休は、残りがあれば当日・過ぎた日でも申請できます">
              <Select name="sameDayPaid" defaultValue={settings.sameDayPaid} disabled={!canManageLeaveSettings(user)}>
                <option value="deny">認めない (管理者の例外あり)</option>
                <option value="allow">認める</option>
              </Select>
            </Field>
            <Field label="有給の消化の順番" hint="有給管理表の注記は「当年度分から消化」">
              <Select name="consumeOrder" defaultValue={settings.consumeOrder} disabled={!canManageLeaveSettings(user)}>
                <option value="oldest">期限の早い (古い) 付与から</option>
                <option value="newest">当年度分 (新しい付与) から</option>
              </Select>
            </Field>
            <Field label="有給の付与" hint="付与日 (基準日) に、勤続年数に応じた法定の日数を付与します">
              <Select name="autoGrant" defaultValue={settings.autoGrant ? "on" : "off"} disabled={!canManageLeaveSettings(user)}>
                <option value="on">付与日に自動で付与する</option>
                <option value="off">自動で付与しない (社員の画面で登録)</option>
              </Select>
            </Field>
            <Field label="年度の始まりの月">
              <Select name="fiscalStartMonth" defaultValue={String(settings.fiscalStartMonth)} disabled={!canManageLeaveSettings(user)}>
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{m} 月</option>)}
              </Select>
            </Field>
            <Field label="勤怠の締め日" hint="31 = 月末締め">
              <Input type="number" name="closingDay" min="1" max="31" defaultValue={settings.closingDay} disabled={!canManageLeaveSettings(user)} />
            </Field>
            <Field label="午前休の時間帯">
              <div className="flex items-center gap-1">
                <TimeSelect name="amStart" defaultValue={settings.amStart} disabled={!canManageLeaveSettings(user)} aria-label="午前休の開始" />〜
                <TimeSelect name="amEnd" defaultValue={settings.amEnd} disabled={!canManageLeaveSettings(user)} aria-label="午前休の終了" />
              </div>
            </Field>
            <Field label="午後休の時間帯">
              <div className="flex items-center gap-1">
                <TimeSelect name="pmStart" defaultValue={settings.pmStart} disabled={!canManageLeaveSettings(user)} aria-label="午後休の開始" />〜
                <TimeSelect name="pmEnd" defaultValue={settings.pmEnd} disabled={!canManageLeaveSettings(user)} aria-label="午後休の終了" />
              </div>
            </Field>
          </div>
          <p className="text-xs text-ink-3">
            半日の休暇は、予定表にこの時間帯の「休暇」として載り、同じ時間帯の予定と重複の警告になります。有給の有効期限は付与から 2 年、付与日数の目安は法定 (勤続 6 か月 10 日・1 年 6 か月 11 日・… 6 年 6 か月以上 20 日) です。現在の上限: 振休 {fmtDays(settings.compLimit)}。
          </p>
          {canManageLeaveSettings(user) && ctx.ready && <Button type="submit" size="sm" variant="secondary">ルールを保存</Button>}
        </form>
      </Card>
    </div>
    </div>
  );
}

/**
 * 勤怠システム (キャスタイムなど) の CSV・Excel からの引き継ぎ (お客様のご要望 2026-12-01「■4」):
 * ファイルを選ぶ → 行ごとに確かめる → 取り込む。入社日・基準日・有給 (当年度分・繰越分)・振休の残日数と、承認済みの休暇
 */
async function ImportCard({ ctx }: { ctx: Ctx }) {
  const { db, sp, today } = ctx;
  const batch = await readLeaveBatch(sp.imp);
  const plan = batch ? planLeaveImport(db, batch.tables, today, batch.edits) : undefined;
  const okBalances = plan?.balances.filter((b) => b.user && !b.errors.length && !b.skipped).length ?? 0;
  const okLeaves = plan?.leaves.filter((l) => l.status === "new").length ?? 0;
  const okSchedule = plan?.scheduleLeaves.filter((l) => l.status === "new").length ?? 0;
  const waitSchedule = plan?.scheduleLeaves.filter((l) => l.status === "skip" && (l.note ?? "").includes("区別")).length ?? 0;
  const outside = plan?.balances.filter((b) => b.skipped).length ?? 0;
  const badCount = (plan?.balances.filter((b) => b.errors.length && !b.skipped).length ?? 0) + (plan?.leaves.filter((l) => l.status === "error").length ?? 0);
  const periods = [...new Map((plan?.balances ?? []).filter((b) => b.period).map((b) => [`${b.file}`, b])).values()];
  return (
    <Card id="import">
      <CardHeader title="勤怠システムからの引き継ぎ (CSV・Excel・勤務記録表の PDF)" description="入社日・有給の基準日 (付与日)・有給の残日数 (当年度分・繰越分)・振休の残日数と、切り替えのあとの承認済みの休暇を、ファイルからまとめて登録します。列の順番は自由です (見出しの言葉で見分けます)。キャスタイムの「休暇残数」の CSV と「勤務記録表」の PDF (締めの日の有休・振休の残り) もそのまま読めます" />
      {!plan ? (
        <form action={uploadLeaveImport} className="space-y-2" encType="multipart/form-data">
          <Field label="CSV・Excel (.xlsx)・勤務記録表 (PDF) のファイル (残日数の表と休暇の一覧を一緒に選べます)">
            <Input type="file" name="files" accept=".csv,.tsv,.txt,.xlsx,.pdf,text/csv,application/pdf" multiple />
          </Field>
          <details className="text-sm">
            <summary className="cursor-pointer text-xs text-accent">表を貼り付ける・見出しの言葉を見る</summary>
            <div className="mt-2 space-y-2">
              <Field label="貼り付け (1 行目 = 見出し)"><Textarea name="text" rows={5} placeholder={"氏名\t入社日\t基準日\t当年度分\t繰越分\t振休残\t時点"} /></Field>
              <p className="text-xs text-ink-3">残日数の表: 氏名 (または社員番号)・入社日・基準日 (付与日)・当年度分・繰越分・振休・時点。休暇の一覧: 氏名・休暇の種類・日付 (開始日)・終了日・範囲 (全日 / 前半 / 後半)・理由・状態 (承認済みだけを登録します)。</p>
            </div>
          </details>
          {ctx.ready ? <PendingButton type="submit" className="inline-flex h-9 items-center rounded-lg bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50">読み込んで確かめる</PendingButton> : <Note tone="warn">データベースの準備ができると使えます。</Note>}
        </form>
      ) : (
        <div className="space-y-3" data-testid="leave-import-plan">
          <Note tone={badCount ? "warn" : "accent"}>
            まだ登録していません。登録できる行: 残日数など {okBalances} 人・休暇 {okLeaves} 件{okSchedule ? `・予定表の休暇 ${okSchedule} 件` : ""}{outside ? `、対象外 ${outside} 行` : ""}{badCount ? `、登録できない行 ${badCount} 件 (そのまま取り込むと、登録できる行だけ登録します。「直す」で入社日や内訳を入れると登録できます)` : ""}。
          </Note>
          {periods.map((b) => (
            <Note key={b.file}>
              {b.file}: キャスタイムの残数 (付与日 {fmtDate(b.period!.from)}〜{fmtDate(b.period!.to)} の付与の残り)。時点は {fmtDate(b.period!.to)} (この日までの休暇は残数に入っているものとして扱います)
            </Note>
          ))}
          {plan.problems.map((p) => <Note key={p} tone="warn">{p}</Note>)}
          {plan.balances.length > 0 && (
            <div>
              <div className="mb-1 text-sm font-medium text-ink">入社日・基準日・残日数 ({plan.balances.length} 行)</div>
              <ul className="divide-y divide-line text-sm">
                {plan.balances.map((b) => (
                  <li key={`${b.file}:${b.line}`} id={`row-${encodeURIComponent(b.key)}`} className="scroll-mt-24 py-1.5">
                    <Badge tone={b.skipped ? "neutral" : b.errors.length ? "critical" : "good"} dot={false}>{b.skipped ? "対象外" : b.errors.length ? "登録できない" : "登録する"}</Badge> <span className="font-medium text-ink">{b.user?.name ?? b.raw.slice(0, 40)}</span> <span className="text-ink-2">{b.skipped ?? balancePlanText(b)}</span>
                    {!b.skipped && b.errors.map((e) => <div key={e} className="text-xs text-critical-ink">{b.line} 行目: {e}</div>)}
                    {!b.skipped && b.warnings.map((w) => <div key={w} className="text-xs text-warn-ink">{w}</div>)}
                    {b.edit && (
                      <div className="mt-0.5 text-xs text-accent-ink">
                        直した理由: {b.edit.reason} · 直す前: {b.edit.before} · {ctx.db.users.find((u) => u.id === b.edit!.by)?.name ?? ""}
                        <form action={editLeaveImportRow} className="ml-2 inline">
                          <input type="hidden" name="batch" value={batch!.id} />
                          <input type="hidden" name="row" value={b.key} />
                          <button type="submit" name="op" value="clear" className="text-accent hover:underline">直しを取り消す</button>
                        </form>
                      </div>
                    )}
                    {b.user && <RowEditForm b={b} batchId={batch!.id} />}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {plan.leaves.length > 0 && (
            <div>
              <div className="mb-1 text-sm font-medium text-ink">承認済みの休暇 ({plan.leaves.length} 行)</div>
              <ul className="divide-y divide-line text-sm">
                {plan.leaves.map((l) => (
                  <li key={`${l.file}:${l.line}`} className="py-1.5">
                    <Badge tone={l.status === "new" ? "good" : l.status === "error" ? "critical" : "neutral"} dot={false}>{l.status === "new" ? "登録する" : l.status === "same" ? "登録済み" : l.status === "skip" ? "登録しない" : "登録できない"}</Badge> {leavePlanText(l)}
                    {l.note && <span className="ml-1 text-xs text-ink-3">{l.line} 行目: {l.note}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {plan.scheduleLeaves.length > 0 && (
            <div>
              <div className="mb-1 text-sm font-medium text-ink">予定表の休暇 (残日数の時点より後) ({plan.scheduleLeaves.length} 件)</div>
              <p className="mb-1 text-xs text-ink-3">時点より後の有給・振休は、残日数を取り込んだあとに休暇として登録し、残りから差し引きます。予定表の今の休みは使い回し、同じ日を二重には載せません。{waitSchedule ? ` 種類の分からない休み ${waitSchedule} 件は登録しません。` : ""}</p>
              <ul className="divide-y divide-line text-sm">
                {plan.scheduleLeaves.map((l) => (
                  <li key={`${l.file}:${l.line}:${l.raw}`} className="py-1.5">
                    <Badge tone={l.status === "new" ? "good" : l.status === "error" ? "critical" : "neutral"} dot={false}>{l.status === "new" ? "登録する" : l.status === "same" ? "登録済み" : l.status === "skip" ? "登録しない" : "登録できない"}</Badge> {leavePlanText(l) || l.raw}
                    {l.note && <span className="ml-1 text-xs text-ink-3">{l.note}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <form action={applyLeaveImportBatch} className="flex flex-wrap gap-2">
            <input type="hidden" name="batch" value={batch!.id} />
            {(okBalances > 0 || okLeaves > 0 || okSchedule > 0) && <PendingButton type="submit" name="op" value="apply" className="inline-flex h-9 items-center rounded-lg bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50">この内容で取り込む</PendingButton>}
            <PendingButton type="submit" name="op" value="discard" className="inline-flex h-9 items-center rounded-lg border border-line bg-panel px-4 text-sm text-ink-2 hover:bg-subtle disabled:opacity-50">取りやめる</PendingButton>
          </form>
        </div>
      )}
    </Card>
  );
}

/** 1 行を直す (入れた項目だけ。空欄 = 読み取ったまま)。理由は必須で、取り込むと変更履歴に残る */
function RowEditForm({ b, batchId }: { b: BalancePlanRow; batchId: string }) {
  const o = b.opening;
  return (
    <details className="mt-1 text-xs" open={false}>
      <summary className="cursor-pointer text-accent hover:underline">直す・取り込まない</summary>
      <form action={editLeaveImportRow} className="mt-2 max-w-3xl space-y-2 rounded-lg border border-line bg-subtle/40 p-3">
        <input type="hidden" name="batch" value={batchId} />
        <input type="hidden" name="row" value={b.key} />
        <p className="text-ink-3">入れた項目だけを直します (空欄は読み取ったまま)。当年度分か繰越分の片方だけを入れると、もう片方は合計との差にします。</p>
        <div className="grid grid-cols-2 gap-2 @xl:grid-cols-5">
          <Field label="入社日"><Input name="hired" placeholder={b.hiredOn ? b.hiredOn.replace(/-/g, "/") : "2015/4/1"} /></Field>
          <Field label="本年基準日"><Input name="base" placeholder={o?.baseDate ? o.baseDate.replace(/-/g, "/") : "直近の付与日"} /></Field>
          <Field label="当年度分 (日)"><Input name="current" inputMode="decimal" placeholder={o ? String(o.current) : ""} /></Field>
          <Field label="繰越分 (日)"><Input name="carry" inputMode="decimal" placeholder={o ? String(o.carry) : ""} /></Field>
          <Field label="振休 (日)"><Input name="comp" inputMode="decimal" placeholder={o?.comp !== undefined ? String(o.comp) : "空 = 取り込まない"} /></Field>
        </div>
        <label className="flex items-center gap-2 text-ink-2">
          <input type="checkbox" name="skip" value="1" /> この行は取り込まない
        </label>
        <Field label="理由 (必須。変更履歴に残ります)"><Input name="reason" required placeholder="例: 出勤日数が足りず有給の付与の対象外のため 0 日" /></Field>
        <PendingButton type="submit" className="inline-flex h-8 items-center rounded-lg bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50">直す (まだ登録しません)</PendingButton>
      </form>
    </details>
  );
}
