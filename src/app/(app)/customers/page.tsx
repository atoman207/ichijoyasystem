import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditCaseStore, canImportData, canSeeAllCustomerRecords, canViewOpenCases, scopeByStore } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { openCaseCustomerIds } from "@/lib/case-access";
import { userName } from "@/lib/db/queries";
import { fmtDate, yen } from "@/lib/format";
import { CHANNEL_LABEL } from "@/lib/constants";
import { customerPhoneIncludes, customerPhonesText, notesPhones } from "@/lib/customer-contacts";
import { customerMapMark } from "@/lib/maps/list-marks";
import { mapIndex } from "@/lib/maps/resolve";
import { MapMarkIcon } from "@/components/maps/MapMarkIcon";
import { Badge, Button, EmptyRow, Flash, Input, LinkButton, PageHeader, Select, StoreTag, Table, Td, Th, Tr, Pager, paginate } from "@/components/ui";
import { companyKey, isCompany } from "@/lib/company-name";
import { activePersons, otherPhonesOf, PERSON_NO_NAME } from "@/lib/customer-contacts";
import { matchesSearch } from "@/lib/search-text";
import { sortByPhoneRank } from "@/lib/phone-rank";

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const q = (sp.q ?? "").trim().toLowerCase();
  // 閲覧の範囲 = 全社員 (既定) なら、全店舗のお客様を一覧・検索できる (ほかの店舗は閲覧のみ。src/lib/access-policy.ts)
  const allStores = canSeeAllCustomerRecords(policyReader(db, user));
  let rows = allStores ? db.customers : scopeByStore(user, db.customers);
  // 店舗のロールが検索したときは、ほかの店舗のお客様のうち進行中の案件 (入金完了まで) があるお客様も出す (閲覧のみ。src/lib/case-access.ts)
  const openIds = q && !allStores && canViewOpenCases(user) ? openCaseCustomerIds(db) : new Set<string>();
  if (openIds.size) rows = [...rows, ...db.customers.filter((c) => c.storeId !== user.storeId && openIds.has(c.id))];
  if (allStores && sp.store) rows = rows.filter((c) => c.storeId === sp.store);
  if (sp.type) rows = rows.filter((c) => c.type === sp.type);
  if (q) {
    // 電話番号はハイフンなしでも探せるように、数字だけでも照合する (本人以外の連絡先の番号も対象)
    // 全角の数字・ハイフン (「０９０－１２３４」) も NFKC でそろえてから見る
    const qn = q.normalize("NFKC");
    const qDigits = /^[\d\s()‐－-]+$/.test(qn) ? qn.replace(/\D/g, "") : "";
    // 会社は (株)・株式会社・字体のゆれをそろえた名前でも (事業名はタグ「事業名:…」で当たる)
    const corpKey = companyKey(q);
    // お名前の全角・半角のスペース・スペースのあるなしは区別しない (お客様のご要望 2026-12-11「■16」。src/lib/search-text.ts)
    rows = rows.filter((c) => matchesSearch([c.name, c.kana, customerPhonesText(c), c.address, c.code, c.email, ...c.tags], q) || (qDigits.length >= 3 && customerPhoneIncludes(c, qDigits)) || (corpKey.length >= 2 && isCompany(c) && companyKey(c.name).includes(corpKey)));
  }
  rows = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // 電話番号で探したときは 完全一致 → 下 4 桁 → 途中の一致 の順 (お客様のご要望 2026-12-15「■4」。同じ度合いの中は新しい順)
  if (q) rows = sortByPhoneRank(rows, q, (c) => [c.phone, ...(c.contacts ?? []).map((x) => x.phone), ...notesPhones(c.notes)]);
  const paged = paginate(rows, sp.page);
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  // 住宅地図の印 (この画面に出す行だけ。お客様のご要望 2026-11-29)
  const mapIdx = mapIndex(db);
  const mapMarks = new Map(paged.items.map((c) => [c.id, customerMapMark(db, c, mapIdx)]));
  const listHref = `/customers${(() => { const q = new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "msg" && k !== "err") as [string, string][]).toString(); return q ? `?${q}` : ""; })()}`;
  const stats = new Map<string, { orders: number; lifetime: number; last?: string }>();
  for (const o of db.orders) {
    const s = stats.get(o.customerId) ?? { orders: 0, lifetime: 0 };
    if (o.status !== "cancelled") s.orders += 1;
    if (o.salesDate) s.lifetime += o.total;
    stats.set(o.customerId, s);
  }
  for (const c of db.commLogs) {
    if (!c.customerId) continue;
    const s = stats.get(c.customerId) ?? { orders: 0, lifetime: 0 };
    if (!s.last || c.at > s.last) s.last = c.at;
    stats.set(c.customerId, s);
  }

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="顧客" description={`${rows.length} 件`} actions={<>{canImportData(user) && <LinkButton href="/data" variant="secondary">CSV 取込・書き出し</LinkButton>}<LinkButton href="/customers/new">+ 顧客を登録</LinkButton></>} />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
        <div className="w-full @xl:w-72">
          <Input name="q" defaultValue={sp.q} placeholder="氏名・フリガナ・電話・住所・タグで検索" />
        </div>
        {allStores && (
          <Select name="store" defaultValue={sp.store ?? ""} className="w-auto">
            <option value="">全店舗</option>
            {db.stores.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </Select>
        )}
        <Select name="type" defaultValue={sp.type ?? ""} className="w-auto">
          <option value="">個人・法人</option>
          <option value="individual">個人</option>
          <option value="corporate">法人・施設</option>
        </Select>
        <Button type="submit" variant="secondary">絞り込む</Button>
        {(sp.q || sp.store || sp.type) && (
          <Link href="/customers" className="text-xs text-ink-3 hover:text-ink">クリア</Link>
        )}
      </form>
      <Table>
        <thead>
          <tr>
            <Th>顧客コード</Th>
            <Th>氏名 / 会社名</Th>
            {/* 名前の右に住所 (同姓同名のお客様の見分け・検索の確認。お客様のご要望 2026-11-26「■3」) */}
            <Th>住所</Th>
            <Th>連絡先</Th>
            <Th>担当店舗</Th>
            <Th>担当者</Th>
            <Th align="right">案件数</Th>
            <Th align="right">累計売上</Th>
            <Th>最終対応</Th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <EmptyRow colSpan={9} />}
          {paged.items.map((c) => {
            const s = stats.get(c.id);
            return (
              <Tr key={c.id}>
                <Td className="font-mono text-xs text-ink-2">{c.code}</Td>
                <Td>
                  <Link href={`/customers/${c.id}`} className="font-medium text-ink hover:text-accent">{c.name}</Link>
                  <div className="text-[11px] text-ink-3">{c.kana}</div>
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {c.type === "corporate" && <Badge tone="info" dot={false}>法人</Badge>}
                    {c.tags.slice(0, 3).map((t) => (
                      <Badge key={t} dot={false}>{t}</Badge>
                    ))}
                  </div>
                </Td>
                <Td className="max-w-[16rem] text-xs leading-snug text-ink-2">
                  {c.postalCode && <span className="mr-1 text-[11px] text-ink-3 tnum">〒{c.postalCode}</span>}
                  {c.address || <span className="text-ink-3">-</span>}
                  {mapMarks.get(c.id) && <div className="mt-0.5"><MapMarkIcon mark={mapMarks.get(c.id)} returnTo={listHref} /></div>}
                </Td>
                <Td>
                  <div className="text-sm tnum">{c.phone}</div>
                  {/* ほかの電話番号 (携帯・自宅・ご家族など。お客様のご要望 2026-11-24「②」) */}
                  {otherPhonesOf(c).slice(0, 2).map((x) => (
                    <div key={x.id} className="text-xs text-ink-2 tnum">{x.phone} <span className="text-[10px] text-ink-3">{x.relation}</span></div>
                  ))}
                  {otherPhonesOf(c).length > 2 && <div className="text-[10px] text-ink-3">ほか {otherPhonesOf(c).length - 2} 件</div>}
                  {activePersons(c).length > 0 && <div className="text-[11px] text-ink-2">担当者 {activePersons(c).slice(0, 2).map((p) => p.name ?? PERSON_NO_NAME).join("・")}{activePersons(c).length > 2 ? ` ほか ${activePersons(c).length - 2} 人` : ""}</div>}
                  <div className="text-[11px] text-ink-3">{CHANNEL_LABEL[c.preferredChannel]}希望{c.lineId ? " · LINE" : ""}</div>
                </Td>
                <Td><StoreTag store={storeMap.get(c.storeId)} />{!canEditCaseStore(user, c.storeId) && <span className="ml-1 text-[11px] text-ink-3">{openIds.has(c.id) ? "進行中 (閲覧のみ)" : "閲覧のみ"}</span>}</Td>
                <Td className="text-ink-2">{userName(c.assignedUserId)}</Td>
                <Td align="right">{!allStores && c.storeId !== user.storeId ? "-" : (s?.orders ?? 0)}</Td>
                <Td align="right">{!allStores && c.storeId !== user.storeId ? "-" : yen(s?.lifetime ?? 0)}</Td>
                <Td className="text-xs text-ink-2">{fmtDate(s?.last ?? c.updatedAt)}</Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      <Pager paged={paged} path="/customers" sp={sp} />
    </div>
  );
}
