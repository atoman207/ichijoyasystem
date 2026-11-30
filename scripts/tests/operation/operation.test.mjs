// 本番運用の決まり (2026-12-01 ユーザーの指示「テストと書かれたひな形・通知をなくす」)
// 1. 画面・通知に出る文に、試験期間・練習・テスト用・デモの言葉がない (開発用のサンプルデータだけで出る文は除く)
// 2. 本番のデータベースでは、見本の読み取り (サンプルの値) を決して作らない
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const ts = createRequire(import.meta.url)("typescript");
let pass = 0;
const fails = [];
const ok = (c, m) => (c ? pass++ : fails.push(m));

const BAD = /テスト|試験期間|練習|デモシステム|サンプルモード|サンプルデータの初期化|本番運用の準備|開発担当|npm run|Vercel の|デモ用・確認用|お客様の(ご要望|決定|ご指示) ?20\d\d/;
// 画面に出ない・本番では出ない文: 引き継ぎの道具 (scripts が使う)・サンプルデータの作成・開発担当だけが使う API・サーバーの記録
const SKIP = /^(lib\/carryover\.ts|lib\/db\/(seed|store|supabase|schema)\.ts|instrumentation\.ts|lib\/ai\/ocr\.ts|app\/api\/cron\/)/;
const ALLOW = [
  ["app/(app)/settings/page.tsx", "サンプルデータの初期化"], // BACKEND === "json" だけ
];
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.tsx?$/.test(e.name)) files.push(p);
  }
})(path.join(root, "src"));
const found = [];
for (const f of files) {
  const rel = path.relative(path.join(root, "src"), f);
  if (SKIP.test(rel)) continue;
  const sf = ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  (function visit(n) {
    const text = ts.isStringLiteralLike(n) || ts.isJsxText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n) ? n.text : undefined;
    if (text && BAD.test(text) && !ALLOW.some(([p, t]) => p === rel && text.includes(t))) found.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${text.trim().slice(0, 60)}`);
    ts.forEachChild(n, visit);
  })(sf);
}
ok(found.length === 0, `画面の文に試験・開発の言葉がある:\n    ${found.join("\n    ")}`);
ok(!fs.existsSync(path.join(root, "src/app/(app)/data/carryover")), "試験期間の「本番への引き継ぎ」の画面がない");

// 2. 本番 (Supabase) のつもりで読み込む (接続はしない): AI のキーがあってもなくても、見本の値を作らない
for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DATA_BACKEND"]) delete process.env[k];
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.invalid";
process.env.SUPABASE_SECRET_KEY = "sb_secret_not_a_real_key";
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") }, moduleCache: false });
const store = await jiti.import(path.join(root, "src/lib/db/store.ts"));
const { sampleAllowed } = await jiti.import(path.join(root, "src/lib/ai/sample.ts"));
const { extractDocument } = await jiti.import(path.join(root, "src/lib/ai/ocr.ts"));
ok(store.BACKEND === "supabase", "本番のデータベースの設定で読み込んでいる");
ok(sampleAllowed() === false, "AI のキーがなくても、本番では見本の読み取りを使えない");
for (const kind of ["handwritten_quote", "receipt", "supplier_invoice", "construction_doc", "reception"]) {
  const noAi = await extractDocument({ kind, fileName: "a.jpg", mimeType: "image/jpeg", base64: "AAAA", products: [], storeId: "koshi" });
  const noFile = await extractDocument({ kind, fileName: "a.jpg", mimeType: "image/jpeg", products: [], storeId: "koshi" });
  ok(noAi.provider === "error" && noFile.provider === "error", `${kind}: AI なし・写真なしはエラーになり、見本の値を返さない (${noAi.provider}・${noFile.provider})`);
}
console.log(`${pass} passed, ${fails.length} failed`);
for (const f of fails) console.log("  ✗", f);
process.exit(fails.length ? 1 : 0);
