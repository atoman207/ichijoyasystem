/**
 * バックアップのダウンロード (日付を選んでデータベース一式) のテスト
 *   node scripts/tests/backup/backup.test.mjs   (npm run test:backup)
 * - 本物のバックアップ (/var/backups/ichijoya) は読まない: 一時フォルダーに偽のバックアップを作り BACKUP_DIR で指す
 * 1. ファイル名 → 実行 → 日付 (backup-sets.ts): 自動・手動・業務データのない実行・いちばん新しい実行を選ぶ・近い日付
 * 2. ダウンロードの記録 (変更履歴から): 新しい順・以前のダウンロード (データベース・添付ファイル一式) も・ほかの記録は入れない
 * 3. ZIP (zip-stream.ts): unzip -t と Python の zipfile で開ける・中身が同じ・圧縮する / しない・途中で止めても開いたファイルを閉じる
 * 4. backup.ts: 日付・日時の印から実行を探す (一覧にないもの・../ は断る)・ZIP の中身と README (SHA-256)
 * 5. 画面とダウンロードの入口: 日付を選んだらすぐ始める・打っているあいだは待つ・記録・使い方
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-backup-test-"));
process.env.BACKUP_DIR = path.join(tmp, "backups");
process.env.BACKUP_STATUS_FILE = path.join(tmp, "status", "backup-status.json");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src"), "server-only": path.join(root, "scripts/tests/maps/empty.cjs") }, interopDefault: true, moduleCache: false });
const S = await jiti.import(path.join(root, "src/lib/backup-sets.ts"));
const Z = await jiti.import(path.join(root, "src/lib/zip-stream.ts"));
const B = await jiti.import(path.join(root, "src/lib/backup.ts"));

let pass = 0;
const fails = [];
const ok = (c, m) => (c ? pass++ : (fails.push(m), console.log("  ✗", m)));
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);

// ---------------------------------------------------------------
console.log("1. ファイル名 → 実行 → 日付");
const f = (name, bytes = 100) => ({ name, bytes });
const runs = S.groupBackupRuns({
  db: [
    f("ichijoya-20261211-033001.dump", 1000),
    f("ichijoya-20261210-033001.dump"),
    f("ichijoya-20261210-181122-manual.dump"),
    f("ichijoya-20261130-085300-before-supabase-move-manual.dump"),
    f("ichijoya-20261203-191654.dump"),
    f("ichijoya-20261299-033001.dump"), // ない日付
    f("../ichijoya-20261211-033001.dump"),
    f("ichijoya-20261211-033001.dump.part"),
  ],
  chatbot: [
    f("chatbot-20261211-033001.sqlite", 200),
    f("chat-20261211-033001.sqlite", 30),
    f("materials-20261211-033001.sqlite", 4000),
    f("push-20261211-033001.sqlite", 16),
    f("push-vapid.json"),
    f("chatbot-20261210-181122.sqlite"),
    f("chat-20261209-033001.sqlite"), // 業務データのない実行 (失敗した日)
    f("push-20261209-033001.sqlite"),
    f("testweek-20261209-033001.tar.gz"),
  ],
});
eq(runs.map((r) => r.stamp), ["20261211-033001", "20261210-181122", "20261210-033001", "20261209-033001", "20261203-191654", "20261130-085300"], "実行は新しい順・正しい名前だけ");
const r11 = runs[0];
eq(r11.parts.map((p) => p.kind), ["db", "chatbot", "chat", "materials", "push"], "業務データが先・同じ日時のファイルを 1 つの実行に");
eq([r11.date, r11.time, r11.at, r11.manual, r11.complete, r11.bytes], ["2026-12-11", "03:30", "2026-12-11T03:30:01+09:00", false, true, 5246], "日付・時刻・日本時間・自動・合計");
ok(runs.find((r) => r.stamp === "20261210-181122").manual, "-manual は手動");
ok(runs.find((r) => r.stamp === "20261130-085300").manual, "-before-...-manual も手動");
ok(runs.find((r) => r.stamp === "20261203-191654").manual, "3:30 以外の時刻は手動");
ok(!runs.find((r) => r.stamp === "20261209-033001").complete, "業務データのない実行は complete = false");
const days = S.groupBackupDays(runs);
eq(days.map((d) => d.date), ["2026-12-11", "2026-12-10", "2026-12-09", "2026-12-03", "2026-11-30"], "日付は新しい順");
eq(days[1].pick.stamp, "20261210-181122", "同じ日に何回かあれば、いちばん新しい実行");
const onlyBroken = S.groupBackupDays(S.groupBackupRuns({ db: [f("ichijoya-20261208-033001.dump")], chatbot: [f("chat-20261208-120000.sqlite")] }));
eq(onlyBroken[0].pick.stamp, "20261208-033001", "新しい実行に業務データがなければ、業務データのある実行を選ぶ");
eq(days[2].pick.stamp, "20261209-033001", "業務データのある実行がなければ、ある実行のうちいちばん新しいもの");
eq(S.nearestBackupDays(days, "2026-12-05"), { before: "2026-12-03", after: "2026-12-09" }, "ない日付には前後の日付を案内");
eq(S.nearestBackupDays(days, "2026-12-20"), { before: "2026-12-11" }, "いちばん新しい日付より後");
eq(S.backupSetFileName("20261211-033001"), "ichijoya-backup-20261211-033001.zip", "ZIP の名前");
eq(S.backupRunLabel(r11), "2026年12月11日 3:30 (自動)", "画面の名前");
ok(S.isBackupDate("2026-12-11") && !S.isBackupDate("2026-13-01") && !S.isBackupDate("../2026") && !S.isBackupDate("2026-12-11x"), "日付の確かめ");
ok(S.isStamp("20261211-033001") && !S.isStamp("20261211-033001/../x") && !S.isStamp("20261211-246001"), "日時の印の確かめ");

// ---------------------------------------------------------------
console.log("2. ダウンロードの記録");
const logs = [
  { id: "a", at: "2026-12-01T01:00:00.000Z", userId: "u1", action: "export", entity: "data", entityId: "backup:ichijoya-20261201-033001.dump", entityLabel: "バックアップ (データベース)", summary: "s" },
  { id: "b", at: "2026-12-02T01:00:00.000Z", userId: "u2", action: "export", entity: "data", entityId: "export:customers", entityLabel: "顧客一覧", summary: "s" },
  { id: "c", at: "2026-12-03T01:00:00.000Z", userId: "u1", action: "create", entity: "settings", entityId: "backup", entityLabel: "バックアップ", summary: "s" },
  { id: "d", at: "2026-12-04T01:00:00.000Z", userId: "u2", action: "export", entity: "data", entityId: "backup:ichijoya-files-20261204-100000.tar.gz", entityLabel: "バックアップ (添付ファイル・写真 (一式))", summary: "s" },
  { id: "e", at: "2026-12-11T01:00:00.000Z", userId: "u1", action: "export", entity: "data", entityId: "backup:ichijoya-backup-20261210-033001.zip", entityLabel: "バックアップ (データベース一式)", summary: "s" },
];
const names = { u1: "管理者A", u2: "管理者B" };
const log = S.backupDownloadLog(logs, (id) => names[id]);
eq(log.map((l) => l.id), ["e", "d", "a"], "バックアップのダウンロードだけ・新しい順");
eq([log[0].label, log[0].backupDate, log[0].file, log[0].userName], ["データベース一式", "2026-12-10", "ichijoya-backup-20261210-033001.zip", "管理者A"], "一式の行");
eq([log[1].label, log[1].backupDate], ["添付ファイル・写真 (一式)", "2026-12-04"], "添付ファイル一式の行");
eq(log[2].label, "データベース", "以前のダウンロード (.dump) の行");
eq(S.backupDownloadLog(logs, () => "", 1).map((l) => l.id), ["e"], "件数の上限");

// ---------------------------------------------------------------
console.log("3. ZIP");
const src = path.join(tmp, "src");
fs.mkdirSync(src);
const rnd = crypto.randomBytes(300_000); // 圧縮できないデータ (.dump の代わり)
const text = Buffer.from("一畳屋 ".repeat(200_000)); // よく縮むデータ (.sqlite の代わり)
fs.writeFileSync(path.join(src, "a.dump"), rnd);
fs.writeFileSync(path.join(src, "b.sqlite"), text);
fs.writeFileSync(path.join(src, "empty.sqlite"), Buffer.alloc(0));
const results = [];
const zipPath = path.join(tmp, "t.zip");
await new Promise((res, rej) => {
  const out = fs.createWriteStream(zipPath);
  Z.zipStream(
    [
      { name: "a.dump", path: path.join(src, "a.dump"), store: true, mtime: new Date("2026-12-11T03:30:01+09:00") },
      { name: "b.sqlite", path: path.join(src, "b.sqlite") },
      { name: "empty.sqlite", path: path.join(src, "empty.sqlite") },
      { name: "README.txt", data: () => Buffer.from(`files=${results.map((r) => r.name).join(",")}`) },
    ],
    { results },
  )
    .on("error", rej)
    .pipe(out)
    .on("finish", res)
    .on("error", rej);
});
let unzipOut = "";
try {
  unzipOut = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
} catch (e) {
  unzipOut = String(e.stdout ?? e);
}
ok(/No errors detected/.test(unzipOut), `unzip -t で壊れていない: ${unzipOut.slice(-200)}`);
const py = execFileSync(
  "python3",
  [
    "-I",
    "-c",
    "import sys, zipfile, hashlib, json\nz = zipfile.ZipFile(sys.argv[1])\nprint(json.dumps([[i.filename, i.compress_type, i.file_size, i.date_time[:5], hashlib.sha256(z.read(i)).hexdigest()] for i in z.infolist()] + [z.read('README.txt').decode()]))",
    zipPath,
  ],
  { encoding: "utf8" },
);
const info = JSON.parse(py);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
eq(info.slice(0, 4).map((i) => i[0]), ["a.dump", "b.sqlite", "empty.sqlite", "README.txt"], "Python で開ける・並び");
eq(info[0].slice(1, 3), [0, rnd.length], ".dump は圧縮しない (store)");
eq(info[1].slice(1, 3), [8, text.length], ".sqlite は圧縮する (deflate)");
eq(info[0][3], [2026, 12, 11, 3, 30], "ZIP の中の日時は日本時間");
ok(info[0][4] === sha(rnd) && info[1][4] === sha(text) && info[2][4] === sha(Buffer.alloc(0)), "中身が元のファイルと同じ");
eq(info[4], "files=a.dump,b.sqlite,empty.sqlite", "最後の文は、それまでのファイルの結果から作る");
eq(results.slice(0, 3).map((r) => [r.name, r.bytes, r.sha256]), [["a.dump", rnd.length, sha(rnd)], ["b.sqlite", text.length, sha(text)], ["empty.sqlite", 0, sha(Buffer.alloc(0))]], "大きさと SHA-256 を返す");
ok(fs.statSync(zipPath).size < rnd.length + text.length / 5, "よく縮むファイルは小さくなる");
// 途中で止める (ダウンロードの中止)
{
  const s = Z.zipStream([{ name: "b.sqlite", path: path.join(src, "b.sqlite") }, { name: "a.dump", path: path.join(src, "a.dump"), store: true }]);
  let got = 0;
  await new Promise((res) => {
    s.on("data", (c) => {
      got += c.length;
      if (got > 1000) s.destroy();
    });
    s.on("close", res);
  });
  ok(got > 0, "途中で止めても例外にならない");
}
let badName = "";
try {
  for await (const _ of Z.zipChunks([{ name: "../x", data: () => Buffer.from("x") }])) void _;
} catch (e) {
  badName = String(e.message);
}
ok(/入れられない名前/.test(badName), "../ の名前は断る");
let jpName = "";
try {
  for await (const _ of Z.zipChunks([{ name: "日本語.txt", data: () => Buffer.from("x") }])) void _;
} catch (e) {
  jpName = String(e.message);
}
ok(/入れられない名前/.test(jpName), "ASCII でない名前は断る (Windows で読み違えないように)");
ok(Z.zipTooLarge(0xffff_fff0) && !Z.zipTooLarge(500_000_000), "4 GB 近くは断る");

// ---------------------------------------------------------------
console.log("4. backup.ts (偽のバックアップのフォルダー)");
const bdir = process.env.BACKUP_DIR;
fs.mkdirSync(path.join(bdir, "db"), { recursive: true });
fs.mkdirSync(path.join(bdir, "chatbot"), { recursive: true });
const put = (rel, buf) => fs.writeFileSync(path.join(bdir, rel), buf);
put("db/ichijoya-20261211-033001.dump", rnd);
put("chatbot/chatbot-20261211-033001.sqlite", text);
put("chatbot/chat-20261211-033001.sqlite", Buffer.from("chat"));
put("chatbot/materials-20261211-033001.sqlite", Buffer.from("materials ".repeat(5000)));
put("chatbot/push-20261211-033001.sqlite", Buffer.from("push"));
put("chatbot/push-vapid.json", Buffer.from('{"k":"v"}'));
put("db/ichijoya-20261210-033001.dump", Buffer.from("old"));
put("db/ichijoya-20261210-120000-manual.dump", Buffer.from("manual"));
put("chatbot/secret.txt", Buffer.from("x"));
const bdays = B.listBackupDays();
eq(bdays.map((d) => [d.date, d.runs.length, d.pick.stamp]), [["2026-12-11", 1, "20261211-033001"], ["2026-12-10", 2, "20261210-120000"]], "保存してある日付");
eq(B.findBackupRun({ date: "2026-12-10" })?.stamp, "20261210-120000", "日付 → その日のいちばん新しい実行");
eq(B.findBackupRun({ stamp: "20261210-033001" })?.stamp, "20261210-033001", "日時の印 → その実行");
eq(B.findBackupRun({ stamp: "20261201-033001" }), null, "一覧にない実行は断る");
eq(B.findBackupRun({ date: "2026-12-01" }), null, "バックアップのない日付は断る");
eq(B.findBackupRun({ date: "../../etc" }), null, "日付でない値は断る");
eq(B.findBackupRun({ stamp: "../db/x" }), null, "日時の印でない値は断る");
const run = B.findBackupRun({ date: "2026-12-11" });
const a = B.backupSetArchive(run, { by: "管理者A", site: "https://example.invalid" });
ok(!("error" in a) && a.name === "ichijoya-backup-20261211-033001.zip", "ZIP の名前");
const setZip = path.join(tmp, a.name);
await new Promise((res, rej) => a.stream.pipe(fs.createWriteStream(setZip)).on("finish", res).on("error", rej));
const setInfo = JSON.parse(
  execFileSync("python3", ["-I", "-c", "import sys, zipfile, json\nz = zipfile.ZipFile(sys.argv[1])\nz.testzip()\nprint(json.dumps([[i.filename, i.compress_type] for i in z.infolist()] + [z.read('README.txt').decode('utf-8-sig')]))", setZip], { encoding: "utf8" }),
);
eq(setInfo.slice(0, 7).map((i) => i[0]), ["ichijoya-20261211-033001.dump", "chatbot-20261211-033001.sqlite", "chat-20261211-033001.sqlite", "materials-20261211-033001.sqlite", "push-20261211-033001.sqlite", "push-vapid.json", "README.txt"], "一式の中身 (業務データ → チャットボット → チャット → 資料庫 → プッシュ通知 → 鍵 → 説明)");
eq(setInfo[0][1], 0, "業務データ (.dump) は圧縮しない");
const readme = setInfo[7];
ok(readme.includes("2026年12月11日 3:30 (自動)") && readme.includes("管理者A") && readme.includes(`SHA-256: ${sha(rnd)}`) && readme.includes(`SHA-256: ${sha(text)}`), "README に日時・ダウンロードした人・SHA-256");
ok(readme.includes("\r\n") && !readme.includes("secret"), "README は CRLF・ほかのファイルは入れない");
ok(!/テスト|開発担当|npm/.test(readme), "README に開発の言葉がない");
fs.rmSync(path.join(bdir, "chatbot/chat-20261211-033001.sqlite"));
const gone = B.backupSetArchive(run, { by: "x" });
ok("error" in gone && /見つかりません/.test(gone.error), "選んだあとでファイルが消えていたら断る");

// ---------------------------------------------------------------
console.log("5. 画面とダウンロードの入口");
const route = fs.readFileSync(path.join(root, "src/app/api/backups/download/route.ts"), "utf8");
ok(/kind === "set"/.test(route) && /findBackupRun\(\{ stamp: params\.get\("stamp"\), date: params\.get\("date"\) \}\)/.test(route), "kind=set で日付・日時の印から実行を探す");
ok(/canDownloadBackup\(user\)/.test(route) && /password === "initial"/.test(route), "管理者だけ・初期パスワードは断る (一式も同じ)");
ok(/entityId: `backup:\$\{filename\}`/.test(route) && /action: "export"/.test(route), "ダウンロードを変更履歴 (ダウンロードの記録) に残す");
ok(/zipping >= ZIP_MAX/.test(route) && /abort\?\.\(\)/.test(route), "同時に作る ZIP の数を抑える・記録できなければ止める");
const panel = fs.readFileSync(path.join(root, "src/components/settings/BackupDownloadPanel.tsx"), "utf8");
ok(/type="date"/.test(panel) && /onChange=\{\(e\) => choose\(e\.target\.value\)\}/.test(panel), "日付の欄で選ぶ");
ok(/Date\.now\(\) - typedAt\.current < 1500\) timer\.current = window\.setTimeout\(\(\) => start\(v\), 1200\)/.test(panel) && /else start\(v\)/.test(panel), "カレンダーで選んだらすぐ・打っているあいだは打ち終わってから");
ok(/kind=set&stamp=/.test(panel) && /window\.location\.assign/.test(panel), "選んだらすぐにダウンロードを始める (画面は移らない)");
ok(/setPending/.test(panel) && /router\.refresh\(\)/.test(panel) && /ダウンロードの記録/.test(panel), "始めたらすぐに記録の行を足し、サーバーの記録に置き換える");
ok(/使い方/.test(panel) && /Ctrl \+ J/.test(panel), "使い方 (Chrome のダウンロード)");
const card = fs.readFileSync(path.join(root, "src/components/settings/BackupCard.tsx"), "utf8");
ok(/<BackupDownloadPanel days=\{days\} log=\{downloads\} me=\{me\} blocked=\{downloadBlocked\} \/>/.test(card), "設定 → データ管理 のバックアップのカードに出す");
const settings = fs.readFileSync(path.join(root, "src/app/(app)/settings/page.tsx"), "utf8");
ok(/downloads=\{backupDownloadLog\(db\.auditLogs/.test(settings), "記録は変更履歴から");
const guides = fs.readFileSync(path.join(root, "src/lib/help-guides.ts"), "utf8");
ok(/バックアップのダウンロード/.test(guides), "使い方 (チャットボット・/help) にも");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${pass} passed, ${fails.length} failed`);
for (const m of fails) console.log("  ✗", m);
process.exit(fails.length ? 1 : 0);
