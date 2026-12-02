import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canOutputDocument, canUseCosting } from "@/lib/auth/permissions";
import { quoteAccessInfo } from "@/lib/case-access";
import { canViewAttachment } from "@/lib/attachments";
import { buildCaseMap } from "@/lib/case-group";
import { loadDoc } from "@/lib/doc-view";
import { documentSettings } from "@/lib/doc-settings";
import { ganttPages } from "@/lib/costing/koutei";
import { closedOf, kouteisFor, planOf } from "@/lib/costing/koutei-store";
import { sheetsForQuote } from "@/lib/costing/store";
import { makerDocsOf } from "@/lib/maker-docs/store";
import { DOC_KIND_LABEL, PRESENT_SHORT } from "@/lib/maker-docs/partno";
import { safeReturn } from "@/lib/actions/guards";
import { KouteiChart } from "@/components/costing/KouteiChart";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const metadata: Metadata = { title: "提案資料" };

/**
 * 提案資料の印刷 (オプション機能「AI によるリフォーム見積の作成」): 見積書 (いつもの PDF と同じもの) + 工程表 + 商品資料 (取り込んだメーカーの写真・カタログのページ)。
 * 原価・粗利は載らない。どれを載せるかは上の欄で選ぶ (印刷には出ない)。見積を出力できる社員だけ (工程表・商品資料は計算を見られる社員だけ)
 */
export default async function ProposalPrintPage({ params, searchParams }: { params: Promise<{ quoteId: string }>; searchParams: Promise<{ koutei?: string; docs?: string; q?: string; returnTo?: string; set?: string }> }) {
  const { quoteId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = await syncDb();
  const q = db.quotes.find((x) => x.id === quoteId);
  if (!q) notFound();
  if (!canOutputDocument(user, quoteAccessInfo(db, user, q).access)) redirect("/quotes");
  const caseId = buildCaseMap(db).caseOf(q.id);
  const costings = sheetsForQuote(db, q.id).filter((s) => canUseCosting(user, s.storeId));
  const kouteis = kouteisFor(db, { quoteId: q.id, caseId, costingId: costings[0]?.id }).filter((k) => canUseCosting(user, k.storeId));
  const docsAll = costings.flatMap((c) => makerDocsOf(db, c.id).docs).filter((d) => {
    const a = db.attachments.find((x) => x.id === d.attachmentId);
    return a && canViewAttachment(user, db, a);
  });
  // 選び方: 上の欄で送った値 (set=1) / はじめは 見積書・最新の工程表・「提案資料に添える」の資料
  const chosen = sp.set === "1";
  const withQuote = chosen ? sp.q === "1" : true;
  const kouteiId = chosen ? sp.koutei ?? "" : sp.koutei ?? kouteis[0]?.id ?? "";
  const koutei = kouteis.find((k) => k.id === kouteiId);
  const docIds = new Set(chosen ? (sp.docs ?? "").split(",").filter(Boolean) : docsAll.filter((d) => d.forProposal).map((d) => d.id));
  const docs = docsAll.filter((d) => docIds.has(d.id));
  // 見積書のページ (いつもの PDF を画像にして並べる。出力の記録を残す)
  const src = `/api/pdf/quotes/${q.id}`;
  const loaded = withQuote ? await loadDoc(db, user, src, { record: true }) : undefined;
  const quotePages = loaded?.ok ? Math.min(loaded.entry.pages, 10) : 0;
  const customer = db.customers.find((c) => c.id === q.customerId);
  const ds = documentSettings(db);
  const order = db.orders.find((o) => o.quoteId === q.id && o.status !== "cancelled");
  const kPages = koutei ? ganttPages(koutei.state, planOf(db, koutei), closedOf(db)) : [];
  const custName = customer?.type === "corporate" ? customer.name : (customer?.name ?? "").split(/[\s　]+/)[0];
  const back = safeReturn(sp.returnTo ?? "", `/quotes/${q.id}`);
  // PDF の資料のページ数 (画像は 1 枚)
  const docPages = await Promise.all(
    docs.map(async (d) => {
      if (d.contentType !== "application/pdf") return { d, pages: 1 };
      const { readObject } = await import("@/lib/storage");
      const { PDFDocument } = await import("pdf-lib");
      const a = db.attachments.find((x) => x.id === d.attachmentId)!;
      const bytes = await readObject(a.storageKey);
      let n = 0;
      try {
        n = bytes ? (await PDFDocument.load(bytes, { ignoreEncryption: true })).getPageCount() : 0;
      } catch {
        n = 0;
      }
      return { d, pages: Math.min(n, 6) };
    }),
  );

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{`@media print { .proposal-sheet { break-after: page; } .proposal-sheet:last-child { break-after: auto; } @page { margin: 8mm; } }`}</style>
      <PrintToolbar backHref={back} />
      <form method="get" className="mx-auto mb-4 w-[210mm] max-w-full space-y-2 rounded-lg border border-line bg-white p-3 text-sm print:hidden" data-testid="proposal-choose">
        <input type="hidden" name="set" value="1" />
        {sp.returnTo && <input type="hidden" name="returnTo" value={sp.returnTo} />}
        <div className="font-semibold text-ink">載せるもの (印刷には出ません)</div>
        <label className="flex items-center gap-2"><input type="checkbox" name="q" value="1" defaultChecked={withQuote} /> 見積書 {q.number}{q.version > 1 ? ` (第${q.version}版)` : ""}</label>
        <label className="flex items-center gap-2">
          工程表
          <select name="koutei" defaultValue={kouteiId} className="rounded-md border border-line px-2 py-1 text-sm">
            <option value="">載せない</option>
            {kouteis.map((k) => (
              <option key={k.id} value={k.id}>{k.title} ({k.state.tasks.length} 工程)</option>
            ))}
          </select>
          {!kouteis.length && <span className="text-xs text-ink-3">まだ工程表がありません ({costings[0] ? <Link href={`/quotes/costing/${costings[0].id}#koutei`} className="text-accent hover:underline">原価・粗利の計算から作る</Link> : "原価・粗利の計算・案件の画面から作ります"})</span>}
        </label>
        {docsAll.length > 0 && (
          <fieldset className="space-y-1">
            <legend className="text-ink-2">商品資料</legend>
            {docsAll.map((d) => (
              <label key={d.id} className="flex items-center gap-2">
                <input type="checkbox" name="docs" value={d.id} defaultChecked={docIds.has(d.id)} />
                {DOC_KIND_LABEL[d.kind]} · {d.title}
                <span className={`text-xs ${d.present === "ok" ? "text-ink-3" : "text-warn"}`}>({PRESENT_SHORT[d.present]})</span>
              </label>
            ))}
          </fieldset>
        )}
        <button type="submit" className="rounded-md bg-accent px-3 py-1 text-sm text-white">表示を変える</button>
        <p className="text-xs text-ink-3">メール・LINE でお送りするときは、<Link href={`/quotes/${q.id}#send-proposal`} className="text-accent hover:underline">見積の画面の「提案資料をお客様へ送信」</Link>から 1 つの PDF にまとめて送れます。</p>
        {docs.some((d) => d.present !== "ok") && <p className="text-xs text-warn">利用条件を確認していないメーカーの資料が入っています。お客様にお渡しする前に、メーカーの利用条件を確かめてください。</p>}
      </form>

      <div className="mx-auto w-[210mm] max-w-full space-y-4 print:w-auto print:space-y-0">
        {withQuote && !loaded?.ok && <p className="bg-white p-4 text-sm text-critical">見積書を作れませんでした ({loaded && !loaded.ok ? loaded.error : ""})。</p>}
        {Array.from({ length: quotePages }, (_, i) => (
          <section key={`q${i}`} className="proposal-sheet bg-white shadow print:shadow-none">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/api/pdf/view-page?src=${encodeURIComponent(src)}&p=${i + 1}`} alt={`見積書 ${i + 1} ページ`} className="block w-full" />
          </section>
        ))}
      </div>
      {koutei && kPages.length > 0 && (
        <div className="mx-auto mt-4 w-[297mm] max-w-full print:mt-0 print:w-auto">
          <div className="proposal-sheet" style={{ pageBreakBefore: "always" }}>
            <KouteiChart print pages={kPages} meta={{ customer: custName, site: koutei.site, orderNumber: order?.number, staff: koutei.staffName, remarks: koutei.state.remarks, company: ds.companyName.replace(/^株式会社\s*/, "株式会社　") }} />
          </div>
        </div>
      )}
      <div className="mx-auto mt-4 w-[210mm] max-w-full space-y-4 print:mt-0 print:w-auto print:space-y-0">
        {docPages.flatMap(({ d, pages }) =>
          Array.from({ length: pages }, (_, i) => (
            <section key={`${d.id}_${i}`} className="proposal-sheet bg-white p-[8mm] shadow print:shadow-none" style={{ pageBreakBefore: "always" }}>
              <div className="mb-2 flex items-baseline justify-between text-[11px] text-ink-2">
                <span className="font-semibold text-ink">{DOC_KIND_LABEL[d.kind]}{d.maker || d.partNo ? ` · ${[d.maker, d.partNo].filter(Boolean).join(" ")}` : ""}</span>
                <span>{d.url ? `出典: ${(() => { try { return new URL(d.pageUrl ?? d.url).hostname; } catch { return ""; } })()}` : ""}</span>
              </div>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={d.contentType === "application/pdf" ? `/api/attachments/${d.attachmentId}/page?p=${i + 1}` : `/api/attachments/${d.attachmentId}`} alt={d.title} className="mx-auto block max-h-[260mm] max-w-full object-contain" />
            </section>
          )),
        )}
        {docPages.some((x) => x.pages === 0) && <p className="bg-white p-2 text-xs text-warn print:hidden">ページを表示できない PDF があります (資料の一覧から開いて印刷してください)。</p>}
      </div>
    </div>
  );
}
