import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditBillRules } from "@/lib/auth/permissions";
import { isActiveSupplier } from "@/lib/suppliers";
import { accountWordsText, readAccountWords, DEFAULT_ACCOUNT_WORDS } from "@/lib/bills/account-words";
import { billRowLabel, billRowsText } from "@/lib/bills/bill-rows";
import { importBillRowsFromLedger, saveBillAccountWords, saveBillRowsText } from "@/lib/actions/bill-auto";
import { Button, Card, CardHeader, Field, Note, PageHeader, Textarea } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 請求書の振り分けの決まり (お客様のご要望 2026-12-17「■2」「■3」): 仕入先ごとの店舗 × 科目の行 (買掛一覧から登録)・品名 → 科目の対応表・
 * 広告宣伝費の本部按分と店舗独自の広告の扱い。本部スタッフ・管理者
 */
export default async function BillRulesPage() {
  const user = await requireUser();
  if (!canEditBillRules(user)) redirect("/payables/inbox?err=" + encodeURIComponent("請求書の振り分けの決まりは本部・管理者が変更します。"));
  const db = getDb();
  const suppliers = db.suppliers.filter(isActiveSupplier).sort((a, b) => (Number(a.payProfile?.code) || 9999) - (Number(b.payProfile?.code) || 9999) || a.name.localeCompare(b.name, "ja"));
  const withRows = suppliers.filter((s) => (s.payProfile?.billRows ?? []).length);
  const without = suppliers.filter((s) => !(s.payProfile?.billRows ?? []).length);
  const words = readAccountWords(db);
  const custom = db.settings.some((s) => s.id === "bill_account_words");
  const returnTo = "/payables/bill-rules";

  return (
    <div className="max-w-5xl space-y-4">
      <PageHeader title="請求書の振り分けの決まり" description="届いた請求書の明細ごとに、店舗と科目を決めるための決まりです。決まらない明細だけが受信箱の「要確認」に残ります" back={{ href: "/payables/inbox", label: "請求書の受信箱" }} />

      <Card id="rows">
        <CardHeader title="仕入先ごとの振り分けの行 (店舗 × 科目)" description={`買掛一覧・買掛支払管理の「仕入先 × 店舗 × 科目」の行です。届いた請求書の明細は、この行の中から店舗・科目を決めます (行が 1 つなら全額をその行に)。登録済み ${withRows.length} 社 / 未登録 ${without.length} 社`} />
        <div className="space-y-4 text-sm">
          <form action={importBillRowsFromLedger} className="flex flex-wrap items-end gap-2 rounded-md bg-subtle p-3" data-testid="bill-rows-import">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            <Field label="買掛一覧・買掛支払管理 (Excel) から登録" hint="買掛一覧は一番新しい月のシート (例: 8.9)、買掛支払管理は「月別買掛入力」の行を読み取り、見つかった仕入先の行を置き換えます。2 つのファイルを一緒に選ぶと両方の行を合わせます (合わせて 4.5 MB まで)">
              <input type="file" name="file" accept=".xlsx" multiple required className="field" />
            </Field>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" name="merge" value="1" />
              登録済みの行に足す (ファイルを 1 つずつ読み込むとき)
            </label>
            <Button type="submit" variant="secondary" size="sm">読み取って登録</Button>
          </form>
          <form action={saveBillRowsText} className="space-y-2" data-testid="bill-rows-form">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={returnTo} />
            <Field label="振り分けの行 (1 行「仕入先, 店舗, 科目」)" hint="店舗は 合志・中央・西・玉名・本部・本部按分。本部按分 = 各店舗に按分する本部の経費 (経営管理では案分経費)。行を消すと、その仕入先の行を外します">
              <Textarea name="rows" defaultValue={billRowsText(db)} rows={16} className="font-mono text-xs" placeholder={"TAKEDA, 本部, 畳材料\nTAKEDA, 合志, 消耗品費\nハイコムポスティング, 本部按分, 広告宣伝費\n弘栄印刷, 西, 広告宣伝費"} />
            </Field>
            <Button type="submit" size="sm">振り分けの行を保存</Button>
          </form>
          {withRows.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-ink-2">登録済みの仕入先 ({withRows.length} 社) を一覧で見る</summary>
              <ul className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 @xl:grid-cols-2">
                {withRows.map((s) => (
                  <li key={s.id}>
                    <Link href={`/suppliers/${s.id}`} className="text-accent hover:underline">{s.name}</Link>
                    <span className="text-ink-3">: {(s.payProfile!.billRows ?? []).map((r) => `${billRowLabel(db, r)} ${r.account}`).join(" / ")}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {without.length > 0 && (
            <p className="text-xs text-ink-3">未登録の仕入先: {without.slice(0, 30).map((s) => s.name).join("・")}{without.length > 30 ? ` ほか ${without.length - 30} 社` : ""} (前回の登録・品名・請求書の宛名で決めます)</p>
          )}
        </div>
      </Card>

      <Card id="words">
        <CardHeader title="品名と科目の対応表" description={`明細の品名にこの言葉があれば、その科目にします (仕入先の振り分けの行があれば、その中の科目だけ)。${custom ? "" : "いまは既定の表です。"}送料・手数料・値引きの行は、同じ請求書のほかの明細と同じ店舗・科目にします`} />
        <form action={saveBillAccountWords} className="space-y-2 text-sm" data-testid="bill-words-form">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={returnTo} />
          <Field label="1 行「言葉 = 科目」(上の行が先。長い言葉が優先)" hint="空にして保存すると既定の表に戻します">
            <Textarea name="words" defaultValue={accountWordsText(words)} rows={12} className="font-mono text-xs" placeholder={accountWordsText(DEFAULT_ACCOUNT_WORDS.slice(0, 4))} />
          </Field>
          <Button type="submit" size="sm">対応表を保存</Button>
        </form>
      </Card>

      <Card id="ads">
        <CardHeader title="広告宣伝費の扱い" />
        <div className="space-y-2 text-sm">
          <p>買掛一覧の「本部按分」と店舗の行の区分に合わせています。</p>
          <ul className="list-disc space-y-1 pl-5">
            <li><span className="font-medium">本部按分 (本部) で登録した広告宣伝費</span> … 経営管理では案分経費として、設定した按分の基準 (いまは 4 店舗の粗利益の比率) で毎月各店舗に配分します。</li>
            <li><span className="font-medium">店舗を指定して登録した広告宣伝費</span> … その店舗だけの経費 (店舗独自経費) です。</li>
            <li>チラシの印刷・ポスティングの業者 (年間チラシ計画の業者) の請求書で、明細から店舗が分からないときは、年間チラシ計画のその期間の配布の行 (按分 = 本部按分 / 店舗別 = その店舗) で決めます。行き先が 1 つに決まらないときは、部数の割合で分けた案を出し、受信箱で確かめていただきます。</li>
          </ul>
          <Note>按分の基準 (粗利益の比率・売上の比率) は、経営管理の「設定 (配分率・エリア・品目)」の「共通経費の案分の基準」で変えられます。毎月の按分の結果は経営管理の「共通経費の案分」で確かめられます。</Note>
        </div>
      </Card>
    </div>
  );
}
