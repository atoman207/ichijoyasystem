/**
 * お客様のご連絡 2026-12-22 (■4 段階ごとのポスティング / ■5 納品予定の重複 / ■6 後日納品の請求確認)
 *   node scripts/tests/schedule/requests-1222.test.mjs   (npm run test:schedule)
 * データはすべて架空
 */
import { imp, ok, eq, section, summary } from "./harness.mjs";

const DUP = await imp("lib/delivery-dup.ts");
const LATE = await imp("lib/later-delivery.ts");
const POST = await imp("lib/posting-stages.ts");
const WORK = await imp("lib/schedule-work.ts");
const IO = await imp("lib/internal-order-store.ts");
const PERM = await imp("lib/auth/permissions.ts");
const LIST = await imp("lib/inquiry-list-store.ts");

section("■5 同じ品目の納品予定が違う日にある");
{
  const sameDay = [
    { item: "tatami_omote", label: "畳 表替え 6畳", deliveryDate: "2026-12-22" },
    { item: "fusuma", label: "襖 4枚", deliveryDate: "2026-12-25" },
  ];
  eq(DUP.duplicateDeliveries(sameDay), [], "畳は本日・襖は後日なら重複ではない");
  const dup = DUP.duplicateDeliveries([
    { item: "fusuma", label: "襖 4枚", deliveryDate: "2026-12-22" },
    { item: "fusuma", label: "襖 4枚", deliveryDate: "2026-12-25" },
  ]);
  eq(dup.length, 1, "同じ品目の納品が 2 日にある");
  eq(dup[0].dates, ["2026-12-22", "2026-12-25"], "重複した日");
  ok(DUP.duplicateDeliveryMessage(dup)?.includes("納品予定が重複していますが、間違いありませんか？"), "確認の文");
  const split = DUP.duplicateDeliveries([
    { item: "fusuma", label: "襖 4枚", deliveryDate: "2026-12-22" },
    { item: "fusuma", label: "襖 (2回目)", deliveryDate: "2026-12-25" },
  ]);
  eq(split, [], "分けて納品 (2回目) は重複にしない");
}

section("■5 納品の予定に、その予定にない品目の仕事内容を出さない");
{
  const db = {
    orders: [
      {
        id: "o_dup",
        quoteId: "q_dup",
        handovers: [
          { id: "hv_t", item: "tatami_omote", label: "畳 表替え 6畳", pickupDate: "2026-12-22", deliveryDate: "2026-12-22" },
          { id: "hv_f", item: "fusuma", label: "襖 4枚", pickupDate: "2026-12-22", deliveryDate: "2026-12-25" },
        ],
      },
    ],
    quotes: [{ id: "q_dup", items: [{ name: "畳表替え", spec: "やすらぎ", qty: 6, unit: "畳" }, { name: "襖張替", qty: 4, unit: "枚" }] }],
    products: [],
    jobSpecs: [],
  };
  const today = { id: "ev_d1", kind: "delivery", orderId: "o_dup", source: "order", sourceRef: "handover:delivery:hv_t", work: "タ6 フ4 プレミアム", title: "納品 (畳 表替え 6畳)", date: "2026-12-22", memo: "" };
  const later = { id: "ev_d2", kind: "delivery", orderId: "o_dup", source: "order", sourceRef: "handover:delivery:hv_f", title: "納品 (襖 4枚)", date: "2026-12-25", memo: "" };
  eq(WORK.workNoteForEvent(db, today), undefined, "本日の納品に残った「タ6 フ4」は出さない");
  const counts = WORK.scheduleWork(db, [today, later]);
  eq(counts.get("ev_d1")?.tatami, 6, "本日の納品の枚数は畳だけ");
  eq(counts.get("ev_d1")?.fusuma ?? 0, 0, "本日の納品に襖を数えない");
  eq(counts.get("ev_d2")?.fusuma, 4, "後日の納品は襖 4");
}

section("■6 後日の納品が残っている請求書の発行");
{
  const o = { status: "in_progress", handovers: [{ item: "tatami_omote", label: "畳", deliveryDate: "2026-12-22" }, { item: "fusuma", label: "襖 4枚", deliveryDate: "2026-12-25" }] };
  const later = LATE.laterDeliveries(o, "2026-12-22");
  eq(later.map((x) => x.date), ["2026-12-25"], "発行日より後の納品");
  ok(LATE.laterDeliveryMessage(later)?.includes("後日納品予定がありますが、本日請求書を発行しますか？"), "確認の文");
  ok(LATE.laterDeliveryBlock(o, "2026-12-22", undefined), "はい がなければ止める (警告)");
  eq(LATE.laterDeliveryBlock(o, "2026-12-22", "1"), undefined, "はい なら発行できる");
  eq(LATE.laterDeliveries(o, "2026-12-25"), [], "最後の納品日には出さない");
}

section("■4 見積時・引取時・納品時のポスティング");
{
  eq(POST.postingStageOfKind("survey"), "quote", "見積の訪問は見積時");
  eq(POST.postingStageOfKind("pickup"), "pickup", "引取は引取時");
  eq(POST.postingStageOfKind("delivery"), "delivery", "納品は納品時");
  const quote = { status: "done", entries: [{ userId: "u1", count: 1 }], updatedAt: "2026-12-22T10:00:00.000Z", updatedBy: "u1" };
  const pickup = { status: "done", entries: [{ userId: "u1", count: 20 }], updatedAt: "2026-12-22T15:00:00.000Z", updatedBy: "u1" };
  const agg = POST.aggregatePosting({ quote, pickup });
  eq(agg?.entries, [{ userId: "u1", count: 21 }], "段階の枚数を合計する");
  const delivery = { status: "done", entries: [{ userId: "u1", count: 10 }], updatedAt: "2026-12-22T18:00:00.000Z", updatedBy: "u1" };
  eq(POST.aggregatePosting({ quote, pickup, delivery })?.entries, [{ userId: "u1", count: 31 }], "納品時を足しても見積時・引取時の枚数は残る");
  eq(POST.postingStageTarget({ quote: { id: "q1", deleted: undefined } })?.type, "quote", "受注の前は見積に残す");
}

section("■1 ほかの店舗の問い合わせにも対応できる");
{
  const staff = { id: "u_s", active: true, role: "store_staff", storeId: "koshi" };
  const manager = { id: "u_m", active: true, role: "store_manager", storeId: "chuo" };
  const hq = { id: "u_h", active: true, role: "hq_staff", storeId: "hq" };
  const stores = ["koshi", "chuo", "nishi", "tamana", "hq"];
  ok(PERM.canEditCaseStore(staff, "chuo"), "店舗スタッフもほかの店舗の問い合わせ・案件を扱える");
  ok(!PERM.canAccessStore(staff, "chuo"), "予定表の店舗の登録は自店舗のまま");
  ok(LIST.inquiryListCanAllStores(staff) && LIST.inquiryListCanAllStores(manager), "店舗スタッフ・店長も一覧で全店舗を選べる");
  eq(LIST.inquiryListStoreView(staff, undefined, stores), { canAllStores: true, hqAll: false, viewAll: false, filterStore: "koshi", selectValue: "koshi" }, "店舗スタッフの初めの一覧は自店舗");
  eq(LIST.inquiryListStoreView(staff, "all", stores).viewAll, true, "店舗スタッフが全店舗を選べる");
  eq(LIST.inquiryListStoreView(staff, "nishi", stores).filterStore, "nishi", "店舗スタッフがほかの店舗だけを見られる");
  eq(LIST.inquiryListStoreView(manager, undefined, stores).filterStore, "chuo", "店長の初めの一覧も自店舗");
  eq(LIST.inquiryListStoreView(hq, undefined, stores), { canAllStores: true, hqAll: true, viewAll: true, filterStore: "", selectValue: "all" }, "本部は初めから全店舗");
  eq(LIST.inquiryListStoreView(staff, "unknown", stores).filterStore, "koshi", "知らない店舗は自店舗に戻す");
  ok(LIST.inquiryListSearchAll(staff, "090"), "名前・電話の検索は全店舗");
  ok(!LIST.inquiryListSearchAll(staff, "  "), "空の検索では店舗の絞り込みのまま");
  eq(LIST.inquiriesListHref({ store: "all" }, { flow: "overdue" }), "/inquiries?store=all&flow=overdue", "タブを切り替えても全店舗の選択を残す");
}

section("■2 内部受注にする / しない");
{
  eq(IO.parseInternalOrderChoice("1"), true, "内部受注にする");
  eq(IO.parseInternalOrderChoice("0"), false, "内部受注にしない");
  eq(IO.parseInternalOrderChoice(undefined), false, "選んでいないときは内部受注にしない");
}
