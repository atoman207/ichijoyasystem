import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditTidyStoreSheet, canViewAllTidyChecks, isDemoAccount } from "@/lib/auth/permissions";
import { saveTidyStoreSheet } from "@/lib/actions/tidy";
import { TIDY_SHEET_LEGEND, tidyAssigneeLabel, tidyNextMonth, tidySheetDefaultMonth, tidySheetSettings, tidySheetText, tidyStoreSheet } from "@/lib/tidy-sheet";
import { fmtDateTime } from "@/lib/format";
import { userName } from "@/lib/db/queries";
import { Badge, Button, Card, CardHeader, Field, LinkButton, Note, PageHeader, Textarea } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { TidySheetEditor } from "@/components/kpi/TidySheetEditor";

export const metadata: Metadata = { title: "整理整頓チェックシート" };

const monthLabel = (m: string) => `${Number(m.slice(0, 4))}年${Number(m.slice(5))}月`;

/**
 * 店舗ごとの整理整頓チェックシート (お客様のご要望 2026-12-17「■1」): 月の日付・曜日を自動で入れた表を印刷する。
 * 項目は店舗ごと (追加・削除・変更・並べ替え)・担当者ごとの割り振り。保存した内容は翌月以降も使う
 */
export default async function TidySheetPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const wide = canViewAllTidyChecks(user);
  const stores = db.stores.filter((s) => s.kind === "store" && (wide || s.id === user.storeId || canEditTidyStoreSheet(user, s.id)));
  const storeId = sp.store && stores.some((s) => s.id === sp.store) ? sp.store : stores.some((s) => s.id === user.storeId) ? user.storeId : stores[0]?.id ?? "";
  const thisMonth = tidySheetDefaultMonth(); // 25 日以降は翌月
  const today = new Date();
  const jst = new Date(today.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  const current = `${jst.getFullYear()}-${String(jst.getMonth() + 1).padStart(2, "0")}`;
  const next = tidyNextMonth(current);
  const month = /^\d{4}-\d{2}$/.test(sp.month ?? "") ? sp.month! : thisMonth;
  const settings = tidySheetSettings(db);
  const sheet = storeId ? tidyStoreSheet(db, storeId) : undefined;
  const saved = storeId ? settings.byStore[storeId] : undefined;
  const canEdit = storeId ? canEditTidyStoreSheet(user, storeId) : false;
  const staff = db.users
    .filter((u) => u.active && !isDemoAccount(u) && (u.storeId === storeId || u.role === "admin" || u.role === "hq_staff" || (sheet?.assignees ?? []).some((a) => a.userId === u.id)))
    .sort((a, b) => a.name.localeCompare(b.name, "ja"))
    .map((u) => ({ id: u.id, name: u.name }));
  const printHref = (m: string) => `/print/tidy?store=${storeId}&month=${m}`;

  return (
    <div>
      <PageHeader
        title="整理整頓チェックシート"
        description="店舗ごとの項目で、その月の日付・曜日を入れたチェックシートを作ります。新しい月になったら印刷するだけで使えます。項目は翌月以降も引き継ぎます"
        back={{ href: "/kpi/tidy", label: "整理整頓" }}
      />

      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-ink-3">店舗</span>
        {stores.map((s) => (
          <Link key={s.id} href={`/kpi/tidy/sheet?store=${s.id}&month=${month}`} className={`rounded-full px-2.5 py-1 ${storeId === s.id ? "bg-ink text-white" : "bg-subtle text-ink-2"}`}>
            {s.shortName}
          </Link>
        ))}
      </div>

      {storeId && sheet && (
        <>
          <Card className="mb-4">
            <CardHeader
              title={`${stores.find((s) => s.id === storeId)?.name ?? ""}のチェックシートを印刷`}
              description={`${sheet.items.length} 項目${sheet.assignees.length ? ` · 担当 ${sheet.assignees.length} 名 (担当者ごとに 1 枚)` : ""} · 記入の記号: ${TIDY_SHEET_LEGEND.map((l) => `${l.mark} ${l.label}`).join("　")}`}
            />
            <div className="flex flex-wrap items-center gap-2" data-testid="tidy-sheet-print-links">
              <LinkButton href={printHref(current)} size="sm" variant={month === current ? "primary" : "secondary"}>今月 ({monthLabel(current)}) を印刷</LinkButton>
              <LinkButton href={printHref(next)} size="sm" variant={month === next ? "primary" : "secondary"}>翌月 ({monthLabel(next)}) を印刷</LinkButton>
              <form method="get" action="/print/tidy" className="flex flex-wrap items-center gap-1.5 text-xs text-ink-2">
                <input type="hidden" name="store" value={storeId} />
                <span>ほかの月</span>
                <input type="month" name="month" defaultValue={month} className="field h-8 w-36 py-0.5" aria-label="印刷する月" />
                <Button type="submit" size="sm" variant="secondary">印刷画面を開く</Button>
              </form>
            </div>
            <p className="mt-2 text-xs text-ink-3">日付・曜日は月ごとに自動で入ります。会社の休業日の列は灰色になります。</p>
          </Card>

          {!saved && <Note tone="warn">この店舗はまだ項目を保存していません。社内資料の「12月 玉名 チェックシート」の項目を表示しています。内容を確かめて「保存する」と、この店舗の項目として翌月以降も使います。</Note>}

          <div className="mt-4 grid grid-cols-1 gap-4 @5xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            {canEdit ? (
              <Card>
                <CardHeader
                  title="チェック項目と担当"
                  description={saved?.updatedAt ? `最後の保存: ${fmtDateTime(saved.updatedAt)} ${userName(saved.updatedBy ?? "")}` : "項目の追加・削除・内容の変更・並べ替えができます"}
                />
                <TidySheetEditor key={`${storeId}:${saved?.updatedAt ?? ""}`} action={saveTidyStoreSheet} storeId={storeId} items={sheet.items} assignees={sheet.assignees} staff={staff} />
              </Card>
            ) : (
              <Card>
                <CardHeader title="チェック項目" description="項目を変えられるのは、管理者・本部・その店舗の店長です" />
                <ItemList sheet={sheet} users={db.users} />
              </Card>
            )}
            <div className="space-y-4">
              {canEdit && (
                <Card>
                  <CardHeader title="いまの項目" description={settings.byStore[storeId] ? "この店舗の項目" : "見本の項目"} />
                  <ItemList sheet={sheet} users={db.users} />
                </Card>
              )}
              {canEdit && (
                <Card>
                  <details>
                    <summary className="cursor-pointer text-sm font-medium text-ink">文章でまとめて貼り付ける</summary>
                    <p className="mt-2 text-xs text-ink-3">Excel などから 1 行に 1 項目で貼り付けます。「■定位置確認」の行はまとまりの見出し、「担当: 担当A」の行から下の項目はその担当になります。今の項目は置き換わります。</p>
                    <form action={saveTidyStoreSheet} className="mt-2 space-y-2">
                      <NoEnterSubmit />
                      <input type="hidden" name="storeId" value={storeId} />
                      {sheet.assignees.map((a) => (
                        <span key={a.key}>
                          <input type="hidden" name="assigneeKey" value={a.key} />
                          <input type="hidden" name="assigneeLabel" value={a.label} />
                          <input type="hidden" name="assigneeUserId" value={a.userId ?? ""} />
                        </span>
                      ))}
                      <Field label="チェック項目 (1 行 1 項目)">
                        <Textarea name="text" defaultValue={tidySheetText(sheet)} rows={12} className="font-mono text-sm" />
                      </Field>
                      <Button type="submit" size="sm" variant="secondary">貼り付けた内容で保存</Button>
                    </form>
                  </details>
                </Card>
              )}
            </div>
          </div>
        </>
      )}
      {!storeId && <Note>チェックシートを見られる店舗がありません。</Note>}
    </div>
  );
}

function ItemList({ sheet, users }: { sheet: ReturnType<typeof tidyStoreSheet>; users: { id: string; name: string }[] }) {
  const blocks = [{ key: "", label: "共通" }, ...sheet.assignees.map((a) => ({ key: a.key, label: `担当: ${tidyAssigneeLabel(a, users)}` }))];
  return (
    <div className="space-y-3 text-sm" data-testid="tidy-sheet-items">
      {blocks.map((b) => {
        const items = sheet.items.filter((i) => (i.assigneeKey ?? "") === b.key);
        if (!items.length) return null;
        return (
          <div key={b.key || "common"}>
            {sheet.assignees.length > 0 && (
              <div className="mb-1 text-xs font-semibold text-ink-2">
                {b.label} <Badge tone="neutral">{items.length}</Badge>
              </div>
            )}
            <ol className="list-decimal space-y-0.5 pl-5">
              {items.map((i) => (
                <li key={i.key}>
                  {i.group ? <span className="text-ink-3">{i.group} · </span> : null}
                  {i.label}
                </li>
              ))}
            </ol>
          </div>
        );
      })}
    </div>
  );
}
