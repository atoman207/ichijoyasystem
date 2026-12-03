import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canExportAccounting } from "@/lib/auth/permissions";
import { fmtDate, toDateKey, yen } from "@/lib/format";
import { ACCOUNTING_LABEL, JOURNAL_KIND_LABEL, accountingScope, accountingSettings, buildJournal, excludedPayments, journalTotals, type JournalKind } from "@/lib/accounting";
import { updateAccountingSettings, updateEpsonCodes } from "@/lib/actions/settings-ops";
import { epsonProblems, epsonSettings, usedAccounts } from "@/lib/accounting-epson";
import { updateAccountingScope } from "@/lib/actions/billing";
import { PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import type { StoreId } from "@/lib/db/types";
import { SlipsTab } from "./tab-slips";
import { Button, Card, CardHeader, Field, Flash, Input, LinkButton, LinkTabs, Note, PageHeader, Select, Table, Td, Th, Textarea, Tr } from "@/components/ui";

const DETAILS: [string, string][] = [
  ["sales", "売上の明細 (売上計上日 = 施工完了日)"],
  ["invoices", "請求書の明細 (発行日)"],
  ["payments", "入金の明細"],
  ["expenses", "経費の明細"],
  ["purchases", "仕入の明細"],
  ["cashbook", "現金出納帳"],
];

export default async function AccountingPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canExportAccounting(user)) redirect("/?err=" + encodeURIComponent("会計データの出力は本部スタッフ・管理者が行います。"));
  const db = getDb();
  const tab = sp.tab === "settings" || sp.tab === "slips" ? sp.tab : "export";
  const now = new Date();
  const lastMonthStart = toDateKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const lastMonthEnd = toDateKey(new Date(now.getFullYear(), now.getMonth(), 0));
  const from = /^\d{4}-\d{2}-\d{2}$/.test(sp.from ?? "") ? sp.from! : lastMonthStart;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(sp.to ?? "") ? sp.to! : lastMonthEnd;
  const store = db.stores.some((s) => s.id === sp.store) ? (sp.store as StoreId) : undefined;
  const rows = from <= to ? buildJournal(db, { from, to, storeId: store }) : [];
  const totals = journalTotals(rows);
  const settings = accountingSettings(db);
  // エプソンの財務会計の仕訳データ取込 (科目・部門のコードの対応表。対応表にない科目は出力の前に知らせる)
  const epson = epsonSettings(db);
  const epsonCheck = epsonProblems(rows, epson);
  // 会計データに出す仕入の支払 (既定: 総合振込と現金。ほかは通帳から仕訳。src/lib/accounting.ts の accountingScope)
  const scope = accountingScope(db);
  const excluded = from <= to ? excludedPayments(db, { from, to, storeId: store }) : { count: 0, amount: 0, byMethod: [] };
  const qs = (extra: Record<string, string>) => new URLSearchParams({ from, to, ...(store ? { store } : {}), ...extra }).toString();
  const base = "/accounting";

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="会計データの出力" description="期間を指定して、会計ソフト・税理士事務所へ渡す仕訳と明細を CSV で出力します。振替伝票も自動で作ります。出力はすべて変更履歴に残ります" />
      <LinkTabs current={`${base}?tab=${tab}`} items={[{ href: `${base}?tab=export`, label: "出力" }, { href: `${base}?tab=slips`, label: "振替伝票" }, { href: `${base}?tab=settings`, label: "科目名・税区分・出す支払の設定" }]} />

      {tab === "slips" && <SlipsTab db={db} month={sp.month} store={store} />}

      {tab === "export" && (
        <div className="space-y-4">
          <form method="get" className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="tab" value="export" />
            <Field label="期間 (から)"><Input type="date" name="from" defaultValue={from} /></Field>
            <Field label="期間 (まで)"><Input type="date" name="to" defaultValue={to} /></Field>
            <Field label="店舗 (部門)">
              <Select name="store" defaultValue={store ?? ""}>
                <option value="">全店舗</option>
                {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Button type="submit" variant="secondary">集計する</Button>
          </form>
          {from > to && <Note tone="warn">期間の「から」が「まで」より後になっています。</Note>}
          <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
            <Card className="@4xl:col-span-2">
              <CardHeader title="仕訳の内訳" description={`${fmtDate(from)} 〜 ${fmtDate(to)}${store ? ` · ${db.stores.find((s) => s.id === store)?.name}` : " · 全店舗"} · ${totals.count} 件 · 借方合計 ${yen(totals.debit)} / 貸方合計 ${yen(totals.credit)}`} />
              <Table minWidth="min-w-[480px]">
                <thead><tr><Th>区分</Th><Th>借方 / 貸方</Th><Th align="right">件数</Th><Th align="right">金額</Th></tr></thead>
                <tbody>
                  {(Object.keys(JOURNAL_KIND_LABEL) as JournalKind[]).map((k) => {
                    const t = totals.byKind.find((x) => x.kind === k);
                    const sample = rows.find((r) => r.kind === k);
                    return (
                      <Tr key={k}>
                        <Td className="font-medium">{JOURNAL_KIND_LABEL[k]}</Td>
                        <Td className="text-xs text-ink-2">{sample ? `${sample.debit.account} / ${sample.credit.account}` : "-"}</Td>
                        <Td align="right">{t?.count ?? 0}</Td>
                        <Td align="right">{yen(t?.amount ?? 0)}</Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
              {rows.length > 0 && (
                <details className="mt-3 text-xs">
                  <summary className="cursor-pointer text-accent">先頭の 30 件を見る</summary>
                  <div className="mt-2 overflow-x-auto">
                    <table className="w-full min-w-[720px]">
                      <thead><tr className="bg-subtle text-ink-2"><th className="px-2 py-1 text-left font-medium">日付</th><th className="px-2 py-1 text-left font-medium">借方</th><th className="px-2 py-1 text-left font-medium">貸方</th><th className="px-2 py-1 text-right font-medium">金額</th><th className="px-2 py-1 text-left font-medium">摘要</th></tr></thead>
                      <tbody>
                        {rows.slice(0, 30).map((r, i) => (
                          <tr key={i} className="border-t border-line"><td className="px-2 py-1 tnum">{r.date}</td><td className="px-2 py-1">{r.debit.account}{r.debit.dept ? ` (${r.debit.dept})` : ""}</td><td className="px-2 py-1">{r.credit.account}</td><td className="px-2 py-1 text-right tnum">{yen(r.debit.amount)}</td><td className="px-2 py-1 text-ink-2">{r.memo}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
            </Card>
            <div className="space-y-4">
              <Card>
                <CardHeader title="仕訳 (CSV)" description="1 行 1 仕訳。科目名・税区分は「科目名・税区分の設定」の内容です" />
                <div className="flex flex-col gap-2">
                  <LinkButton href={`/api/accounting?${qs({ kind: "journal", format: "generic" })}`} size="sm" download>仕訳 (汎用・UTF-8)</LinkButton>
                  <LinkButton href={`/api/accounting?${qs({ kind: "journal", format: "generic", encoding: "sjis" })}`} variant="secondary" size="sm" download>仕訳 (汎用・Shift_JIS)</LinkButton>
                  <LinkButton href={`/api/accounting?${qs({ kind: "journal", format: "epson" })}`} size="sm" download>仕訳 (エプソンの財務会計 ベーシック)</LinkButton>
                  <LinkButton href={`/api/accounting?${qs({ kind: "journal", format: "yayoi" })}`} variant="secondary" size="sm" download>仕訳 (弥生会計のインポート形式)</LinkButton>
                </div>
                <p className="mt-2 text-[11px] text-ink-3">エプソンの形式は、財務会計の [連動] タブ → [仕訳データ取込] で「ヘッダー有」を選んで取り込むものです (Shift_JIS・1 行に借方 1 つ・貸方 1 つ・消費税コード 02 / 32 / 00)。科目と部門のコードは「科目名・税区分・出す支払の設定」の対応表を使います。初めは 1 か月分で取り込みを確かめてください。</p>
                {rows.length > 0 && (epsonCheck.accounts.length > 0 || epsonCheck.departments.length > 0) && (
                  <Note tone="warn">
                    エプソンの形式で、コードを入れていない科目・部門があります: {[...epsonCheck.accounts.map((a) => `${a.name} (${a.count})`), ...epsonCheck.departments.map((d) => `部門 ${d.name} (${d.count})`)].join("・")}。このままだとコードが空で出力されるため、会計ソフトに取り込めないことがあります。<a href={`${base}?tab=settings#epson`} className="text-accent underline">設定でコードを入れる</a>
                  </Note>
                )}
                {rows.length > 0 && epsonCheck.clippedMemos > 0 && <p className="mt-2 text-[11px] text-ink-3">エプソンの摘要は全角 20 文字までのため、{epsonCheck.clippedMemos} 件の摘要を短くして出力します (全文は汎用の CSV に残ります)。</p>}
                <p className="mt-2 text-[11px] text-ink-3">弥生会計の形式は「仕訳日記帳」のインポート用 (25 項目・見出しなし・Shift_JIS) です。取り込む前に、科目名と税区分が会計ソフトの設定と同じか確かめてください。</p>
              </Card>
              <Card>
                <CardHeader title="明細 (CSV・UTF-8)" description="税理士事務所への確認用・表計算ソフト用" />
                <div className="flex flex-col gap-2">
                  {DETAILS.map(([k, label]) => <LinkButton key={k} href={`/api/accounting?${qs({ kind: k })}`} variant="secondary" size="sm" download>{label}</LinkButton>)}
                </div>
              </Card>
            </div>
          </div>
          {excluded.count > 0 && (
            <Note tone="warn">
              この期間の仕入の支払のうち {excluded.count} 件 ({yen(excluded.amount)}: {excluded.byMethod.map((m) => `${PURCHASE_PAY_METHOD_LABEL[m.method]} ${m.count} 件`).join("・")}) は、通帳から仕訳する支払のため仕訳に出していません (設定: {scope.paymentMethods.map((m) => PURCHASE_PAY_METHOD_LABEL[m]).join("・") || "なし"} の支払だけを出す)。
            </Note>
          )}
          <Note>
            仕訳の作り方: 売上は受注の売上計上日 (= 施工完了日。個人・法人とも。経営ダッシュボードと同じ日付) に計上します (売掛金 / 売上高)。請求書の発行日 (法人のまとめ請求の締め日など) とは別です。受注が見つからない請求書だけは発行日で計上します。
            入金は入金日 (現金・普通預金・未収入金 / 売掛金)。商品券は使った日に 商品券 (額面) / 売掛金、その場で販売した代金は 現金 / 商品券、プレミアム分・換金の入金は 普通預金 / 商品券 です。売上計上の月より前の月に受け取った入金は 前受金 で受け、売上計上日に 前受金 / 売掛金 へ自動で振り替えます (「振替伝票」のタブ)。経費は経費の日付で承認済み・精算済みのもの (勘定科目 / 未払金) と精算日 (未払金 / 現金・普通預金)、仕入は、総合振込で払うもの (計上の区分が買掛金・未払金) は請求日 (勘定科目 / 買掛金・未払金) と支払日 (買掛金・未払金 / 普通預金)、都度振込・口座振替・カード・現金で払うもの (支払時に計上) は支払日に 勘定科目 / 普通預金・現金 (支払の仕訳は設定した支払方法だけ)、現金出納帳は手入力の入出金 (銀行預入など) です。
            販売管理ソフトから移行した過去の売上 (移行データの受注。入金済み・請求書なし) は、移行前の会計で処理済みのため含めません (過去の期間の仕訳は変わりません)。
          </Note>
        </div>
      )}

      {tab === "settings" && (
        <div className="space-y-4">
        <Card>
          <CardHeader title="会計データに出す仕入の支払" description="総合振込以外の支払 (口座振替・都度振込・カードなど) は各銀行口座の通帳から仕訳している、というお客様の運用に合わせています (既定: 総合振込と現金を出す)。変更は次の出力から使われ、変更履歴に残ります" />
          <form action={updateAccountingScope} className="space-y-3">
            <fieldset>
              <legend className="label">支払の仕訳 (買掛金・未払金 / 預金、支払時に計上するものは 科目 / 預金・現金) を出す支払方法</legend>
              <div className="flex flex-wrap gap-3">
                {(Object.keys(PURCHASE_PAY_METHOD_LABEL) as (keyof typeof PURCHASE_PAY_METHOD_LABEL)[]).map((m) => (
                  <label key={m} className="flex items-center gap-1.5 text-sm"><input type="checkbox" name="paymentMethods" value={m} defaultChecked={scope.paymentMethods.includes(m)} className="h-4 w-4" /> {PURCHASE_PAY_METHOD_LABEL[m]}</label>
                ))}
              </div>
            </fieldset>
            <Field label="上の方法以外で払う仕入のうち、計上の区分を買掛金・未払金にしたものの計上 (仕入 / 買掛金・未払金)">
              <Select name="nonBulkPurchases" defaultValue={scope.nonBulkPurchases}>
                <option value="include">出す (通帳からは 買掛金・未払金 / 普通預金 で支払だけを仕訳する)</option>
                <option value="exclude">出さない (通帳から 仕入 / 普通預金 で仕訳する)</option>
              </Select>
            </Field>
            <Button type="submit" size="sm">保存</Button>
          </form>
          <p className="mt-3 text-[11px] leading-relaxed text-ink-3">
            現金の支払は通帳に出ないため、既定で出します (現金出納帳に自動で記帳した行は仕訳に重ねません)。カード払いの仕入は、引き落としの通帳から仕訳します。
            都度振込・口座振替などの仕入は、計上の区分が「支払時に計上」のため請求日には計上しません (通帳から、支払の内容の科目と店舗で仕訳します)。計上の区分で買掛金・未払金を選んだものは、通帳から 買掛金・未払金 / 普通預金 で仕訳してください。支払方法は仕入先の「いつもの支払方法」と、支払完了のときの方法です。
          </p>
        </Card>
        <Card>
          <CardHeader title="科目名・税区分" description="会計ソフトの勘定科目名・税区分の名前に合わせます。変更は次の出力から使われ、変更履歴に残ります" />
          <form action={updateAccountingSettings} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3">
              {(Object.keys(ACCOUNTING_LABEL) as (keyof typeof ACCOUNTING_LABEL)[]).map((k) => (
                <Field key={k} label={ACCOUNTING_LABEL[k]}><Input name={k} defaultValue={settings[k]} required /></Field>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="storeAsDepartment" defaultChecked={settings.storeAsDepartment} className="h-4 w-4" /> 部門に店舗名を入れる (店舗別に集計する場合)</label>
            <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="advanceAcrossMonths" defaultChecked={settings.advanceAcrossMonths} className="mt-0.5 h-4 w-4" /> <span>前受金にするのは、月をまたぐ入金だけ<span className="block text-[11px] text-ink-3">受け取った月のうちに売上になった入金は、はじめから売掛金の回収として扱い、振替伝票を作りません (社内総合マニュアルの決まり)。外すと、売上日より前の入金はすべて前受金になります</span></span></label>
            <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="slipCards" defaultChecked={settings.slipCards} className="mt-0.5 h-4 w-4" /> <span>カード・電子決済の {settings.cardReceivable} / {settings.receivable} も振替伝票に入れる<span className="block text-[11px] text-ink-3">決済したときに売掛金から未収入金へ振り替え、銀行への入金は 普通預金 / {settings.cardReceivable} です。外しても仕訳 (CSV) には出ます</span></span></label>
            <Button type="submit" size="sm">保存</Button>
          </form>
        </Card>
        <Card id="epson">
          <CardHeader title="エプソンの会計ソフトの科目コード・部門コード" description="エプソンの財務会計 ベーシック (Ver.26.10) の仕訳データ取込は、科目を「コード + 名前」で取り込みます。税理士事務所の科目マスターのコードを入れてください。変更は次の出力から使われ、変更履歴に残ります" />
          <form action={updateEpsonCodes} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
              <Field label="科目のコード (1 行に 1 科目: 科目名,コード)">
                <Textarea name="accountsText" rows={12} defaultValue={epson.accountsText} placeholder={"普通預金,131\n売掛金,151\n売上高,511\n(会計ソフトの科目名が違うときは 3 つ目に: 売上高,511,売上)"} className="font-mono text-xs" />
              </Field>
              <Field label="部門のコード (1 行に 1 部門: 店舗名,コード)">
                <Textarea name="departmentsText" rows={12} defaultValue={epson.departmentsText} placeholder={"合志店,1\n中央店,2"} className="font-mono text-xs" />
              </Field>
            </div>
            <p className="text-[11px] leading-relaxed text-ink-3">
              部門の初期値は、出納帳の店番 (合志 1・中央 2・玉名 3・西 4・本部 5) と同じ番号です。会計ソフトの部門コードと違うときは直してください。
              システムの仕訳に出てくる科目: {usedAccounts(rows).join("・") || "(出力の画面で期間を選ぶと表示されます)"}。
              コードを入れていない科目はコードを空にして出力します (出力の画面で知らせます)。インボイス情報の列は付けず、会計ソフトの科目マスターの設定で決まります。
            </p>
            <Button type="submit" size="sm">保存</Button>
          </form>
        </Card>
        </div>
      )}
    </div>
  );
}
