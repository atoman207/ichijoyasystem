import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { Boxes, FileSpreadsheet, Printer } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCountStocktake, canManageStocktake, canViewStocktake } from "@/lib/auth/permissions";
import { fmtDateTime } from "@/lib/format";
import { aiEnabled } from "@/lib/ai/provider";
import { nameKey, PRICE_SOURCE_LABEL, qtyText, readStocktake, STOCKTAKE_CATEGORIES, STOCKTAKE_STATUS_LABEL, storeLabel, type ScanPage, type StocktakeStatus } from "@/lib/inventory/model";
import { buildPriceIndex, priceCandidates } from "@/lib/inventory/price";
import { stocktakeView, type LineView, type StocktakeView } from "@/lib/inventory/report";
import {
  addStocktakeLine,
  applyStocktakeScan,
  backToCountingAction,
  confirmStocktakeAction,
  deleteStocktakeAction,
  deleteStocktakeScan,
  refreshPrevAction,
  rememberStocktakePrice,
  removeStocktakeLine,
  saveStocktakeCounts,
  setStocktakePrice,
  submitStocktakeAction,
  unconfirmStocktakeAction,
} from "@/lib/actions/inventory";
import { ReadPageButton, ScanUploader } from "@/components/inventory/ScanUploader";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, LinkButton, LinkTabs, Note, PageHeader, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";

export const dynamic = "force-dynamic";

/** 1 回の棚卸 × 店舗: 記入・撮影とスキャンの読み取り・確認と確定・単価 */

type Sp = Record<string, string | undefined>;
const ymd = (d: string) => d.replaceAll("-", "/");
const yen = (n: number | undefined) => (n === undefined ? "−" : `${n.toLocaleString("ja-JP", { maximumFractionDigits: 2 })} 円`);
const yen0 = (n: number) => `${Math.round(n).toLocaleString("ja-JP")} 円`;
const STATUS_TONE: Record<StocktakeStatus, "warn" | "info" | "good"> = { counting: "warn", reviewing: "info", confirmed: "good" };

export default async function StocktakeSheetPage({ searchParams }: { searchParams: Promise<Sp> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const date = sp.date ?? "";
  const storeId = sp.store ?? "";
  if (!canViewStocktake(user, storeId)) redirect("/inventory");
  const st = readStocktake(db, date, storeId);
  if (!st) redirect(`/inventory?err=${encodeURIComponent("この棚卸は見つかりません。")}`);
  const manage = canManageStocktake(user);
  const count = canCountStocktake(user, storeId);
  const editable = count && (st.status === "counting" || (st.status === "reviewing" && manage));
  const view = stocktakeView(db, st);
  const base = `/inventory/sheet?date=${date}&store=${encodeURIComponent(storeId)}`;
  const tabs = ["entry", "scan", "check", ...(manage ? ["prices"] : [])];
  const tab = tabs.includes(sp.tab ?? "") ? sp.tab! : "entry";
  const store = storeLabel(db.stores, storeId);
  const pendingScan = st.scans.reduce((n, s) => n + s.pages.reduce((m, p) => m + p.rows.filter((r) => !(p.applied ?? []).includes(r.id)).length * (p.status === "read" ? 1 : 0), 0), 0);

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title={`${store} の棚卸`}
        icon={<Boxes />}
        back={{ href: "/inventory", label: "棚卸の一覧" }}
        badge={<Badge tone={STATUS_TONE[st.status]}>{STOCKTAKE_STATUS_LABEL[st.status]}</Badge>}
        description={`棚卸日 ${ymd(date)}${st.source === "import" ? "・以前の棚卸表から取り込んだ棚卸" : ""}${st.confirmedAt ? `・確定 ${fmtDateTime(st.confirmedAt)}` : st.submittedAt ? `・記入を終えた ${fmtDateTime(st.submittedAt)}` : ""}`}
        actions={
          <>
            <LinkButton href={`/print/stocktake?date=${date}&store=${encodeURIComponent(storeId)}`} variant="secondary" size="sm" target="_blank">
              <Printer /> 棚卸表を印刷
            </LinkButton>
            <LinkButton href={`/print/stocktake-summary?date=${date}&store=${encodeURIComponent(storeId)}`} variant="secondary" size="sm" target="_blank">
              <Printer /> 集計と明細
            </LinkButton>
            <LinkButton href={`/api/inventory/xlsx?date=${date}&store=${encodeURIComponent(storeId)}`} variant="secondary" size="sm" download>
              <FileSpreadsheet /> Excel
            </LinkButton>
          </>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="行" value={`${view.lines.length} 行`} />
        <Stat label="記入済み" value={`${view.counted} 行`} />
        <Stat label="未記入" value={`${view.missing} 行`} tone={view.missing ? "warn" : undefined} href={`${base}&tab=entry&only=missing`} />
        <Stat label={st.status === "confirmed" ? "金額 (税抜)" : "金額の目安 (税抜)"} value={yen0(view.total)} sub={view.unpriced ? `単価の決まらない行 ${view.unpriced}` : undefined} />
      </div>
      {st.status === "counting" && count && (
        <Note tone="accent">
          <p>
            「棚卸表を印刷」で記入用の表を印刷し、数を書いたら「撮影・スキャン」で読み取るか、「記入」で数を入れてください。全部入れたら
            「記入を終える」を押すと本部が確かめて確定します。
          </p>
          <form action={submitStocktakeAction} className="mt-2">
            <input type="hidden" name="date" value={date} />
            <input type="hidden" name="store" value={storeId} />
            <Button type="submit" size="sm" variant="secondary">記入を終える</Button>
          </form>
        </Note>
      )}
      {st.status === "reviewing" && (
        <Note tone={manage ? "accent" : "neutral"}>
          記入を終えています。{manage ? "「確認・確定」で未記入の行・前回との違い・単価を確かめて確定してください。" : "本部が確かめて確定します。数を直すときは本部に「記入に戻す」を頼んでください。"}
          {manage && (
            <form action={backToCountingAction} className="mt-2">
              <input type="hidden" name="date" value={date} />
              <input type="hidden" name="store" value={storeId} />
              <Button type="submit" size="sm" variant="ghost">記入に戻す (店舗で直せるようにする)</Button>
            </form>
          )}
        </Note>
      )}
      <div className="mt-4">
        <LinkTabs
          current={`${base}&tab=${tab}`}
          items={[
            { href: `${base}&tab=entry`, label: "記入" },
            { href: `${base}&tab=scan`, label: "撮影・スキャン", count: pendingScan || undefined },
            { href: `${base}&tab=check`, label: "確認・確定" },
            ...(manage ? [{ href: `${base}&tab=prices`, label: "単価", count: view.unpriced || undefined }] : []),
          ]}
        />
      </div>
      {tab === "entry" && <EntryTab sp={sp} view={view} editable={editable} manage={manage} base={base} />}
      {tab === "scan" && <ScanTab view={view} editable={editable} base={base} />}
      {tab === "check" && <CheckTab view={view} manage={manage} base={base} />}
      {tab === "prices" && manage && <PricesTab sp={sp} view={view} base={base} />}
    </div>
  );
}

function Hidden({ view }: { view: StocktakeView }) {
  return (
    <>
      <input type="hidden" name="date" value={view.st.date} />
      <input type="hidden" name="store" value={view.st.storeId} />
    </>
  );
}

function lotHint(l: LineView): string | null {
  if (!l.lot) return null;
  return l.lot.last ? `新しい単価の分 (前回 ${yen(l.lot.prevPrice)})` : `前回の単価 ${yen(l.lot.prevPrice)} の分`;
}

/* ================================================================== */
/* 記入                                                                 */
/* ================================================================== */

function EntryTab({ sp, view, editable, manage, base }: { sp: Sp; view: StocktakeView; editable: boolean; manage: boolean; base: string }) {
  const only = sp.only === "missing";
  const q = (sp.q ?? "").trim();
  const groups = view.byCategory
    .map((c) => ({ ...c, lines: c.lines.filter((l) => (!only || l.qty === undefined) && (!q || nameKey(`${l.code}${l.name}`).includes(nameKey(q)))) }))
    .filter((c) => c.lines.length);
  const back = `${base}&tab=entry${only ? "&only=missing" : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  return (
    <div className="space-y-4">
      <form method="get" className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="date" value={view.st.date} />
        <input type="hidden" name="store" value={view.st.storeId} />
        <input type="hidden" name="tab" value="entry" />
        <Field label="探す"><Input name="q" defaultValue={q} placeholder="行番号・商品名" /></Field>
        <label className="mb-2 flex items-center gap-1.5 text-sm"><input type="checkbox" name="only" value="missing" defaultChecked={only} className="h-4 w-4" />未記入の行だけ</label>
        <Button type="submit" variant="secondary">絞り込む</Button>
      </form>
      {!editable && <Note>{view.st.status === "confirmed" ? "確定した棚卸です (数は変えられません)。" : "記入を終えた棚卸です。数を直すときは本部に「記入に戻す」を頼んでください。"}</Note>}
      <form action={saveStocktakeCounts} className="space-y-4" data-testid="stocktake-entry">
        <NoEnterSubmit />
        <Hidden view={view} />
        <input type="hidden" name="returnTo" value={back} />
        {groups.length === 0 && <Card><p className="text-sm text-ink-2">該当する行がありません。</p></Card>}
        {groups.map((g) => (
          <Card key={g.category} padded={false} className="overflow-hidden">
            <div className="flex items-center justify-between border-b border-line bg-subtle/60 px-3 py-2">
              <h2 className="text-sm font-semibold">{g.category}</h2>
              <span className="text-xs text-ink-3">{g.lines.length} 行</span>
            </div>
            <div className="divide-y divide-line">
              {g.lines.map((l) => (
                <div key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
                  <input type="hidden" name="line" value={l.id} />
                  <input type="hidden" name={`c:${l.id}`} value={l.code} />
                  <input type="hidden" name={`oq:${l.id}`} value={l.qty === undefined ? "" : String(l.qty)} />
                  <input type="hidden" name={`on:${l.id}`} value={l.note ?? ""} />
                  <div className="min-w-0 flex-1 basis-60">
                    <div className="text-sm">
                      <span className="mr-2 font-mono text-xs text-ink-3">{l.code}</span>
                      <span className="font-medium">{l.name}</span>
                      {l.unit && <span className="ml-1 text-xs text-ink-3">({l.unit})</span>}
                      {l.added && <Badge tone="info" dot={false} className="ml-1">{l.oneOff ? "今回だけ" : "追加"}</Badge>}
                    </div>
                    {lotHint(l) && <div className="text-[11px] text-ink-3">{lotHint(l)}</div>}
                  </div>
                  <div className="w-24 text-right text-xs text-ink-3">前回 {l.prevQty === undefined ? "−" : qtyText(l.prevQty)}</div>
                  <Input name={`q:${l.id}`} inputMode="decimal" defaultValue={l.qty === undefined ? "" : String(l.qty)} disabled={!editable} aria-label={`${l.code} ${l.name} の今回数量`} className="!w-24 text-right" placeholder="数量" />
                  <Input name={`n:${l.id}`} defaultValue={l.note ?? ""} disabled={!editable} aria-label={`${l.code} の備考`} className="min-w-0 flex-1 basis-40 @3xl:!w-56 @3xl:flex-none" placeholder="備考" maxLength={200} />
                </div>
              ))}
            </div>
          </Card>
        ))}
        {editable && groups.length > 0 && (
          <div className="sticky bottom-3 z-10 flex justify-end">
            <Button type="submit" size="lg" className="shadow-lg">数量・備考を保存する</Button>
          </div>
        )}
      </form>
      {editable && view.lines.some((l) => l.added) && (
        <Card id="added-lines">
          <CardHeader title="この回に足した行" description="間違えて足した行は外せます (先に上の「保存する」で数量を保存してください)" />
          <ul className="divide-y divide-line text-sm">
            {view.lines.filter((l) => l.added).map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-3 py-1.5">
                <span className="font-mono text-xs text-ink-3">{l.code}</span>
                <span className="min-w-0 flex-1">{l.name}<span className="ml-1 text-xs text-ink-3">{l.category}{l.oneOff ? "・今回だけ" : ""}</span></span>
                <form action={removeStocktakeLine}>
                  <Hidden view={view} />
                  <input type="hidden" name="lineId" value={l.id} />
                  <input type="hidden" name="returnTo" value={`${back}#added-lines`} />
                  <button type="submit" className="text-xs text-critical hover:underline">外す</button>
                </form>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {editable && (
        <Card id="add-line">
          <CardHeader title="表にない品目を足す" description="印刷した表にない品目 (手書きで足した品目) を入れます。仕掛品 (お客様ごとの材料・金額) は「今回だけ」にします。足した品目は確定のときに品目の一覧に入り、次の棚卸表から印刷されます" />
          <form action={addStocktakeLine} className="grid grid-cols-1 gap-3 @3xl:grid-cols-6">
            <Hidden view={view} />
            <input type="hidden" name="returnTo" value={`${back}#add-line`} />
            <Field label="分類" required>
              <Select name="category" defaultValue="襖材料">
                {STOCKTAKE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
            </Field>
            <Field label="商品名" required className="@3xl:col-span-2"><Input name="name" required maxLength={80} /></Field>
            <Field label="単位"><Input name="unit" maxLength={10} /></Field>
            <Field label="今回数量"><Input name="qty" inputMode="decimal" /></Field>
            <Field label="備考"><Input name="note" maxLength={200} /></Field>
            <div className="flex flex-wrap items-center gap-4 @3xl:col-span-6">
              <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" name="oneOff" value="1" className="h-4 w-4" />今回だけの行 (品目の一覧に入れない)</label>
              {manage && <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" name="allowSame" value="1" className="h-4 w-4" />同じ品目でも行を分ける (単価を分けるとき)</label>}
              <Button type="submit" variant="secondary">行を足す</Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}

/* ================================================================== */
/* 撮影・スキャン                                                         */
/* ================================================================== */

function ScanTab({ view, editable, base }: { view: StocktakeView; editable: boolean; base: string }) {
  const st = view.st;
  const pages = st.scans.flatMap((s) => s.pages.map((p) => ({ scan: s, page: p })));
  const imgSrc = (scanId: string, page: number) => `/api/inventory/scans?date=${st.date}&store=${encodeURIComponent(st.storeId)}&scan=${scanId}&page=${page}`;
  return (
    <div className="space-y-4">
      {editable ? (
        <>
          {!aiEnabled() && <Note tone="warn">AI の読み取りが設定されていないため、写真・スキャンは保存だけします。画像を見ながら「記入」のタブで数量を入れてください。</Note>}
          <ScanUploader date={st.date} storeId={st.storeId} />
          <Note>
            読み取った行は、すぐには数量に入りません。元の画像と見比べて、数量・行番号を確かめてから「選んだ行を反映する」を押してください。
            <span className="font-semibold"> 要確認</span> の行 (読みにくい・行番号が合わない・商品名が違う) は、最初は選んでいません。
          </Note>
        </>
      ) : (
        <Note>{st.status === "confirmed" ? "確定した棚卸です。" : "記入を終えた棚卸です。"} 読み取ったファイルを見ることだけできます。</Note>
      )}
      {pages.length === 0 && <Card><p className="text-sm text-ink-2">まだ読み取ったファイルはありません。</p></Card>}
      {pages.map(({ scan, page }) => (
        <Card key={`${scan.id}-${page.page}`} id={`scan-${scan.id}-${page.page}`}>
          <CardHeader
            title={`${scan.fileName}${scan.pages.length > 1 ? ` (${page.page} / ${scan.pages.length} ページ)` : ""}`}
            description={`${fmtDateTime(scan.uploadedAt)} に登録${page.header?.page ? `・用紙のページ ${page.header.page}` : ""}${page.header?.date ? `・用紙の棚卸日 ${page.header.date}` : ""}`}
            action={
              editable && page.page === 1 ? (
                <form action={deleteStocktakeScan}>
                  <Hidden view={view} />
                  <input type="hidden" name="scan" value={scan.id} />
                  <Button type="submit" variant="ghost" size="sm">このファイルを外す</Button>
                </form>
              ) : undefined
            }
          />
          <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div>
              {page.status === "pending" && scan.ext === "pdf" ? (
                <div className="flex h-48 items-center justify-center rounded-xl border border-line bg-subtle text-sm text-ink-3">まだ画像にしていません</div>
              ) : (
                <a href={imgSrc(scan.id, page.page)} target="_blank" rel="noopener" className="block">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={imgSrc(scan.id, page.page)} alt={`${scan.fileName} ${page.page} ページ`} className="w-full rounded-xl border border-line" loading="lazy" />
                </a>
              )}
              <p className="mt-1 text-[11px] text-ink-3">画像を押すと大きく開きます</p>
            </div>
            <ScanRows view={view} scanId={scan.id} page={page} editable={editable} back={`${base}&tab=scan#scan-${scan.id}-${page.page}`} />
          </div>
        </Card>
      ))}
    </div>
  );
}

function ScanRows({ view, scanId, page, editable, back }: { view: StocktakeView; scanId: string; page: ScanPage; editable: boolean; back: string }) {
  const st = view.st;
  if (page.status === "pending" || page.status === "failed") {
    return (
      <div className="space-y-2">
        <p className="text-sm text-ink-2">{page.status === "pending" ? "まだ読み取っていません。" : `読み取れませんでした: ${page.error ?? ""}`}</p>
        {editable && <ReadPageButton date={st.date} storeId={st.storeId} scanId={scanId} page={page.page} label={page.status === "pending" ? "読み取る" : "もう一度読み取る"} />}
      </div>
    );
  }
  if (page.status === "noai") return <p className="text-sm text-ink-2">{page.error ?? "読み取っていません。"} </p>;
  const applied = new Set(page.applied ?? []);
  const byId = new Map(st.lines.map((l) => [l.code, l]));
  if (!page.rows.length) return <p className="text-sm text-ink-2">このページには手で書かれた数量が見つかりませんでした。</p>;
  return (
    <form action={applyStocktakeScan} className="space-y-2">
      <NoEnterSubmit />
      <Hidden view={view} />
      <input type="hidden" name="scan" value={scanId} />
      <input type="hidden" name="page" value={page.page} />
      <input type="hidden" name="returnTo" value={back} />
      <Table minWidth="min-w-[560px]">
        <thead>
          <tr>
            <Th className="w-10">反映</Th>
            <Th>行番号・商品名</Th>
            <Th align="right">今の数量</Th>
            <Th>読み取った数量</Th>
            <Th>備考</Th>
          </tr>
        </thead>
        <tbody>
          {page.rows.map((r) => {
            const line = r.code ? byId.get(r.code) : undefined;
            const done = applied.has(r.id);
            return (
              <Tr key={r.id} className={done ? "opacity-60" : !r.sure ? "bg-warn-soft/40" : undefined}>
                <Td>{done ? <span className="text-xs text-good-ink">反映済み</span> : <input type="checkbox" name="pick" value={r.id} defaultChecked={r.sure && r.qty !== undefined} disabled={!editable} className="h-4 w-4" aria-label={`${r.code ?? r.name ?? r.id} を反映する`} />}</Td>
                <Td>
                  {r.isNew ? (
                    <div className="space-y-1">
                      <Badge tone="info" dot={false}>表にない品目</Badge>
                      <Input name={`name:${r.id}`} defaultValue={r.name ?? ""} disabled={!editable || done} className="!h-8 text-sm" aria-label="商品名" />
                      <Select name={`cat:${r.id}`} defaultValue={r.category ?? ""} disabled={!editable || done} className="!h-8 text-sm" aria-label="分類">
                        <option value="">分類を選ぶ</option>
                        {STOCKTAKE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                      </Select>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5 text-sm">
                        <Input name={`code:${r.id}`} defaultValue={r.code ?? ""} disabled={!editable || done} className="!h-8 !w-24 font-mono text-xs" aria-label="行番号" />
                        <span>{line?.name ?? r.name}</span>
                      </div>
                      {line && r.name && nameKey(r.name) !== nameKey(line.name) && <div className="text-[11px] text-ink-3">用紙の商品名: {r.name}</div>}
                    </>
                  )}
                  {r.issue && <div className="mt-0.5 text-[11px] text-warn-ink">要確認: {r.issue}</div>}
                  {r.qtyText && <div className="text-[11px] text-ink-3">書かれた文字: {r.qtyText}</div>}
                </Td>
                <Td align="right" className="text-sm tnum">{line ? qtyText(line.qty) || "−" : ""}</Td>
                <Td><Input name={`q:${r.id}`} inputMode="decimal" defaultValue={r.qty === undefined ? "" : String(r.qty)} disabled={!editable || done} className="!h-8 !w-24 text-right" aria-label="読み取った数量" /></Td>
                <Td><Input name={`n:${r.id}`} defaultValue={r.note ?? ""} disabled={!editable || done} className="!h-8 text-sm" aria-label="備考" maxLength={200} /></Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      {editable && page.rows.some((r) => !applied.has(r.id)) && <Button type="submit">選んだ行を反映する</Button>}
    </form>
  );
}

/* ================================================================== */
/* 確認・確定                                                            */
/* ================================================================== */

function LineList({ title, rows, extra }: { title: string; rows: LineView[]; extra?: (l: LineView) => string }) {
  return (
    <Card>
      <CardHeader title={`${title} (${rows.length} 行)`} />
      {rows.length === 0 ? (
        <p className="text-sm text-ink-3">ありません</p>
      ) : (
        <ul className="max-h-72 space-y-0.5 overflow-y-auto text-sm">
          {rows.slice(0, 300).map((l) => (
            <li key={l.id}>
              <span className="mr-2 font-mono text-xs text-ink-3">{l.code}</span>
              {l.name}
              {extra && <span className="ml-2 text-xs text-ink-2">{extra(l)}</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function CheckTab({ view, manage, base }: { view: StocktakeView; manage: boolean; base: string }) {
  const st = view.st;
  const missing = view.lines.filter((l) => l.qty === undefined);
  const unpriced = view.lines.filter((l) => (l.qty ?? 0) > 0 && l.effPrice === undefined);
  const changed = view.lines.filter((l) => l.qty !== undefined && (l.diff ?? 0) !== 0).sort((a, b) => Math.abs(b.diff ?? 0) - Math.abs(a.diff ?? 0));
  const added = view.lines.filter((l) => l.added);
  return (
    <div className="space-y-4">
      <Card padded={false} className="overflow-hidden">
        <Table minWidth="min-w-[420px]">
          <thead>
            <tr>
              <Th>分類</Th>
              <Th align="right">行</Th>
              <Th align="right">金額 (税抜)</Th>
            </tr>
          </thead>
          <tbody>
            {view.byCategory.map((c) => (
              <Tr key={c.category}>
                <Td>{c.category}</Td>
                <Td align="right">{c.lines.length}</Td>
                <Td align="right" className="tnum">{yen0(c.amount)}</Td>
              </Tr>
            ))}
            <Tr>
              <Td className="font-semibold">合計</Td>
              <Td align="right">{view.lines.length}</Td>
              <Td align="right" className="font-semibold tnum">{yen0(view.total)}</Td>
            </Tr>
          </tbody>
        </Table>
      </Card>
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2">
        <LineList title="数量の入っていない行" rows={missing} extra={(l) => (l.prevQty !== undefined ? `前回 ${qtyText(l.prevQty)}` : "")} />
        <LineList title="前回と数量が違う行" rows={changed} extra={(l) => `前回 ${qtyText(l.prevQty) || "0"} → 今回 ${qtyText(l.qty)} (${(l.diff ?? 0) > 0 ? "+" : ""}${qtyText(l.diff)})`} />
        <LineList title="単価の決まらない行" rows={unpriced} extra={(l) => `数量 ${qtyText(l.qty)}`} />
        <LineList title="この回に足した行" rows={added} extra={(l) => `${l.category}${l.oneOff ? "・今回だけ" : ""}`} />
      </div>
      {manage && st.status !== "confirmed" && (
        <Card>
          <CardHeader title="確定する" description="単価と出どころを行に写し、手で足した品目を品目の一覧に足します。確定すると数量・単価は変わりません (仕入請求書が増えても)。次の棚卸の前回数量になります" />
          {unpriced.length > 0 && <Note tone="warn">単価の決まらない行が {unpriced.length} 行あります。「<Link href={`${base}&tab=prices&show=unpriced`} className="underline">単価</Link>」のタブで単価を入れてから確定してください。</Note>}
          <form action={confirmStocktakeAction} className="mt-3 flex flex-wrap items-center gap-4">
            <Hidden view={view} />
            {missing.length > 0 && (
              <label className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" name="blankAsZero" value="1" className="h-4 w-4" />
                数量の入っていない {missing.length} 行を 0 にして確定する
              </label>
            )}
            <Button type="submit">確定する</Button>
          </form>
          <div className="mt-4 flex flex-wrap gap-4 border-t border-line pt-3">
            <form action={refreshPrevAction}>
              <Hidden view={view} />
              <Button type="submit" variant="ghost" size="sm">前回数量を読み直す</Button>
            </form>
            <form action={deleteStocktakeAction} className="flex items-center gap-2">
              <Hidden view={view} />
              <label className="flex items-center gap-1.5 text-xs text-ink-2"><input type="checkbox" name="confirm" value="1" className="h-4 w-4" />この棚卸を消す (間違えて始めたとき)</label>
              <Button type="submit" variant="danger" size="sm">消す</Button>
            </form>
          </div>
        </Card>
      )}
      {manage && st.status === "confirmed" && st.source !== "import" && (
        <Card>
          <CardHeader title="確定を取り消す" description="数量・単価を直すときに使います (この店舗のあとの棚卸がないときだけ)。取り消すと単価は自動の計算に戻ります" />
          <form action={unconfirmStocktakeAction} className="flex flex-wrap items-end gap-3">
            <Hidden view={view} />
            <Field label="理由" required><Input name="reason" required maxLength={200} className="@3xl:!w-96" /></Field>
            <Button type="submit" variant="danger">確定を取り消す</Button>
          </form>
        </Card>
      )}
    </div>
  );
}

/* ================================================================== */
/* 単価 (本部スタッフ・管理者)                                             */
/* ================================================================== */

function PricesTab({ sp, view, base }: { sp: Sp; view: StocktakeView; base: string }) {
  const st = view.st;
  const db = getDb();
  const idx = buildPriceIndex(db, st.date);
  const SHOWS = { all: "すべて", unpriced: "単価なし", inbox: "読み取った請求書 (未登録)", previous: "前回の棚卸の単価", manual: "手で入れた単価" } as const;
  type Show = keyof typeof SHOWS;
  const show: Show = sp.show && sp.show in SHOWS ? (sp.show as Show) : "all";
  const inShow = (k: Show, l: (typeof view.lines)[number]) => (k === "all" ? true : k === "unpriced" ? l.effPrice === undefined : l.effSource?.source === k);
  const rows = view.lines.filter((l) => inShow(show, l));
  const editable = st.status !== "confirmed";
  const back = `${base}&tab=prices${show !== "all" ? `&show=${show}` : ""}`;
  const counts = Object.fromEntries((Object.keys(SHOWS) as Show[]).map((k) => [k, view.lines.filter((l) => inShow(k, l)).length])) as Record<Show, number>;
  return (
    <div className="space-y-4">
      <Note>
        単価 (税抜) は 手で入れた単価 → 棚卸日までの仕入先の請求書の明細 (同じ名前・覚えた名前のうち一番新しいもの。登録した仕入請求書と、支払の管理の受信箱で読み取ってまだ登録していない請求書。税込の明細は税抜にします) → 原価表 (管理会計) → 前回の棚卸 の順に決まります。
        請求書の明細の名前が違うときは、候補の「この明細の単価を使う」で名前を覚えさせると、次から自動で入ります。請求書を受信箱に入れると、読み取った単価が使われます。
        {!editable && " 確定した棚卸は確定のときの単価です。"}
      </Note>
      <div className="flex flex-wrap gap-2 text-sm">
        {(Object.keys(SHOWS) as Show[]).map((k) => (
          <Link key={k} href={`${base}&tab=prices${k === "all" ? "" : `&show=${k}`}`} className={`rounded-full border px-3 py-1 ${show === k ? "border-accent bg-accent-soft font-semibold text-accent-ink" : "border-line text-ink-2"}`}>
            {SHOWS[k]} ({counts[k]})
          </Link>
        ))}
      </div>
      <Table minWidth="min-w-[860px]">
        <thead>
          <tr>
            <Th>行番号・商品名</Th>
            <Th align="right">数量</Th>
            <Th align="right">単価 (税抜)</Th>
            <Th>単価の出どころ</Th>
            <Th align="right">金額</Th>
            {editable && <Th>単価を手で入れる</Th>}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <EmptyRow colSpan={editable ? 6 : 5}>該当する行はありません</EmptyRow>}
          {rows.map((l) => {
            const cands = editable && (l.effSource?.source === "previous" || l.effSource?.source === "inbox" || l.effPrice === undefined) && !l.oneOff && !(l.lot && !l.lot.last) ? priceCandidates(idx, l, l.item, 4) : [];
            return (
              <Tr key={l.id}>
                <Td>
                  <div className="text-sm">
                    <span className="mr-1 font-mono text-xs text-ink-3">{l.code}</span>
                    {l.name}
                  </div>
                  <div className="text-[11px] text-ink-3">{l.category}{lotHint(l) ? `・${lotHint(l)}` : ""}</div>
                  {cands.length > 0 && (
                    <div className="mt-1 space-y-1">
                      {cands.map((c) => {
                        const key = c.key === nameKey(c.name) ? c.name : `${c.name}${c.spec ?? ""}`;
                        return (
                          <form key={`${c.purchaseId}-${c.key}`} action={rememberStocktakePrice} className="flex flex-wrap items-center gap-2 rounded-lg bg-subtle px-2 py-1 text-[11px]">
                            <Hidden view={view} />
                            <input type="hidden" name="lineId" value={l.id} />
                            <input type="hidden" name="key" value={key} />
                            <input type="hidden" name="returnTo" value={back} />
                            <span>
                              候補: 「{c.name}{c.spec ? ` ${c.spec}` : ""}」{c.supplierName} {ymd(c.date)}{c.via === "inbox" ? " (読み取った請求書・未登録)" : ""} 税抜 {yen(c.unitPrice)}
                            </span>
                            <button type="submit" className="font-medium text-accent-ink hover:underline">この明細の単価を使う</button>
                          </form>
                        );
                      })}
                    </div>
                  )}
                </Td>
                <Td align="right" className="tnum">{qtyText(l.qty) || "−"}</Td>
                <Td align="right" className="tnum">{yen(l.effPrice)}</Td>
                <Td className="text-xs">
                  {l.effSource ? (
                    <>
                      <span className="font-medium">{PRICE_SOURCE_LABEL[l.effSource.source]}</span>
                      {l.effSource.label && <div className="text-ink-3">{l.effSource.label}</div>}
                    </>
                  ) : (
                    <span className="text-warn-ink">決まっていません</span>
                  )}
                </Td>
                <Td align="right" className="tnum">{yen0(l.amount)}</Td>
                {editable && (
                  <Td>
                    <form action={setStocktakePrice} className="flex items-center gap-1">
                      <Hidden view={view} />
                      <input type="hidden" name="lineId" value={l.id} />
                      <input type="hidden" name="returnTo" value={back} />
                      <Input name="price" inputMode="decimal" defaultValue={l.manualPrice === undefined ? "" : String(l.manualPrice)} className="!h-8 !w-24 text-right" aria-label={`${l.code} の単価`} />
                      <Button type="submit" size="sm" variant="secondary">保存</Button>
                      {l.manualPrice !== undefined && (
                        <button type="submit" name="auto" value="1" className="text-[11px] text-ink-2 hover:underline">自動に戻す</button>
                      )}
                    </form>
                  </Td>
                )}
              </Tr>
            );
          })}
        </tbody>
      </Table>
    </div>
  );
}
