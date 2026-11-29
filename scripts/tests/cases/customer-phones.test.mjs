// 実行: node scripts/tests/cases/customer-phones.test.mjs (npm run test:cases に含む)
// 備考に書かれた電話番号も電話番号の照合・検索に使う (お客様のご要望 2026-11-29「■1」: コンパスから移行した顧客の携帯は備考にある)
import { imp, ok, eq, section, summary } from "../hr/harness.mjs";

const CC = await imp("lib/customer-contacts.ts");
const D = await imp("lib/duplicates.ts");

section("備考の電話番号");
eq(CC.notesPhones("【販売管理ソフト】携帯: 080-1234-5678 / 得意先コード: 6053"), ["080-1234-5678"], "携帯の番号 (得意先コードは番号ではない)");
eq(CC.notesPhones("【販売管理ソフト】FAX: 096-111-2222 / 携帯: 090-3333-4444"), ["090-3333-4444"], "FAX の番号は電話にしない");
eq(CC.notesPhones("娘さん 090(5555)6666 日中は不在\n自宅 0968-12-3456"), ["090(5555)6666", "0968-12-3456"], "括弧・改行・固定電話");
eq(CC.notesPhones("見積 12,345円・2025-12-01 訪問"), [], "金額・日付は番号ではない");

section("照合・検索に使う");
const c = { phone: "096-000-1111", contacts: [], notes: "【販売管理ソフト】携帯: 080-1234-5678 / 得意先コード: 6053" };
ok(CC.customerHasPhone(c, "08012345678") && CC.customerHasPhone(c, "0960001111"), "備考の携帯でも主の電話でも当たる");
ok(CC.customerPhoneIncludes(c, "5678") && !CC.customerPhoneIncludes(c, "6053"), "一覧の検索 (番号の一部) も備考の番号で当たる・得意先コードは当たらない");
ok(CC.customerPhonesText(c).includes("備考 080-1234-5678"), "検索・AI に渡す文字に備考の番号");
eq(CC.customerPhoneDigits({ phone: "080-1234-5678", notes: "携帯: 080-1234-5678" }), ["08012345678"], "同じ番号は 1 つ");

section("重複の確認 (新しいお客様の登録)");
const db = { customers: [{ id: "c1", code: "T-1", name: "架空 一郎", kana: "", phone: "096-000-1111", contacts: [], address: "熊本県テスト市1-1", storeId: "koshi", type: "individual", tags: [], notes: "【販売管理ソフト】携帯: 080-1234-5678", createdAt: "", updatedAt: "" }] };
const r = D.findDuplicateCustomers(db, { name: "架空 次郎", phone: "080-1234-5678", address: "" });
ok([...r.high, ...r.check].some((x) => x.customer?.id === "c1" || x.id === "c1"), "備考の携帯が同じお客様を重複の候補に出す");

summary();
