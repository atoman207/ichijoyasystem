// 実行: node scripts/tests/maps/list-marks.test.mjs (npm run test:maps に含む)
// 一覧の「住宅地図あり」の印 (src/lib/maps/list-marks.ts。お客様のご要望 2026-11-29)。データはこのファイルの中の架空の記録だけ
import path from "node:path";
import { createJiti } from "jiti";

process.env.TZ = "Asia/Tokyo";
const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") }, moduleCache: true });
const imp = (p) => jiti.import(path.join(root, "src", p));

let pass = 0;
const fails = [];
const ok = (cond, msg) => (cond ? (pass++, console.log("  ✓", msg)) : (fails.push(msg), console.log("  ✗", msg)));

const { TABLES } = await imp("lib/db/schema.ts");
const A = await imp("lib/maps/address.ts");
const L = await imp("lib/maps/list-marks.ts");

const at = "2031-01-01T00:00:00.000Z";
const db = Object.fromEntries(TABLES.map((t) => [t.collection, []]));
const HOME = "熊本県合志市須屋1234-5";
const SITE = "熊本県菊池郡菊陽町津久礼100-2";
const loc = (id, address) => ({ id, status: "active", precision: "house", addressKey: A.normalizeAddress(address).key, addressText: address, createdAt: at, updatedAt: at });
db.mapLocations = [loc("ml_home", HOME), loc("ml_site", SITE)];
db.mapDocuments = [
  { id: "md_home", status: "active", uploadedAt: "2031-02-01T00:00:00.000Z" },
  { id: "md_site", status: "active", uploadedAt: "2031-03-01T00:00:00.000Z" },
  { id: "md_old", status: "replaced", uploadedAt: "2030-03-01T00:00:00.000Z" },
];
db.mapDocumentLinks = [
  { id: "mdl1", documentId: "md_home", locationId: "ml_home" },
  { id: "mdl2", documentId: "md_site", locationId: "ml_site" },
  { id: "mdl3", documentId: "md_old", locationId: "ml_site" },
];
const cust = (id, address) => ({ id, code: id, name: `テスト ${id}`, kana: "", type: "individual", phone: "", address, storeId: "koshi", tags: [], preferredChannel: "phone", createdAt: at, updatedAt: at });
db.customers = [cust("c_home", HOME), cust("c_none", "熊本県合志市須屋9999"), cust("c_site", "熊本県合志市須屋8888")];
db.orders = [{ id: "o1", number: "O-1", customerId: "c_site", storeId: "koshi", siteAddress: SITE, status: "in_progress", total: 0, createdAt: at, updatedAt: at }];
const inq = (id, customerId, extra = {}) => ({ id, number: id, customerId, storeId: "koshi", status: "new", receivedAt: at, summary: "", createdAt: at, updatedAt: at, ...extra });

console.log("\n■ 顧客の一覧");
const m1 = L.customerMapMark(db, db.customers[0]);
ok(m1?.where === "customer" && m1.doc.id === "md_home" && m1.count === 1, "お客様の住所の地図あり");
ok(L.customerMapMark(db, db.customers[1]) === undefined, "地図がなければ印なし");
const m3 = L.customerMapMark(db, db.customers[2]);
ok(m3?.where === "site" && m3.doc.id === "md_site" && m3.count === 1, "お客様の住所になくても、受注の施工場所 (別の場所) の地図は「現場」の印 (差し替え前の版は数えない)");

console.log("\n■ 問い合わせの一覧");
ok(L.inquiryMapMark(db, inq("i1", "c_home"))?.doc.id === "md_home", "施工現場の住所がなければお客様の住所の地図");
ok(L.inquiryMapMark(db, inq("i2", "c_home", { siteAddress: SITE }))?.where === "site", "施工現場の住所の地図 (お客様の住所と別)");
ok(L.inquiryMapMark(db, inq("i3", undefined, { intake: { address: SITE } }))?.doc.id === "md_site", "お客様のない問い合わせも、聞いた住所で地図を探す");
ok(L.inquiryMapMark(db, inq("i4", "c_home", { siteAddress: "熊本県合志市須屋1234番地5" }))?.doc.id === "md_home", "書き方が違っても同じ番地ならお客様の住所の地図");
ok(L.inquiryMapMark(db, inq("i5", "c_none", { siteAddress: "合志市須屋" })) === undefined, "番地のない住所は地図を当てない");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  console.log("FAILED:\n - " + fails.join("\n - "));
  process.exitCode = 1;
}
