import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditCaseStore, canSeeAllStores, skipsApproval } from "@/lib/auth/permissions";
import { createQuote } from "@/lib/actions/quotes";
import { captureCaseQuote } from "@/lib/actions/capture";
import { customerOptions } from "@/lib/db/queries";
import { CustomerSearch } from "@/components/features/CustomerSearch";
import { customerOptionLabel } from "@/lib/duplicates";
import { addDays, toDateKey } from "@/lib/format";
import { CATEGORY_LABEL, DOCUMENT_KIND_LABEL } from "@/lib/constants";
import { matchProduct } from "@/lib/product-match";
import { documentSettings } from "@/lib/doc-settings";
import { toSiteInfo } from "@/lib/site-info";
import { matchStaff } from "@/lib/survey-link";
import { userCanCreateCustomer } from "@/lib/ops-settings";
import { mediaLabel } from "@/lib/media";
import { buildCaseMap, caseHref, caseSummary, quoteLinkForCase } from "@/lib/case-group";
import { aiEnabled } from "@/lib/ai/ocr";
import { SiteInfoFields } from "@/components/features/SiteInfo";
import type { ServiceCategory } from "@/lib/db/types";
import { QuoteEditor, type EditorItem } from "@/components/features/QuoteEditor";
import { DocTitleInput } from "@/components/features/DocTitleInput";
import { titleFromItems } from "@/lib/doc-title";
import { QuoteStartChoice } from "@/components/features/QuoteStartChoice";
import { QuoteCaseChoice } from "@/components/features/QuoteCaseChoice";
import { PlaceholderCustomerChoice, type PlaceholderCandidate } from "@/components/features/PlaceholderCustomerChoice";
import { isPlaceholderCustomer } from "@/lib/customer-link";
import { matchReception, type ReceptionFields } from "@/lib/reception";
import { CaptureUploader } from "@/components/features/CaptureUploader";
import type { TaxMode } from "@/lib/quote-calc";
import { itemCategoryProps } from "@/lib/mgmt/categories";
import { dokoChoiceInfo } from "@/lib/mgmt/costing";
import { attachmentsOf } from "@/lib/attachments";
import { staffChoiceGroups } from "@/lib/staff-choices";
import { placeTextOrEmpty } from "@/lib/maps/address";
import { caseSiteText } from "@/lib/maps/case-site";
import { StaffOptions } from "@/components/features/StaffOptions";
import { Button, Card, CardHeader, Field, Flash, FormActions, Input, LinkButton, Note, PageHeader, Select, Textarea } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { sampleAllowed } from "@/lib/ai/sample";
import { isSitePath } from "@/lib/site-path";
import { QuoteCustomerCheck } from "@/components/features/QuoteCustomerCheck";
import { customerBasicsView } from "@/lib/customer-basics-update";
import { PersonPicker } from "@/components/features/PersonPicker";
import { casePersonOf } from "@/lib/case-person";
import { activePersons, personOption } from "@/lib/customer-contacts";
import { patternText, quotePatterns, type QuotePattern } from "@/lib/quote-patterns";
import { isDocumentOriginal } from "@/lib/material-orders/print-sheet";
import { quoteAccessInfo } from "@/lib/case-access";
import { taxModeOf } from "@/lib/quote-calc";
import { caseIdOf } from "@/lib/case-group";
import { quoteHasInquiryTitle } from "@/lib/doc-title-sync";

/** 手書きの見積書の撮影から開くとき、AI の読み取り (最大 50 秒・行が足りなければ読み直し) を待つ */
export const maxDuration = 60;

/** 読み取った明細の行に何か入っているか (品名・規格・数字・要確認の印。品名が読めない行も残す = お客様のご要望 2026-11-26「■1」) */
type OcrItem = { name?: string; spec?: string; qty?: number; unit?: string; unitPrice?: number; amount?: number; productId?: string; uncertain?: boolean; pattern?: string };
const hasContent = (it: OcrItem | null | undefined): it is OcrItem =>
  Boolean(it && ((it.name ?? "").trim() || (it.spec ?? "").trim() || typeof it.qty === "number" || typeof it.unitPrice === "number" || typeof it.amount === "number" || it.uncertain === true));

export default async function NewQuotePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  /** 見積の登録 (確定) は誰でも承認不要 (permissions.ts の skipsApproval・NO_APPROVAL_TYPES) */
  const own = skipsApproval(user, "quote");
  const db = getDb();
  const allStores = canSeeAllStores(user);
  // 案件 (お客様のご要望 2026-11-26「■4」) から作るとき: 問い合わせのある案件はその問い合わせ、ない案件 (見積・受注から始まった案件) は案件の ID でつなぐ
  const caseMap = sp.caseId ? buildCaseMap(db) : undefined;
  const caseRoot = sp.caseId ? caseMap!.caseOf(sp.caseId) : undefined;
  const caseLink = caseRoot ? quoteLinkForCase(db, caseRoot, caseMap) : undefined;
  const inquiry = db.inquiries.find((i) => i.id === (sp.inquiryId || caseLink?.inquiryId) && !i.deleted);
  const doc = db.documents.find((d) => d.id === sp.documentId);
  // 既存の見積を複製して新しい見積を作る (お客様のご要望 2026-12-11「■11」): 複製元の見積の内容 (お客様・案件・明細・金額・施工内容など) を初期値にする。
  // 保存すると新しい番号の見積として登録し、複製元の見積は変えない (この画面では複製元を読むだけ)。見られない見積・削除した見積は複製しない
  const copyRaw = sp.copyFrom && !doc ? db.quotes.find((x) => x.id === sp.copyFrom && !x.deleted) : undefined;
  const copySrc = copyRaw && quoteAccessInfo(db, user, copyRaw).access !== "none" ? copyRaw : undefined;
  const category = (sp.category ?? inquiry?.category ?? copySrc?.category ?? "tatami") as ServiceCategory;
  const customerId = sp.customerId ?? inquiry?.customerId ?? caseLink?.customerId ?? copySrc?.customerId ?? "";
  const customer = db.customers.find((c) => c.id === customerId);
  // 問い合わせ・案件の店舗 (入力し直さない。全店舗のロールは変えられる)
  const contextStore = inquiry?.storeId ?? (caseLink?.storeId || undefined);
  // 見積を作れるお客様: 全社員が全店舗のお客様 (permissions.ts の canEditCaseStore。お客様の決定 2026-12-01「顧客検索・登録・変更に関する権限」。
  // 以前は店舗スタッフは自店舗のお客様だけで、ほかの店舗で登録したお客様が選べず見積を作れなかった)
  const choices = customerOptions(db.customers.filter((c) => canEditCaseStore(user, c.storeId)), sp.cq, customerId);
  const customers = choices.options;

  // 取込書類 (手書き見積・図面・施工資料・契約書) の読取結果を初期値にする。品名は商品マスタに対応づけ、単価がなければマスタの単価。
  // 品名が読めなかった行も、数字・規格・要確認の印があれば残す (品名を入力してもらう。行を省くと見積書と順番・合計が合わなくなる)
  const ex = (doc?.extracted ?? {}) as Record<string, unknown>;
  let initialItems: EditorItem[] | undefined;
  let docCategory: ServiceCategory | undefined;
  // 1 枚に 2 パターン以上の見積が書かれている手書き見積書: パターンごとに別の見積として作る (お客様のご要望 2026-12-09「⑤」。src/lib/quote-patterns.ts)。
  // ?pattern=<番号> でそのパターン、all で 1 つにまとめる、指定がなければまだ見積にしていない最初のパターン
  const sheetRows = doc && Array.isArray(ex.items) ? (ex.items as (OcrItem | null)[]).filter(hasContent) : [];
  const split = doc?.kind === "handwritten_quote" && sheetRows.length ? quotePatterns(sheetRows, { written: [ex.subtotal, ex.total, ex.totalTaxIncluded].map((v) => (typeof v === "number" ? v : undefined)) }) : { patterns: [] as QuotePattern[], auto: false };
  const patternDone = new Map<number, { id: string; number: string }>();
  for (const [k, qid] of Object.entries((ex._patternQuotes ?? {}) as Record<string, string>)) {
    const q = db.quotes.find((x) => x.id === qid && !x.deleted);
    if (q) patternDone.set(Number(k), { id: q.id, number: q.number });
  }
  const pattern: QuotePattern | undefined =
    split.patterns.length && sp.pattern !== "all" ? (split.patterns.find((p) => String(p.no) === sp.pattern) ?? split.patterns.find((p) => !patternDone.has(p.no)) ?? split.patterns[0]) : undefined;
  if (doc && sheetRows.length) {
    const rows = pattern ? pattern.indexes.map((i) => sheetRows[i]) : sheetRows;
    initialItems = rows.map((it, i) => {
      const name = (it.name ?? "").trim();
      const p = (it.productId ? db.products.find((x) => x.id === it.productId) : undefined) ?? (name ? matchProduct(db.products, `${name} ${it.spec ?? ""}`) : undefined);
      const qty = typeof it.qty === "number" && it.qty > 0 ? it.qty : 1;
      const unitPrice = typeof it.unitPrice === "number" ? it.unitPrice : typeof it.amount === "number" ? Math.round(it.amount / qty) : (p?.unitPrice ?? 0);
      docCategory ??= p?.category;
      return { id: `ocr_${i}`, productId: p?.id, name, spec: it.spec || (p ? [p.grade, p.sizeLabel].filter(Boolean).join(" / ") || undefined : undefined), qty, unit: it.unit || p?.unit || "式", unitPrice, amount: Math.round(qty * unitPrice), uncertain: it.uncertain === true || !name };
    });
    if (!initialItems.length) initialItems = undefined;
  }
  if (copySrc) initialItems = copySrc.items.map((it) => ({ ...it }));
  // 読み取った住所が印・記号だけ (住所の欄の丸印「㋜」など) なら住所として使わない (maps/address.ts の isPlaceText。2026-11-27)
  const exText = (k: string) => {
    const v = typeof ex[k] === "string" ? (ex[k] as string).trim() : "";
    return k === "siteAddress" ? placeTextOrEmpty(v) : v;
  };
  const docTitle = exText("title") || (doc ? `${exText("customerName") || exText("siteName") || "お客様"} ${DOCUMENT_KIND_LABEL[doc.kind].replace(/ \(.*\)$/, "")}より` : "");
  // 件名の初期値は問い合わせの言葉ではなく見積の内容 (お客様のご要望 2026-11-30): 見積書に書かれた件名 → 読み取った明細から (src/lib/doc-title.ts)。
  // 手入力の見積は明細を入れるたびに件名を作る (DocTitleInput の follow。書き換えたらそのまま)
  // パターンごとに作るときは、用紙の件名ではなくそのパターンの明細から
  const ocrTitle = pattern ? "" : exText("title");
  // 複製: 件名は複製元のまま (問い合わせの言葉の件名・明細から作った件名のままなら、明細に合わせて作り直す = 見積の編集と同じ)
  const copyTitleFollows = copySrc ? quoteHasInquiryTitle(db, copySrc) || (Boolean(copySrc.title) && copySrc.title === titleFromItems(copySrc.items)) : false;
  const defaultTitle = copySrc ? (quoteHasInquiryTitle(db, copySrc) ? titleFromItems(copySrc.items) || copySrc.title : copySrc.title) : ocrTitle || titleFromItems(initialItems) || (doc && !initialItems?.length ? docTitle : "");
  const roomsText = Array.isArray(ex.rooms) ? (ex.rooms as { name?: string; size?: string; tatamiCount?: number }[]).map((r) => [r.name, r.size ?? (r.tatamiCount ? `${r.tatamiCount}畳` : "")].filter(Boolean).join(" ")).filter(Boolean).join("、") : "";
  const defaultWork = copySrc ? (copySrc.workDetails ?? "") : [exText("instructions"), roomsText ? `部屋: ${roomsText}` : "", exText("siteAddress") ? `現場: ${exText("siteAddress")}` : ""].filter(Boolean).join("\n");
  const settings = documentSettings(db);
  // 手書き見積書: 担当者・税込・現場情報 (備考欄以下)・お渡し済み
  const handwritten = doc?.kind === "handwritten_quote";
  const copyEstimator = copySrc ? (copySrc.estimatorId ?? copySrc.createdBy) : undefined;
  const estimatorDefault = (copyEstimator && db.users.some((u) => u.id === copyEstimator && u.active) ? copyEstimator : undefined) ?? matchStaff(db.users, exText("staffName"), customer?.storeId ?? user.storeId)[0] ?? user.id;
  // 見積は内税 (税込) が標準 (お客様のご要望 2026-11-24「①」)。読み取った見積書が「税抜」のときだけ外税
  const taxModeDefault: TaxMode = copySrc ? taxModeOf(copySrc) : ex.taxMode === "税抜" || (ex.taxMode !== "税込" && ex.taxIncluded === false) ? "excluded" : "included";
  // 複製するときは、複製元の引取・納品の日時 (手書きの日時) は写さない (受注にするときの日程の案に、前の工事の日が出ないように)
  const copySite = copySrc?.siteInfo ? { ...copySrc.siteInfo, pickupAt: undefined, deliveryAt: undefined, updatedBy: undefined, updatedAt: undefined } : undefined;
  const siteDefaults = copySrc ? copySite : doc ? toSiteInfo({ ...ex, remarks: ex.note }) : undefined;
  const canRegisterCustomer = userCanCreateCustomer(db, user);
  // 見積担当の選択肢: 施工店舗 (案件の店舗) の社員 → 本部 → ほかの店舗 + なし (お客様のご要望 2026-11-27「■2」)
  const quoteStore = contextStore ?? copySrc?.storeId ?? customer?.storeId ?? user.storeId;
  const docCategoryValue = sp.category ? category : (docCategory ?? category);
  // ほかの画面 (予定表の小さな画面・案件の画面) から開いたとき: 保存のあとその画面に戻る (お客様のご要望 2026-11-25「②」)
  const returnTo = isSitePath(sp.returnTo) ? sp.returnTo : undefined;
  // 元の写真 (同じ用紙の別パターンを作るときは、先に作ったパターンの見積に付け替わっている)
  const sameSheetQuotes = new Set(doc ? db.quotes.filter((q) => q.documentId === doc.id).map((q) => q.id) : []);
  const original = doc ? (attachmentsOf(db, "document", doc.id)[0] ?? db.attachments.find((a) => a.parentType === "quote" && sameSheetQuotes.has(a.parentId) && isDocumentOriginal(a) && !a.derivedFrom)) : undefined;
  const warnings = Array.isArray(ex._warnings) ? (ex._warnings as string[]).slice(0, 6) : [];

  // 予定表 (スプレッドシート) から取り込んだ案件の仮のお客様 (「予定表から登録」): 読み取ったお客様の情報で、既存のお客様に紐付けるか新しいお客様として登録する
  // (お客様のご要望 2026-11-26。候補は 住所 → 電話番号 → お名前 の順。src/lib/placeholder-customer.ts)
  const placeholder = customer && isPlaceholderCustomer(customer) ? customer : undefined;
  let placeholderCandidates: PlaceholderCandidate[] = [];
  let placeholderSuggested: string | undefined;
  const placeholderRead = { name: exText("customerName"), kana: exText("furigana"), phone: exText("phone"), address: exText("siteAddress") };
  if (placeholder && (placeholderRead.name || placeholderRead.phone || placeholderRead.address)) {
    const fields: ReceptionFields = { callType: "", callTypeReason: "", customerName: placeholderRead.name, kana: placeholderRead.kana, phone: placeholderRead.phone, otherPhone: "", email: "", postalCode: "", address: placeholderRead.address, category: "", summary: "", detail: "", desiredDate: "", urgency: "", callback: "", mediaText: "", storeHint: "", staffName: "", receivedAt: "", caseHint: "", companyName: "", memoText: "", uncertainFields: [], siteAddress: "", appointments: [] };
    const m = matchReception(db, user, fields);
    const storeName = new Map(db.stores.map((s) => [s.id, s.shortName || s.name]));
    placeholderCandidates = m.customers
      .filter((c) => c.customer.id !== placeholder.id && !isPlaceholderCustomer(c.customer))
      .slice(0, 12)
      .map(({ customer: c, level, reason }) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        kana: c.kana,
        phone: [c.phone, ...(c.contacts ?? []).map((x) => x.phone)].filter(Boolean).slice(0, 2).join(" / "),
        address: c.address || (c.area ? `地区 ${c.area}` : ""),
        storeName: storeName.get(c.storeId) ?? c.storeId,
        corporate: c.type === "corporate",
        placeholder: false,
        open: 0,
        level,
        reason,
      }));
    const sug = m.suggestion.customerId;
    placeholderSuggested = sug && placeholderCandidates.some((c) => c.id === sug) ? sug : undefined;
  }

  /** この画面の場所 (案件・お客様・戻り先を付けたまま。読み取りの前に断られたとき・顧客の登録のあとに戻る) */
  const here = (extra: Record<string, string | undefined> = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ customerId: sp.customerId, inquiryId: sp.inquiryId, caseId: caseRoot ? sp.caseId : undefined, category: sp.category, copyFrom: copySrc?.id, returnTo, ...extra })) if (v) q.set(k, v);
    const s = q.toString();
    return s ? `/quotes/new?${s}` : "/quotes/new";
  };
  const newCustomerHref = `/customers/new?${new URLSearchParams({ ...(exText("customerName") ? { name: exText("customerName") } : {}), ...(exText("furigana") ? { kana: exText("furigana") } : {}), ...(exText("phone") ? { phone: exText("phone") } : {}), ...(exText("siteAddress") ? { address: exText("siteAddress") } : {}), returnTo: here({ documentId: doc?.id }) })}`;
  const back = returnTo
    ? { href: returnTo, label: returnTo.startsWith("/schedule") ? "予定表に戻る" : "元の画面に戻る" }
    : copySrc
      ? { href: `/quotes/${copySrc.id}`, label: "複製元の見積に戻る" }
      : inquiry
      ? { href: `/inquiries/${inquiry.id}`, label: "問い合わせに戻る" }
      : caseRoot
        ? { href: caseHref(caseRoot), label: "案件に戻る" }
        : { href: "/quotes", label: "見積一覧" };
  const contextStoreName = contextStore ? db.stores.find((s) => s.id === contextStore)?.name : undefined;
  const caseNumber = caseRoot && !inquiry ? (caseSummary(db, caseRoot, toDateKey(new Date()), caseMap)?.number ?? caseRoot) : undefined;

  const form = (
    <Card>
      {choices.searchable && (
        <CustomerSearch total={choices.total} q={sp.cq} shown={customers.filter((c) => c.id !== customerId).length} keep={{ customerId: sp.customerId, inquiryId: sp.inquiryId, caseId: caseRoot ? sp.caseId : undefined, documentId: sp.documentId, category: sp.category, copyFrom: copySrc?.id, returnTo: sp.returnTo }} />
      )}
      <form action={createQuote} className="space-y-5">
        {/* Enter キーでは保存・確定しない (ボタンを押したときだけ。お客様のご要望 2026-11-30) */}
        <NoEnterSubmit />
        {inquiry && <input type="hidden" name="inquiryId" value={inquiry.id} />}
        {caseRoot && <input type="hidden" name="caseId" value={caseRoot} />}
        {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
        {copySrc && <input type="hidden" name="copyFrom" value={copySrc.id} />}
        {doc && <><input type="hidden" name="documentId" value={doc.id} /><input type="hidden" name="source" value="ocr" /><input type="hidden" name="paperNo" value={exText("paperNo")} /><input type="hidden" name="quoteDate" value={exText("quoteDate")} /></>}
        {pattern && <><input type="hidden" name="pattern" value={pattern.no} /><input type="hidden" name="patternCount" value={split.patterns.length} /></>}
        {doc && !customerId && (exText("customerName") || exText("phone")) && (
          <div className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-ink">
            手書き見積書のお客様: <span className="font-medium">{exText("customerName") || "(氏名なし)"}</span>{exText("phone") ? ` · Tel ${exText("phone")}` : ""}{exText("siteAddress") ? ` · ${exText("siteAddress")}` : ""}。
            登録済みのお客様なら下で選んでください。{canRegisterCustomer ? <> 新しいお客様なら <a href={newCustomerHref} className="font-medium underline">顧客を登録</a> してから続けます (読み取った氏名・電話・住所が入ります)。</> : " 新しいお客様の登録は事務担当が行います。事務担当に依頼してください。"}
          </div>
        )}
        <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2 @4xl:grid-cols-4">
          {placeholder ? (
            <div className="@xl:col-span-2 @4xl:col-span-4">
              <PlaceholderCustomerChoice placeholder={{ id: placeholder.id, name: placeholder.name, area: placeholder.area || placeholder.address || "" }} read={placeholderRead} candidates={placeholderCandidates} suggestedId={placeholderSuggested} />
            </div>
          ) : (
            <Field label="お客様" required className="@4xl:col-span-2" hint={choices.searchable ? "上の検索 (住所・町名が確実) で候補を表示。同じ氏名・電話でも住所が違うことがあるので、住所を確かめて選んでください" : "候補の住所を確かめて選んでください (受注番号は不要です)"}>
              <Select name="customerId" defaultValue={customerId} required>
                <option value="">選択してください</option>
                {customers.map((c) => <option key={c.id} value={c.id}>{customerOptionLabel(c)}</option>)}
              </Select>
            </Field>
          )}
          <Field label="店舗" hint={contextStoreName ? `${inquiry ? "問い合わせ" : "案件"}の店舗 (${contextStoreName}) を入れています` : undefined}>
            <Select name="storeId" defaultValue={allStores ? (contextStore ?? copySrc?.storeId ?? customer?.storeId ?? "") : (contextStore ?? user.storeId)} disabled={!allStores}>
              {allStores && <option value="">お客様の担当店舗</option>}
              {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="種別">
            <Select name="category" defaultValue={docCategoryValue}>
              {(Object.keys(CATEGORY_LABEL) as ServiceCategory[]).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
            </Select>
          </Field>
          <Field label="件名" className="@4xl:col-span-3">
            <DocTitleInput defaultValue={defaultTitle} follow={copySrc ? copyTitleFollows : !ocrTitle} />
          </Field>
          <Field label="有効期限">
            <Input name="validUntil" type="date" defaultValue={addDays(toDateKey(new Date()), settings.quoteValidDays)} />
          </Field>
        </div>
        {/* お客様の情報の確認・更新 (登録内容と見積書の読み取りを比べる。別の画面に移らずに直せる。お客様のご要望 2026-12-02「■3」) */}
        {/* 先方の担当者 (法人・施設だけ。案件の担当者が決まっていれば初期値に。お客様のご要望 2026-12-03) */}
        {!placeholder && <PersonPicker initial={customer ? { customerId: customer.id, corporate: customer.type === "corporate", persons: activePersons(customer).map((p) => ({ id: p.id, label: personOption(p) })) } : undefined} defaultValue={copySrc?.customerPersonId ?? casePersonOf(db, inquiry?.id ?? caseRoot).person?.id ?? ""} />}
        {!placeholder && <QuoteCustomerCheck initial={customer ? customerBasicsView(customer) : undefined} read={placeholderRead} />}
        {/* 案件を決めずに開いたとき: どの案件の見積か (同じ案件の予定にひも付けて、受注にしたときに予定を二重にしない。お客様のご要望 2026-11-26「①」) */}
        {!inquiry && !caseRoot && <QuoteCaseChoice initialCustomerId={customer?.id} initialCustomerName={customer?.name} initialCaseId={copySrc ? caseIdOf(db, copySrc.id) : undefined} />}
        <div>
          <div className="label">明細</div>
          <QuoteEditor products={db.products} initialItems={initialItems} autoOnLoad={!copySrc} initialDiscount={copySrc ? copySrc.discount : !pattern && typeof ex.discount === "number" ? ex.discount : 0} initialTaxMode={taxModeDefault} {...itemCategoryProps(db, docCategoryValue)} doko={dokoChoiceInfo(db, toDateKey(new Date()))} />
        </div>
        <Field label="施工内容 (見積書に印字し、受注に引き継ぎます)" hint="例: 和室6畳 表替え (さくら)。家具の移動・古畳の引取を含みます">
          <Textarea name="workDetails" rows={3} defaultValue={defaultWork} />
        </Field>
        <Field label="備考 (見積書に印字)">
          <Textarea name="notes" placeholder="例: 施工は 2 日仕上げ。古畳の処分費を含みます。" defaultValue={copySrc ? copySrc.notes : exText("note")} />
        </Field>
        <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2">
          <Field label="施工場所 (お客様の住所と違うとき)" hint="例: ご実家・お子様の家など。空欄ならお客様の住所。受注・予定表・見積書に引き継ぎます">
            <Input name="siteAddress" defaultValue={copySrc ? copySrc.siteAddress : exText("siteAddress") && exText("siteAddress") !== customer?.address ? exText("siteAddress") : caseSiteText(db, inquiry?.id ?? caseRoot) || undefined} placeholder={customer?.address ? `空欄 = ${customer.address}` : "熊本県…"} />
          </Field>
          <Field label="領収書の宛名 (お客様名と違うとき)" hint="例: 株式会社○○ (会社名義の領収書)。空欄ならお客様名。受注で変更できます">
            <Input name="receiptName" defaultValue={copySrc?.receiptName} placeholder={customer?.name ? `空欄 = ${customer.name} 様` : "株式会社○○"} />
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2">
          <Field label="見積担当 (現場で見積をした社員)">
            <Select name="estimatorId" defaultValue={estimatorDefault}>
              <StaffOptions groups={staffChoiceGroups(db, quoteStore, [estimatorDefault])} />
            </Select>
          </Field>
          <label className="flex items-center gap-2 self-end pb-2 text-sm text-ink">
            <input type="checkbox" name="handedOver" defaultChecked={handwritten} className="h-4 w-4" />
            現場でお客様に見積書を渡し済み (承認後に「送付済 (手渡し)」になります)
          </label>
        </div>
        <details className="rounded-xl border border-line px-4 py-3" open={Boolean(siteDefaults)}>
          <summary className="cursor-pointer text-sm font-medium text-ink">現場情報・引継ぎ事項 (引取・納品日時、支払い方法、備考欄以下)</summary>
          <p className="mb-3 mt-1 text-[11px] text-ink-3">受注に引き継ぎ、施工担当者と共有します (受注・施工の画面と予定表のメモ)。後から見積・受注の画面で修正できます。</p>
          <SiteInfoFields value={siteDefaults} />
        </details>
        <FormActions>
          <LinkButton href={back.href} variant="secondary">キャンセル</LinkButton>
          <Button type="submit" name="intent" value="draft" variant="secondary">下書き保存</Button>
          <Button type="submit" name="intent" value="submit">{own ? "確定 (承認不要)" : "承認を申請"}</Button>
        </FormActions>
      </form>
    </Card>
  );

  // 手書きの見積書の撮影 (予定表の小さな画面と同じ読み取り = captureCaseQuote。読み取った明細を入れてこの画面を開き直す)
  const photo = (
    <Card>
      <CardHeader title="手書きの見積書を撮影して AI で読み取る" description="スマートフォン・タブレットは端末のカメラ、パソコンは Web カメラ・書画カメラで撮影するか、写真・PDF を選びます" />
      <CaptureUploader
        action={captureCaseQuote}
        defaultKind="handwritten_quote"
        fixedKind
        hideStore
        stores={[]}
        defaultStoreId={contextStore ?? customer?.storeId ?? user.storeId}
        canChooseStore={false}
        aiEnabled={aiEnabled()}
        sampleAllowed={sampleAllowed()}
        zoneFirst
        hidden={Object.fromEntries(Object.entries({ inquiryId: inquiry?.id, customerId: customerId || undefined, caseId: caseRoot, returnTo, back: here({ method: "photo" }) }).filter((e): e is [string, string] => Boolean(e[1])))}
        labels={{
          submit: "撮影した見積書を AI で読み取る",
          pending: "AI が読み取り中… (20〜60 秒)",
          sample: "サンプル画像で読み取りを試す",
          drop: "手書きの見積書を撮影するか、写真・PDF を選んでください",
          dropNote: "見積書の全体が入るように、真上から明るい所で撮影してください",
          note: "AI が品名・数量・単価・お客様・引取日時などを読み取り、この画面の見積の欄に入れて開き直します。読み取れない行も省かずに空の行 (黄色) として残すので、写真と見比べて直してから保存してください。",
        }}
      />
    </Card>
  );

  return (
    <div className="max-w-5xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title={copySrc ? "見積を複製して作成" : "見積を作成"} back={back} />
      {copySrc && (
        <p className="mb-3 rounded-xl border border-accent/30 bg-accent-soft/40 px-3 py-2 text-xs leading-relaxed text-ink" data-testid="quote-copy-note">
          見積 <span className="font-mono">{copySrc.number}</span>{copySrc.version > 1 ? ` (第${copySrc.version}版)` : ""}「{copySrc.title}」の内容を複製しています。品番・枚数など必要な箇所だけ直して保存すると、<strong>新しい番号の見積</strong>として登録します。
          複製元の見積 ({copySrc.number}) はそのまま残り、ここで直した内容は複製元に影響しません。お客様は複製元と同じお客様を選んでいます (別のお客様の見積にするときは「お客様」を選び直してください)。
        </p>
      )}
      {sp.caseId && !caseRoot && <Note tone="warn">指定された案件が見つかりません。お客様を選んで見積を作成してください。</Note>}
      {(inquiry || caseRoot) && (
        <p className="mb-3 rounded-xl border border-accent/30 bg-accent-soft/40 px-3 py-2 text-xs leading-relaxed text-ink" data-testid="quote-context">
          {inquiry ? <>問い合わせ <span className="font-mono">{inquiry.number}</span></> : <>案件 <span className="font-mono">{caseNumber}</span></>} の見積を作ります。
          {[customer ? `お客様 (${customer.name} 様)` : "", contextStoreName ? `店舗 (${contextStoreName})` : "", inquiry?.media ? `媒体 (${mediaLabel(inquiry.media)})` : ""].filter(Boolean).join("・")}
          {customer || contextStoreName ? `は${inquiry ? "問い合わせ" : "案件"}から引き継ぐので、入力し直す必要はありません (変えるときは下の欄で)。` : ""}
        </p>
      )}
      {doc && (original || warnings.length > 0) && (
        <div className="mb-3 grid grid-cols-1 gap-3 rounded-2xl border border-line bg-panel p-3 @xl:grid-cols-[10rem_minmax(0,1fr)]" data-testid="quote-doc-original">
          {original ? (
            original.kind === "photo" ? (
              <a href={`/api/attachments/${original.id}`} target="_blank" rel="noopener" className="block overflow-hidden rounded-lg border border-line bg-subtle" title="押すと元の大きさで開きます">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/api/attachments/${original.id}${original.thumbKey ? "?size=thumb" : ""}`} alt="撮影した見積書" className="max-h-56 w-full object-contain" />
              </a>
            ) : (
              <a href={`/api/attachments/${original.id}`} target="_blank" rel="noopener" className="flex h-24 items-center justify-center rounded-lg border border-line bg-subtle text-xs text-accent hover:underline">
                元の書類 (PDF) を開く
              </a>
            )
          ) : (
            <span />
          )}
          <div className="min-w-0 space-y-1 text-xs">
            <p className="font-medium text-ink">撮影した見積書「{doc.fileName}」の読み取り結果を下に入れています。写真と見比べて確かめてください。黄色の行は読み取りに自信がない行・品名が読めなかった行です。行と行の間に入れるときは各行の「上に挿入」「下に挿入」を使います。</p>
            {warnings.map((w, i) => (
              <p key={i} className="text-warn-ink">
                ⚠ {w}
              </p>
            ))}
            <a href={`/capture?doc=${doc.id}`} className="inline-flex text-accent hover:underline">
              読み取りの確認の画面で直す・読み直す
            </a>
          </div>
        </div>
      )}
      {doc && split.patterns.length > 0 && (
        <div className="mb-3 rounded-2xl border border-accent/40 bg-accent-soft/50 p-3 text-sm" data-testid="quote-patterns">
          <p className="font-semibold text-ink">この見積書には {split.patterns.length} パターンの見積が書かれています{split.auto ? " (明細の並びから判断しました)" : ""}。</p>
          <p className="mt-0.5 text-xs text-ink-2">
            パターンごとに別の見積として登録します (合計を足し合わせません)。1 つ登録すると、続けて次のパターンの画面を開きます。どのパターンも同じお客様・同じ案件の見積になり、お客様が選んだパターンを「受注にする」で受注にします。
          </p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {split.patterns.map((p) => {
              const done = patternDone.get(p.no);
              const current = pattern?.no === p.no;
              return (
                <li key={p.no}>
                  {done ? (
                    <a href={`/quotes/${done.id}`} className="inline-flex h-9 items-center gap-1 rounded-lg border border-ok/40 bg-ok-soft px-3 text-xs text-ok-ink hover:underline">
                      {patternText(p)}: 登録済み ({done.number})
                    </a>
                  ) : current ? (
                    <span className="inline-flex h-9 items-center rounded-lg bg-accent px-3 text-xs font-semibold text-white">{patternText(p)}: いま作成中</span>
                  ) : (
                    <a href={here({ documentId: doc.id, pattern: String(p.no) })} className="inline-flex h-9 items-center rounded-lg border border-line bg-panel px-3 text-xs text-accent hover:underline">
                      {patternText(p)} を作成する
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
          {patternDone.size === 0 &&
            (pattern ? (
              <a href={here({ documentId: doc.id, pattern: "all" })} className="mt-2 inline-flex text-xs text-ink-2 underline">
                1 つの見積にまとめて作成する (パターンに分けない)
              </a>
            ) : (
              <a href={here({ documentId: doc.id })} className="mt-2 inline-flex text-xs text-accent underline">
                パターンごとに分けて作成する
              </a>
            ))}
        </div>
      )}
      <Note tone="accent">
        見積の登録は承認不要です。「確定 (承認不要)」でその場で確定し、お客様へ送付できます (承認者へのお知らせはありません。登録した内容は変更履歴に残ります)。
        {doc && <> この見積は取込書類「{doc.fileName}」の読取結果を初期値にしています (品名は商品マスタに対応づけ、単価が読み取れない行はマスタの単価)。内容を確認・修正してください。</>}
      </Note>
      {customer?.tradeStopped && (
        <Note tone="warn">
          {customer.name} 様は<strong>取引停止</strong>のお客様です{customer.tradeStopNote ? ` (理由: ${customer.tradeStopNote})` : ""}。見積を作る前に店長・管理者に確認してください。
        </Note>
      )}
      <div className="mt-4">{doc || copySrc ? form : <QuoteStartChoice initial={sp.method === "photo" ? "photo" : "manual"} photo={photo} manual={form} />}</div>
    </div>
  );
}
