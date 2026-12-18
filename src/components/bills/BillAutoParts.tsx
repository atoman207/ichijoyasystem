import Link from "@/components/ui/Link";
import type { CapturedDocument, Database, User } from "@/lib/db/types";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { yen } from "@/lib/format";
import { canEditBillRules, canManageBillAuto } from "@/lib/auth/permissions";
import type { AutoCheck, BillAutoSettings } from "@/lib/bills/auto";
import { splitStoreLabel, type BillAllocation } from "@/lib/bills/allocate";
import { registerReadyBillsNow, saveBillAutoSetting, saveBillLines } from "@/lib/actions/bill-auto";
import { Badge, Button, Card, CardHeader, LinkButton, Note, Select } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 請求書の受信箱の自動登録・まとめての登録・明細ごとの店舗と科目 (src/lib/bills/auto.ts・allocate.ts。お客様のご要望 2026-12-17「■1」「■2」)
 */

/** 一覧の行の札: 自動で登録できる / 要確認 */
export function AutoBadge({ check }: { check?: AutoCheck }) {
  if (!check) return null;
  return check.ok ? (
    <div className="mt-0.5" data-testid="bill-auto-ready"><Badge tone="good" dot={false}>登録できます</Badge></div>
  ) : (
    <div className="mt-0.5" data-testid="bill-auto-check" title={check.reasons.join("\n")}><Badge tone="warn" dot={false}>要確認</Badge></div>
  );
}

/** 未処理の一覧の上: 自動登録の状態・まとめての登録・設定 (管理者) */
export function BillAutoCard({ user, settings, ready, needsCheck, pendingApprovals, returnTo }: { user: User; settings: BillAutoSettings; ready: CapturedDocument[]; needsCheck: number; pendingApprovals: number; returnTo: string }) {
  return (
    <Card id="bill-auto">
      <CardHeader
        title="自動登録とまとめての登録"
        description={
          settings.enabled
            ? `問題のない請求書は、読み取ったときに仕入請求書として自動で登録します (支払の承認は${settings.approve === "auto" ? "自動" : "管理者がまとめて承認"})。確認が必要な請求書だけが「要確認」として残ります`
            : "自動登録はオフです。条件を満たす請求書は、下のボタンでまとめて登録できます"
        }
      />
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <span>条件を満たす請求書 <span className="tnum font-semibold">{ready.length}</span> 件 · 要確認 <span className="tnum font-semibold">{needsCheck}</span> 件</span>
          {ready.length > 0 && (
            <form action={registerReadyBillsNow}>
              <input type="hidden" name="returnTo" value={returnTo} />
              {ready.map((d) => <input key={d.id} type="hidden" name="docId" value={d.id} />)}
              <Button type="submit" size="sm" data-testid="bill-register-ready">条件を満たす {ready.length} 件をまとめて登録</Button>
            </form>
          )}
          {pendingApprovals > 0 && (
            <LinkButton href="/approvals?tab=mine#purchase-bulk" variant="secondary" size="sm">支払の承認待ち {pendingApprovals} 件 (まとめて承認)</LinkButton>
          )}
          {canEditBillRules(user) && <LinkButton href="/payables/bill-rules" variant="ghost" size="sm">品名と科目・仕入先の振り分け</LinkButton>}
        </div>
        <details className="text-xs text-ink-2">
          <summary className="cursor-pointer">自動で登録する条件</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            <li>登録済みの仕入先である (会社名だけで照合した仕入先は、請求書の登録番号が同じときだけ)</li>
            <li>請求金額・消費税・明細の合計が合っている。読み取りに自信のない明細や、金額・日付の読み取りの注意がない</li>
            <li>前回の繰越を含む請求書は、繰越がすべて支払済み・登録済みの未払いで説明できる (当月分だけを登録します)</li>
            <li>同じ請求書の二重の登録の疑いがない</li>
            <li>明細ごとの店舗・科目がすべて決まっている (明細の店舗名・発注番号・区分・現場名の案件 → 前に選んだ店舗と科目 → 品名・材料の名前 → 仕入先の振り分けの行 (買掛一覧・買掛支払管理の主な科目) → 宛名)</li>
            <li>広告宣伝費は本部按分。明細に「店舗独自」と書かれた明細だけ、その店舗の店舗独自経費</li>
          </ul>
          <p className="mt-1">受信箱で選んだ店舗・科目や、登録の画面・登録のあとに直した店舗と科目の内訳は、明細の品名ごとに覚え、次の請求書から自動で振り分けます。仕入先を選び直したときは差出人を覚え、読み取りの違い (繰越を含む金額・締め日など) も仕入先ごとに覚えて次の読み取りに伝えます。</p>
        </details>
        <span data-testid="bill-auto-card" className="hidden" />
        {canManageBillAuto(user) && (
          <form action={saveBillAutoSetting} className="flex flex-wrap items-end gap-3 rounded-md bg-subtle p-2 text-xs" data-testid="bill-auto-settings">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            <label className="flex items-center gap-1.5">
              <input type="checkbox" name="enabled" value="1" defaultChecked={settings.enabled} />
              読み取ったときに自動で登録する
            </label>
            <label className="flex items-center gap-1.5">
              支払の承認
              <Select name="approve" defaultValue={settings.approve} className="w-auto">
                <option value="auto">条件を満たす請求書は承認も自動にする</option>
                <option value="bulk">管理者が一覧で確かめてまとめて承認する</option>
              </Select>
            </label>
            <Button type="submit" variant="secondary" size="sm">設定を保存</Button>
          </form>
        )}
      </div>
    </Card>
  );
}

/** 請求書の詳細: 要確認の理由と、明細ごとの店舗・科目 (決まらない明細だけを選べばよい) */
export function BillLinesCard({ db, d, alloc, check, returnTo, editable }: { db: Database; d: CapturedDocument; alloc?: BillAllocation; check?: AutoCheck; returnTo: string; editable: boolean }) {
  if (!alloc) return null;
  const rowAccounts = [...new Set(alloc.rows.map((r) => r.account))];
  const others = (PURCHASE_ACCOUNTS as readonly string[]).filter((a) => !rowAccounts.includes(a));
  const storeName = (id?: string, account?: string) => (id ? splitStoreLabel(db, id, account, alloc.rows.find((r) => r.storeId === id && r.account === account)?.alloc) : "");
  return (
    <div className="rounded-md border border-line p-2 text-xs" data-testid="bill-lines">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-ink">店舗・科目の振り分け</p>
        {check && (check.ok ? <Badge tone="good" dot={false}>この内容で登録できます</Badge> : <Badge tone="warn" dot={false}>要確認</Badge>)}
      </div>
      <p className="mt-0.5 text-ink-2">{alloc.reason}</p>
      {check && !check.ok && check.reasons.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-warn-ink" data-testid="bill-auto-reasons">
          {check.reasons.slice(0, 6).map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      )}
      {alloc.rows.length === 0 && (
        <p className="mt-1 text-ink-3">この仕入先の振り分けの行 (店舗 × 科目) は未登録です。<Link href="/payables/bill-rules" className="text-accent hover:underline">買掛一覧から登録</Link>すると、店舗・科目が決まりやすくなります。</p>
      )}
      {alloc.splits.length > 1 && (
        <p className="mt-1">内訳: {alloc.splits.map((s) => `${storeName(s.storeId, s.account)} ${s.account} ${yen(s.amount)}`).join(" / ")}</p>
      )}
      <form action={saveBillLines} className="mt-2 space-y-1">
        <NoEnterSubmit />
        <input type="hidden" name="id" value={d.id} />
        <input type="hidden" name="returnTo" value={returnTo} />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-left">
            <thead className="text-ink-3">
              <tr><th className="py-1 pr-2 font-normal">明細</th><th className="py-1 pr-2 text-right font-normal">金額</th><th className="py-1 pr-2 font-normal">店舗</th><th className="py-1 pr-2 font-normal">科目</th><th className="py-1 font-normal">根拠</th></tr>
            </thead>
            <tbody>
              {alloc.lines.map((l) => (
                <tr key={l.index} className={l.decided ? "border-t border-line" : "border-t border-line bg-warn-soft/60"} data-testid={l.decided ? "bill-line" : "bill-line-undecided"}>
                  <td className="py-1 pr-2">{l.name}</td>
                  <td className="py-1 pr-2 text-right tnum">{l.amount ? yen(l.amount) : "-"}</td>
                  <td className="py-1 pr-2">
                    {editable ? (
                      <Select name={`ls.${l.index}`} defaultValue={l.storeWhy === "選択" ? l.storeId ?? "" : ""} className="w-auto min-w-[7rem] py-0.5 text-xs" aria-label={`${l.index + 1} 行目の店舗`}>
                        <option value="">{l.storeId ? `自動: ${storeName(l.storeId, l.account)}` : "(選んでください)"}</option>
                        {db.stores.map((s) => <option key={s.id} value={s.id}>{s.kind === "hq" ? "本部 (本部按分)" : s.name}</option>)}
                      </Select>
                    ) : (
                      storeName(l.storeId, l.account) || "-"
                    )}
                  </td>
                  <td className="py-1 pr-2">
                    {editable ? (
                      <Select name={`la.${l.index}`} defaultValue={l.accountWhy === "選択" ? l.account ?? "" : ""} className="w-auto min-w-[7rem] py-0.5 text-xs" aria-label={`${l.index + 1} 行目の科目`}>
                        <option value="">{l.account ? `自動: ${l.account}` : "(選んでください)"}</option>
                        {rowAccounts.length > 0 && (
                          <optgroup label="この仕入先の科目">{rowAccounts.map((a) => <option key={a} value={a}>{a}</option>)}</optgroup>
                        )}
                        <optgroup label={rowAccounts.length ? "ほかの科目" : "科目"}>{others.map((a) => <option key={a} value={a}>{a}</option>)}</optgroup>
                      </Select>
                    ) : (
                      l.account ?? "-"
                    )}
                  </td>
                  <td className="py-1 text-ink-3">{[l.storeWhy, l.accountWhy].filter(Boolean).filter((w, i, a) => a.indexOf(w) === i).join(" / ") || (l.decided ? "" : "決まりません")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {editable && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button type="submit" size="sm" variant="secondary">店舗・科目を保存</Button>
            <Button type="submit" size="sm" name="register" value="1" data-testid="bill-lines-register">保存して、条件を満たせば登録</Button>
            <span className="text-ink-3">選んだ店舗・科目は、この仕入先の同じ品名で次から自動で使います。</span>
          </div>
        )}
      </form>
    </div>
  );
}

export function BillAutoNote() {
  return (
    <Note>
      条件を満たす請求書は自動 (または「まとめて登録」) で仕入請求書になり、管理者の支払承認を待ちます。要確認の請求書は、理由を確かめて店舗・科目を選ぶか、「仕入請求書として登録」で内容を直して登録してください。
    </Note>
  );
}
