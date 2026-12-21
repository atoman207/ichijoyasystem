/**
 * お客様のご連絡 2026-12-21 (■3 拡大したまま番号を振る / ■4 畳表と縁を別の明細に書いた見積の枚数)
 *   node scripts/tests/schedule/requests-1221.test.mjs   (npm run test:schedule)
 * ■1 (日の表示の休み) は day-sheet.test.mjs の範囲の画面の部品、■2 は画面の動き、■5 は test:materials の curtain-sewing.test.mjs。データはすべて架空
 */
import { imp, ok, eq, section, summary } from "./harness.mjs";

const LK = await imp("lib/line-kind.ts");
const WS = await imp("lib/work-summary.ts");
const HO = await imp("lib/handover.ts");
const Z = await imp("lib/annotate-zoom.ts");
const store = await imp("lib/db/store.ts");
const WR = await imp("lib/ops-reports/work-report.ts");
const SP = await imp("lib/scheduling/spec.ts");
const MS = await imp("lib/scheduling/masters.ts");

/* ------------------------------------------------------------------ */
section("■4 畳表の明細と縁の明細: 縁の明細を枚数に数えない");
{
  const a = [
    { name: "畳表替え", spec: "やすらぎ", qty: 8, unit: "畳" },
    { name: "畳縁替え", spec: "アラベスク510", qty: 8, unit: "枚" },
  ];
  eq(WS.countsFromLines(a).tatami, 8, "畳表替え 8畳 + 畳縁替え 8枚 = 8 枚 (16 枚にしない)");
  const b = [
    { name: "畳表替え", spec: "やすらぎ", qty: 15, unit: "畳" },
    { name: "畳表替え", spec: "やすらぎ 半畳", qty: 1, unit: "畳" },
    { name: "畳表替え", spec: "ヘリ、アラ 550（居間）", qty: 8, unit: "畳" },
    { name: "畳表替え", spec: "ヘリ、アラ 570（寝室）", qty: 8, unit: "畳" },
  ];
  eq(WS.countsFromLines(b).tatami, 15.5, "品名が「畳表替え」でも仕様が縁だけの明細は縁替え (15 + 半畳 0.5 = 15.5)");
  eq(LK.lineKinds(b).map((k) => k?.kind), ["tatami", "tatami", "heri", "heri"], "明細ごとの区分");
  eq(HO.groupLines(b, "tatami").filter((g) => g.item.startsWith("tatami")).reduce((t, g) => t + g.qty, 0), 15.5, "引継ぎの品目の畳の数量も 15.5 (32 畳にしない)");
  const only = [{ name: "畳表替え", spec: "ヘリ、アラ 550", qty: 6, unit: "畳" }];
  eq(WS.countsFromLines(only).tatami, 6, "畳表の明細がほかになければ縁の仕様でも畳として数える");
  const both = [{ name: "畳表替え・縁替え", spec: "やすらぎ", qty: 6, unit: "畳" }];
  eq(WS.countsFromLines(both).tatami, 6, "「畳表替え・縁替え」の 1 行は畳");
  const nashi = [
    { name: "畳表替え", spec: "やすらぎ", qty: 4, unit: "畳" },
    { name: "畳表替え", spec: "縁無し 琉球", qty: 2, unit: "畳" },
  ];
  eq(WS.countsFromLines(nashi).tatami, 6, "「縁無し」の仕様は縁替えにしない");
}

section("■4 作業日報 (人日の枚数) も予定表と同じ数え方");
{
  const db = store.getDb();
  const admin = db.users.find((u) => u.role === "admin" && u.active);
  const now = new Date().toISOString();
  const cust = { id: "cust_r1221", code: "C-R1221", name: "架空 太郎", kana: "カクウ", type: "individual", phone: "090-0000-1221", postalCode: "", address: "熊本県合志市須屋1221", storeId: "koshi", preferredChannel: "phone", firstContactChannel: "phone", tags: [], notes: "", createdAt: now, updatedAt: now };
  const items = [
    { id: "qi1", name: "畳表替え", spec: "やすらぎ", qty: 15, unit: "畳", unitPrice: 10000, amount: 150000 },
    { id: "qi2", name: "畳表替え", spec: "やすらぎ 半畳", qty: 1, unit: "畳", unitPrice: 6000, amount: 6000 },
    { id: "qi3", name: "畳表替え", spec: "ヘリ、アラ 550（居間）", qty: 8, unit: "畳", unitPrice: 1000, amount: 8000 },
    { id: "qi4", name: "畳表替え", spec: "ヘリ、アラ 570（寝室）", qty: 8, unit: "畳", unitPrice: 1000, amount: 8000 },
  ];
  const quote = { id: "q_r1221", number: "Q-2031-1221", customerId: cust.id, storeId: "koshi", title: "畳", category: "tatami", items, subtotal: 172000, tax: 17200, total: 189200, status: "accepted", createdBy: admin.id, createdAt: now, updatedAt: now };
  const order = { id: "o_r1221", number: "OR-2031-1221", customerId: cust.id, quoteId: quote.id, storeId: "koshi", title: "畳", category: "tatami", contractDate: "2031-07-01", total: 189200, status: "confirmed", workerIds: [], siteAddress: cust.address, createdBy: admin.id, createdAt: now, updatedAt: now };
  const ev = (id, x) => ({ id, kind: "delivery", storeId: "koshi", date: "2031-07-10", assigneeIds: [], source: "manual", customerId: cust.id, orderId: order.id, createdAt: now, createdBy: admin.id, ...x });
  await store.mutate((d) => {
    d.schedule = d.schedule.filter((e) => e.date < "2031-07-01" || e.date > "2031-07-31");
    d.customers.push(cust);
    d.quotes.push(quote);
    d.orders.push(order);
    // 以前の品目の名前のまま残った件名 (32畳) と、予定表で直した枚数
    d.schedule.push(ev("ev_r1221a", { title: "架空 様 納品 (畳 表替え 32畳)" }));
    d.schedule.push(ev("ev_r1221b", { date: "2031-07-12", title: "架空 様 納品 (畳 表替え 32畳)", work: "タ15半" }));
  });
  const r = WR.buildWorkReport(store.getDb(), "koshi", "2031-07");
  const lines = r.days.flatMap((d) => [...d.pickups, ...d.deliveries]);
  const line = (id) => lines.find((l) => l.eventId === id);
  eq(line("ev_r1221a")?.units.tatamiOmote, 15.5, "見積の明細から 15.5 枚 (件名の 32 畳を使わない)");
  eq(line("ev_r1221b")?.units.tatamiOmote, 15.5, "予定表で直した枚数「タ15半」を使う");
  const jobs = SP.itemsFromQuote(MS.loadMasters(store.getDb()), store.getDb(), quote);
  ok(jobs.reduce((t, j) => t + j.qty, 0) <= 16, `作業時間の見積もりも縁の明細を数えない (${jobs.reduce((t, j) => t + j.qty, 0)})`);
}

/* ------------------------------------------------------------------ */
section("■3 拡大したまま番号を振る: 拡大・位置の計算");
{
  const fit = Z.fitSize({ w: 4000, h: 3000 }, { w: 800, h: 600 });
  eq(fit, { w: 800, h: 600 }, "画面に収める大きさ");
  eq(Z.clampZoom(10), Z.ZOOM_MAX, "拡大の上限");
  eq(Z.clampZoom(0.2), Z.ZOOM_MIN, "縮小は画面に収まる大きさまで");
  const box = { w: 816, h: 612 };
  const lay = Z.zoomLayout(fit, box, 2);
  eq([lay.w, lay.h], [1600, 1200], "2 倍の大きさ");
  // 指の位置 (画面の中央) の点が拡大のあとも同じ位置に来る
  const a = Z.anchorAt(fit, box, 1, { left: 0, top: 0 }, 408, 306);
  const s = Z.scrollFor(fit, box, 2, a, 408, 306);
  const lay2 = Z.zoomLayout(fit, box, 2);
  const px = lay2.offX + a.fx * lay2.w - s.left;
  const py = lay2.offY + a.fy * lay2.h - s.top;
  ok(Math.abs(px - 408) < 1 && Math.abs(py - 306) < 1, `拡大の中心が動かない (${px.toFixed(1)}, ${py.toFixed(1)})`);
}

summary();
