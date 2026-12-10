import "server-only";
import type { AuditAction, Database, StoreId, User } from "@/lib/db/types";
import type { ToolDef } from "@/lib/ai/provider";
import { canSeeAllStores, canViewMaterial, canViewRegistry, knowledgeVisibilities } from "@/lib/auth/permissions";
import { findDocs, getChunk, getChunks, getDoc, materialsStats, openMaterials, searchMaterials, searchTerms, snippetAround, effVisibility, PLACE_SECTION, type MaterialChunk, type MaterialDoc, type MaterialHit } from "@/lib/registry/materials-db";
import { TABLE_NOTE, tableHeader, tableView } from "@/lib/registry/table-view";
import { isCautionNote, isOldPath, REGISTRY_CATEGORIES } from "@/lib/registry/classify";
import { activityReport, activityText } from "@/lib/registry/activity";
import { catalogText, dataCatalog, dataStores } from "@/lib/registry/catalog";
import { BACKEND, getDb } from "@/lib/db/store";

/**
 * AI アシスタントの道具: データ台帳 (クライアント資料の資料庫・全データの一覧・社内の活動)
 * ------------------------------------------------------------
 * - search_materials: クライアント資料 (マニュアル・議事録・研修・販促の計画と実績・事務の手続き・補助金・取引先の書類…) の全文検索
 * - read_material: 資料の節を全文で読む
 * - data_registry: catalog = システムの全データの一覧 (本部以上) / materials = 資料庫の中身の内訳 / files = 資料のファイルを名前・場所で探す / activity = 社内の活動 (変更履歴の集計)
 * 文字のない資料 (スキャンの PDF など) は名前と場所だけ (PLACE_SECTION)、以前の版・納品物は注意を添える。使い方の質問に自動で添える候補 (materialsForGuides) には入れない
 * 見られる範囲: 資料は「見られる人」+ 店舗の資料は所属店舗だけ (canViewMaterial)。活動は変更履歴の閲覧範囲 (canViewAuditEntry)。
 * 店舗のロールに、ほかの店舗・全社の数字を出さない (お客様の決定 2026-11-20)
 */

export interface RegistryToolResult {
  text: string;
  summary: string;
  sources: { label: string; href: string; kind: string }[];
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max).trim() : undefined);
const STORE_IDS = new Set(["koshi", "chuo", "nishi", "tamana", "hq"]);
const resolveStore = (db: Database, v: unknown): StoreId | undefined => {
  const s = str(v, 40);
  if (!s) return undefined;
  if (STORE_IDS.has(s) || getDb().stores.some((x) => x.id === s)) return s as StoreId;
  return db.stores.find((x) => x.name === s || x.name.replace(/店$/, "") === s.replace(/店$/, "") || (x.shortName && x.shortName === s))?.id;
};

const docHref = (id: string) => `/registry/materials/${encodeURIComponent(id)}`;

/**
 * AI に渡す抜粋。表計算の表らしい節は列の印 (A: B: …) つきにし、見出しの行が抜粋に入らなければ先頭に添える
 * (AI が列を数え違えないように。table-view.ts)
 */
function excerptOf(doc: Pick<MaterialDoc, "kind">, chunk: Pick<MaterialChunk, "body">, terms: string[], size = 300): { text: string; table: boolean } {
  if (doc.kind !== "spreadsheet") return { text: snippetAround(chunk.body, terms, size), table: false };
  const view = tableView(chunk.body);
  if (view === chunk.body) return { text: snippetAround(chunk.body, terms, size), table: false };
  const snip = snippetAround(view, terms, size);
  const head = tableHeader(chunk.body)?.slice(0, 400);
  return { text: `${head && !snip.includes(head.slice(0, 40)) ? `[表の最初の行] ${head} / … ` : ""}${snip}`, table: true };
}

/** 節が見られるか (資料の扱い・人が変えた見られる人・店舗) */
function chunkVisible(user: User, doc: MaterialDoc, c: Pick<MaterialChunk, "visibility">): boolean {
  if ((doc.override?.action ?? doc.action) === "exclude") return false;
  return canViewMaterial(user, { visibility: doc.override?.visibility ?? c.visibility, storeId: doc.storeId });
}

/** 置き場所 (分野のフォルダーの名前 + その中の場所) */
const placeOf = (d: MaterialDoc) => `${d.folderLabel || d.folder}/${d.path}`;
const PLACE_ONLY_NOTE = "文字を読み取っていない資料 (スキャンの PDF・画像など)。中身は書かず、資料名と場所を伝えて開いて確かめてもらう";
/** 引用するときの注意 (納品物など作った時点の内容・以前の版・文字のない資料) */
function cautionsOf(d: MaterialDoc, section: string): string[] {
  const note = d.override?.note ?? d.note;
  return [...(isCautionNote(note) ? [note!] : []), ...(isOldPath(`${d.folder}/${d.path}`) ? ["以前の版・使わない資料の場所にある資料 (新しい資料があればそちらを使う)"] : []), ...(section === PLACE_SECTION ? [PLACE_ONLY_NOTE] : [])];
}
const KIND_LABEL: Record<string, string> = { image: "画像", media: "動画・音声", pdf: "PDF", spreadsheet: "表計算", document: "文書", slides: "スライド", text: "テキスト", archive: "圧縮ファイル", other: "その他" };

/** 資料のファイルの一覧 (名前・場所で探す。見られる範囲だけ) */
function fileLines(user: User, q: string, limit: number): { lines: string[]; total: number; docs: MaterialDoc[] } {
  const mdb = openMaterials();
  if (!mdb) return { lines: [], total: 0, docs: [] };
  const r = findDocs(mdb, q, { visibilities: knowledgeVisibilities(user), storeId: canSeeAllStores(user) ? undefined : user.storeId, limit });
  const docs = r.rows.filter((d) => canViewMaterial(user, { visibility: effVisibility(d), storeId: d.storeId }));
  return {
    docs,
    total: docs.length < r.rows.length ? docs.length : r.total,
    lines: docs.map((d) => `- [${d.name}](${docHref(d.id)}) — ${placeOf(d)} (${KIND_LABEL[d.kind] ?? d.kind}${d.status === "ok" ? "" : "・中身の文字なし"}${d.recordDate ? `・${d.recordDate}` : ""}${isOldPath(`${d.folder}/${d.path}`) ? "・以前の版" : ""})`),
  };
}

const searchMaterialsTool: ToolDef = {
  name: "search_materials",
  description:
    "クライアント (一畳屋) から受け取った資料の中身を全文検索する: 社内総合マニュアル・顧客対応マニュアル・議事録・研修・教育カリキュラムと作業手順・点検とテレアポのルール・イベント・チラシの計画と折込/ポスティングの配布・SNS・情報媒体・事務の手続き (納税・締め・書類の保管期限)・車両・縁のラインナップ・補助金の申請・取引先の請求書と契約・税理士に送る売掛と買掛と出納帳・支払予定表・工事請負契約の約款・工程表・行政の様式・システムの契約と納品物など。社内のルール・手順・過去の計画・決定事項・取引先・様式の質問で使う。言葉は空白で区切る (例: \"表替え 価格\" / \"イベント 準備物\" / \"elTAX 納税\")。中身だけでなく資料の名前・フォルダーの言葉でも探せる。結果は資料名・節・抜粋・ID。全文は read_material。写真や文字のない資料も含めてファイルそのものを探すときは data_registry (view: files)。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "探す言葉 (空白区切り)" },
      category: { type: "string", enum: [...REGISTRY_CATEGORIES], description: "分類で絞る (任意)" },
      limit: { type: "integer", description: "件数 (既定 6、最大 12)" },
    },
    required: ["query"],
  },
};

const readMaterialTool: ToolDef = {
  name: "read_material",
  description: "search_materials で見つけた資料の節 (chunk_id) か資料 (doc_id) の全文を読む。資料のときは節の一覧と最初の節を返す。",
  parameters: {
    type: "object",
    properties: {
      chunk_id: { type: "string", description: "節の ID (search_materials の結果の chunk_id)" },
      doc_id: { type: "string", description: "資料の ID (節の一覧を見るとき)" },
    },
    required: [],
  },
};

const dataRegistryTool: ToolDef = {
  name: "data_registry",
  description:
    "データ台帳を見る。view: catalog = システムの全データの一覧 (表ごとの件数・業務の日付の範囲・最終更新・データの置き場所。「どんなデータがある？」「いつからのデータ？」。本部以上) / materials = クライアント資料の内訳 (フォルダ・分類・取込の状況) / files = 資料のファイルを名前・フォルダーの言葉で探す (q。写真・動画・スキャンの PDF も。「玉名店の看板の写真はどこ？」「○○のファイルはある？」) / activity = 社内の活動 (変更履歴の集計: 誰が・いつ・何を登録・変更・削除・承認・取込したか、日別・人別・対象別、最近の操作。「今週社内で何があった？」「昨日の操作」「○○さんの今月の操作」「削除された記録」)。",
  parameters: {
    type: "object",
    properties: {
      view: { type: "string", enum: ["catalog", "materials", "files", "activity"] },
      from: { type: "string", description: "activity: 期間の始まり YYYY-MM-DD (省略 = 7 日前)" },
      to: { type: "string", description: "activity: 期間の終わり YYYY-MM-DD (省略 = 今日)" },
      user: { type: "string", description: "activity: 社員の名前で絞る (任意)" },
      store: { type: "string", description: "activity: 店舗で絞る (任意)" },
      entity: { type: "string", description: "activity: 対象の種類で絞る (customer・inquiry・quote・order・invoice・payment・schedule・expense・purchase・approval・knowledge・user・settings など。任意)" },
      action: { type: "string", enum: ["create", "update", "delete", "approve", "reject", "submit", "send", "status", "login", "export", "import"], description: "activity: 操作の種類で絞る (任意)" },
      q: { type: "string", description: "activity: 要約・対象の名前の言葉 (任意) / files: ファイルの名前・フォルダーの言葉 (空白区切り。必須)" },
    },
    required: ["view"],
  },
};

function runSearch(db: Database, user: User, a: Record<string, unknown>): RegistryToolResult {
  const mdb = openMaterials();
  const q = str(a.query, 300) ?? "";
  if (!mdb) return { text: "資料庫がまだありません (クライアント資料の読み取りが済んでいません)。", summary: `${q} → 資料庫なし`, sources: [] };
  const category = str(a.category, 40);
  const limit = Math.max(1, Math.min(12, Number(a.limit) || 6));
  const hits = searchMaterials(mdb, q, {
    visibilities: knowledgeVisibilities(user),
    limit: limit * 2,
    category: category && (REGISTRY_CATEGORIES as readonly string[]).includes(category) ? category : undefined,
    storeId: canSeeAllStores(user) ? undefined : user.storeId,
  }).filter((h) => chunkVisible(user, h.doc, h.chunk));
  const top = hits.slice(0, limit);
  if (!top.length) {
    // 写真・動画など、中身の節のない資料を名前・場所から (見つかったときだけ)
    const files = fileLines(user, q, 5);
    const also = files.lines.length ? `\n名前・場所に当たるファイル (中身の文字なし):\n${files.lines.join("\n")}` : "";
    return { text: `資料庫に「${q}」に当てはまる資料はありませんでした (見られる範囲の資料だけを探しています)。言葉を短く・言い換えてもう一度探すか、search_guides (社内資料・使い方) も見てください。${also}`, summary: files.lines.length ? `${q} → ファイル ${files.lines.length} 件` : `${q} → 0 件`, sources: files.docs.slice(0, 4).map((d) => ({ label: d.name, href: docHref(d.id), kind: "資料庫" })) };
  }
  let tables = false;
  const text = [
    `資料庫の検索「${q}」: ${top.length} 件 (クライアント資料。見られる範囲だけ)`,
    ...top.map((h) => {
      const d = h.doc;
      const cautions = cautionsOf(d, h.chunk.section);
      const ex = excerptOf(d, h.chunk, h.matched);
      if (ex.table) tables = true;
      return `### ${h.chunk.head} [開く](${docHref(d.id)})\n${cautions.map((c) => `- 注意: ${c.replace(/^【注意】\s*/, "")}\n`).join("")}- chunk_id: ${h.chunk.id} / 資料: ${placeOf(d)} / 分類: ${h.chunk.category || d.category}${h.chunk.recordDate ? ` / 日付: ${h.chunk.recordDate}` : ""}${d.knowledgeIds.length ? " / 社内資料にも登録済み" : ""}\n- 抜粋: ${ex.text}`;
    }),
    "",
    ...(tables ? [TABLE_NOTE] : []),
    "必要なら read_material (chunk_id) で全文を読んでから答える。回答には資料名と [開く] のリンクを添える。",
  ].join("\n");
  return {
    text,
    summary: `${q} → ${top.length} 件`,
    sources: [...new Map(top.map((h) => [h.doc.id, { label: h.doc.name, href: docHref(h.doc.id), kind: "資料庫" }])).values()].slice(0, 4),
  };
}

function runRead(user: User, a: Record<string, unknown>): RegistryToolResult {
  const mdb = openMaterials();
  if (!mdb) return { text: "資料庫がまだありません。", summary: "資料庫なし", sources: [] };
  const chunkId = str(a.chunk_id, 120);
  const docId = str(a.doc_id, 120) ?? chunkId?.split(":")[0];
  const doc = docId ? getDoc(mdb, docId) : undefined;
  if (!doc) return { text: "その資料は見つかりません。search_materials の結果の chunk_id か doc_id を使ってください。", summary: "見つからない", sources: [] };
  const chunks = getChunks(mdb, doc.id).filter((c) => chunkVisible(user, doc, c));
  if (!chunks.length) return { text: "この資料は見られる範囲の外か、中身がありません。", summary: `${doc.name} → 範囲外`, sources: [] };
  const chunk = chunkId ? (getChunk(mdb, chunkId) ?? chunks[0]) : chunks[0];
  if (!chunkVisible(user, doc, chunk)) return { text: "この節は見られる範囲の外です。", summary: `${doc.name} → 範囲外`, sources: [] };
  const list = chunks.slice(0, 60).map((c) => `${c.id}: ${c.section || "(本文)"}${c.parts > 1 ? ` (${c.part}/${c.parts})` : ""}`);
  // 表計算の表らしい節は列の印つき (AI が列を数え違えないように。table-view.ts)
  const body = doc.kind === "spreadsheet" ? tableView(chunk.body) : chunk.body;
  return {
    text: [
      `## 資料: ${doc.name} [開く](${docHref(doc.id)})`,
      ...cautionsOf(doc, chunk.section).map((c) => `注意: ${c.replace(/^【注意】\s*/, "")}`),
      `場所: ${placeOf(doc)} / 分類: ${doc.override?.category ?? doc.category} / 見られる人: ${effVisibility(doc)}${doc.recordDate ? ` / 日付: ${doc.recordDate}` : ""}${doc.note ? ` / ${doc.note}` : ""}`,
      "",
      `### 節: ${chunk.head}`,
      ...(body !== chunk.body ? [TABLE_NOTE] : []),
      body,
      "",
      chunks.length > 1 ? `### この資料の節 (chunk_id: 名前)\n${list.join("\n")}${chunks.length > 60 ? `\n… ほか ${chunks.length - 60} 節` : ""}` : "",
    ]
      .filter((l) => l !== "")
      .join("\n"),
    summary: `${doc.name}${chunk.section ? ` ${chunk.section}` : ""}`,
    sources: [{ label: doc.name, href: docHref(doc.id), kind: "資料庫" }],
  };
}

async function runRegistry(db: Database, user: User, a: Record<string, unknown>, now: Date): Promise<RegistryToolResult> {
  const view = str(a.view, 20);
  if (view === "activity") {
    const name = str(a.user, 40)?.replace(/\s|　|さん|様/g, "");
    const target = name ? db.users.find((u) => u.name.replace(/\s|　/g, "").includes(name)) : undefined;
    if (name && !target) return { text: `「${a.user}」という社員が見つかりません。`, summary: "社員なし", sources: [] };
    const storeId = resolveStore(db, a.store);
    if (storeId && !canSeeAllStores(user) && storeId !== user.storeId) {
      return { text: "ほかの店舗の活動は、閲覧の権限の範囲外のため見られません (自店舗と本人の操作だけ)。", summary: "範囲外の店舗", sources: [] };
    }
    const r = activityReport(db, user, { from: str(a.from, 10), to: str(a.to, 10), userId: target?.id, storeId, entity: str(a.entity, 40), action: str(a.action, 20) as AuditAction | undefined, q: str(a.q, 80), limit: 40 }, now);
    return { text: activityText(r, { recent: 20 }), summary: `活動 ${r.from}〜${r.to}${target ? ` ${target.name}` : ""} → ${r.total} 件`, sources: [{ label: "変更履歴", href: "/audit", kind: "活動" }] };
  }
  if (view === "catalog") {
    if (!canViewRegistry(user)) return { text: "全データの一覧は本部・管理者が見られます (店舗のロールは見られません)。自店舗のデータの件数は analyze か query_database で数えてください。", summary: "権限なし", sources: [] };
    const cat = dataCatalog(db);
    const { stores, materials } = await dataStores(db, BACKEND);
    return { text: catalogText(cat, stores, materials), summary: `全データ ${cat.tables.length} 表・${cat.totalRows.toLocaleString()} 行`, sources: [{ label: "データ台帳", href: "/registry", kind: "データ台帳" }] };
  }
  if (view === "files") {
    const q = str(a.q, 120) ?? "";
    if (!q) return { text: "files は q (ファイルの名前・フォルダーの言葉) を指定してください。", summary: "言葉なし", sources: [] };
    const f = fileLines(user, q, 40);
    if (!f.lines.length) return { text: `「${q}」に当てはまる資料のファイルはありませんでした (見られる範囲だけ)。言葉を減らすか、中身から探すときは search_materials。`, summary: `ファイル ${q} → 0 件`, sources: [] };
    return {
      text: [`## 資料のファイル「${q}」: ${f.total} 件${f.total > f.lines.length ? ` (${f.lines.length} 件を表示)` : ""} (名前・フォルダーの言葉。見られる範囲だけ)`, ...f.lines].join("\n"),
      summary: `ファイル ${q} → ${f.total} 件`,
      sources: f.docs.slice(0, 4).map((d) => ({ label: d.name, href: docHref(d.id), kind: "資料庫" })),
    };
  }
  if (view === "materials") {
    const mdb = openMaterials();
    if (!mdb) return { text: "資料庫がまだありません。", summary: "資料庫なし", sources: [] };
    const s = materialsStats(mdb);
    if (!canViewRegistry(user)) {
      // 店舗のロール: 見られる資料の件数だけ (全体の内訳は出さない)
      const vis = knowledgeVisibilities(user);
      const n = Number(mdb.prepare(`select count(*) n from docs where coalesce(o_action, action) in ('knowledge','materials') and coalesce(o_visibility, visibility) in (${vis.map(() => "?").join(",")}) and (store_id is null or store_id = ?)`).get(...vis, user.storeId)?.n ?? 0);
      return { text: `あなたが見られるクライアント資料は ${n} 件です (資料庫)。中身は search_materials で探せます。`, summary: `見られる資料 ${n} 件`, sources: [] };
    }
    const text = [
      "## クライアント資料 (資料庫)",
      `- ${s.docs} 件・節 ${s.chunks}・${s.chars.toLocaleString()} 文字 (同じ内容のファイル ${s.duplicates} 件は 1 件にまとめて保存)`,
      `- 扱い: 社内資料に登録 ${s.byAction.knowledge ?? 0}・資料庫 ${s.byAction.materials ?? 0}・システムのデータに取込済み ${s.byAction.structured ?? 0}・写真など ${s.byAction.ledger ?? 0}・取り込まない (個人情報) ${s.byAction.exclude ?? 0}`,
      `- 状態: 文字あり ${s.byStatus.ok ?? 0}・文字なし ${s.byStatus.empty ?? 0}・読めない ${s.byStatus.error ?? 0}・取り込まない ${s.byStatus.skipped ?? 0}`,
      `- フォルダ: ${s.byFolder.map((f) => `${f.label || f.folder} ${f.docs}`).join("・")}`,
      `- 分類: ${s.byCategory.map((c) => `${c.category} ${c.docs}`).join("・")}`,
      s.lastScan ? `- 最後の読み取り: ${s.lastScan.at.slice(0, 16).replace("T", " ")} UTC` : "",
      "詳しくは [データ台帳](/registry?tab=materials)",
    ]
      .filter(Boolean)
      .join("\n");
    return { text, summary: `資料庫 ${s.docs} 件`, sources: [{ label: "データ台帳", href: "/registry?tab=materials", kind: "データ台帳" }] };
  }
  return { text: "view は catalog・materials・files・activity のどれかです。", summary: "view の誤り", sources: [] };
}

export const registryTools: { def: ToolDef; label: string; run: (db: Database, user: User, a: Record<string, unknown>, now: Date) => Promise<RegistryToolResult> | RegistryToolResult }[] = [
  { def: searchMaterialsTool, label: "資料庫の検索", run: (db, user, a) => runSearch(db, user, a) },
  { def: readMaterialTool, label: "資料を読む", run: (_db, user, a) => runRead(user, a) },
  { def: dataRegistryTool, label: "データ台帳", run: runRegistry },
];

/**
 * 「使い方・社内資料」(search_guides) に添える資料庫の候補 (AI が search_materials を選ばなくても、クライアント資料が目に入るように)。
 * 社内資料に登録済みの節は社内資料のほうに出るので除く
 */
export function materialsForGuides(user: User, query: string, limit = 3): { text: string; sources: RegistryToolResult["sources"] } | null {
  const mdb = openMaterials();
  if (!mdb || !query.trim()) return null;
  const terms = searchTerms(query).length || 1;
  // はっきり当てはまるもの (質問の言葉の 6 割以上が見出し・中身にある) だけ。使い方の質問に関係の薄い資料を混ぜない。
  // 納品物 (作った時点の内容)・以前の版・文字のない資料は、自動では添えない (いまの操作・決まりの答えに古い内容を混ぜない)
  const hits = searchMaterials(mdb, query, { visibilities: knowledgeVisibilities(user), limit: limit * 3, storeId: canSeeAllStores(user) ? undefined : user.storeId })
    .filter((h) => chunkVisible(user, h.doc, h.chunk) && !(h.chunk.knowledge && h.doc.knowledgeIds.length) && h.inText.length / terms >= 0.6 && !cautionsOf(h.doc, h.chunk.section).length)
    .slice(0, limit);
  if (!hits.length) return null;
  return {
    text: [
      "## クライアント資料 (資料庫。全文は read_material の chunk_id で読む)",
      ...hits.map((h) => `### ${h.chunk.head} [開く](${docHref(h.doc.id)})\n- chunk_id: ${h.chunk.id}${h.chunk.recordDate ? ` / 日付: ${h.chunk.recordDate}` : ""}\n- 抜粋: ${excerptOf(h.doc, h.chunk, h.matched).text}`),
      ...(hits.some((h) => excerptOf(h.doc, h.chunk, h.matched).table) ? [TABLE_NOTE] : []),
    ].join("\n"),
    sources: [...new Map(hits.map((h) => [h.doc.id, { label: h.doc.name, href: docHref(h.doc.id), kind: "資料庫" }])).values()],
  };
}

/** 質問の言い方と資料の書き方の違い (質問の言葉 → 資料に多い言い方)。先に渡す候補を探すときだけ使う */
const SYNONYMS: [RegExp, string[]][] = [
  [/目安|何年/, ["タイミング", "時期"]],
  [/いくら|値段/, ["価格", "料金"]],
  [/ルール|きまり/, ["決まり", "規定"]],
  [/やり方|仕方/, ["手順", "方法"]],
];

/** 言い換えた質問 (最大 2 つ) */
export function synonymQueries(query: string): string[] {
  const out: string[] = [];
  for (const [re, words] of SYNONYMS) {
    if (!re.test(query)) continue;
    for (const w of words) {
      const q = query.replace(re, ` ${w} `);
      if (q !== query && !out.includes(q)) out.push(q);
    }
    if (out.length >= 2) break;
  }
  return out.slice(0, 2);
}

/** 資料庫 (VPS の SQLite) が使えるか */
export function materialsAvailable(): boolean {
  return Boolean(openMaterials());
}

/**
 * 社内のルール・決まり・料金・会議の決定などの質問で、質問の文のままクライアント資料 (資料庫) を探して AI に先に渡す。
 * AI が search_materials を呼ばずに使い方の資料だけで「見当たりません」と答えていた (2026-12-10 の確認: 24 問中 8 問)。
 * 使い方の質問に添える materialsForGuides より広く (質問の言葉の半分以上が見出し・中身にある節)、抜粋も長く (根拠の文で答えられるように)。
 * 納品物 (作った時点の内容)・以前の版・文字のない資料・社内資料に登録済みの節は入れない。exclude = すでに渡した節の ID
 */
export function materialsPrefetch(user: User, query: string, opts: { limit?: number; exclude?: string[] } = {}): { text: string; sources: RegistryToolResult["sources"]; chunkIds: string[] } | null {
  const mdb = openMaterials();
  if (!mdb || !query.trim()) return null;
  const limit = opts.limit ?? 5;
  const skip = new Set(opts.exclude ?? []);
  // 質問の言葉の言い換え (「目安」→「タイミング」など) でも探して合わせる (資料の書き方と質問の言葉が違って見つからなかった)
  const best = new Map<string, MaterialHit>();
  for (const q of [query, ...synonymQueries(query)]) {
    const n = searchTerms(q).length || 1;
    for (const h of searchMaterials(mdb, q, { visibilities: knowledgeVisibilities(user), limit: limit * 4, storeId: canSeeAllStores(user) ? undefined : user.storeId })) {
      if (h.inText.length / n < 0.5) continue;
      const prev = best.get(h.chunk.id);
      if (!prev || h.score > prev.score) best.set(h.chunk.id, h);
    }
  }
  const found = [...best.values()]
    .sort((a, b) => b.score - a.score)
    .filter((h) => !skip.has(h.chunk.id) && chunkVisible(user, h.doc, h.chunk) && !(h.chunk.knowledge && h.doc.knowledgeIds.length) && !cautionsOf(h.doc, h.chunk.section).length)
    .slice(0, limit);
  if (!found.length) return null;
  // 同じ資料の節はまとめて節の順に並べる (表・説明が節の境で分かれたとき「諸経費 (一式)」の続きの金額の表が離れて、AI がつなげられなかった)
  const docOrder = [...new Set(found.map((h) => h.doc.id))];
  const hits = [...found].sort((a, b) => docOrder.indexOf(a.doc.id) - docOrder.indexOf(b.doc.id) || a.chunk.seq - b.chunk.seq);
  const excerpts = hits.map((h, i) => ({ h, ex: excerptOf(h.doc, h.chunk, h.inText.length ? h.inText : h.matched, 900), cont: i > 0 && hits[i - 1].doc.id === h.doc.id && hits[i - 1].chunk.seq === h.chunk.seq - 1 }));
  return {
    text: [
      "## クライアント資料の候補 (資料庫。システムが質問の言葉で探したもの。社内のルール・決まり・料金・会議の決定・手順などは、ここに答えがあればこの内容で答え、資料名とリンクを添える。質問と関係のない資料は使わない。抜粋で分からなければ read_material の chunk_id で全文を読み、無ければ search_materials で言葉を変えて探す)",
      ...excerpts.map(({ h, ex, cont }) => `### ${h.doc.name} — ${h.chunk.head}${cont ? " (前の節の続き)" : ""} [開く](${docHref(h.doc.id)})\n- chunk_id: ${h.chunk.id}${h.chunk.recordDate ? ` / 日付: ${h.chunk.recordDate}` : ""}\n- 抜粋: ${ex.text}`),
      ...(excerpts.some((x) => x.ex.table) ? [TABLE_NOTE] : []),
    ].join("\n"),
    sources: [...new Map(hits.map((h) => [h.doc.id, { label: h.doc.name, href: docHref(h.doc.id), kind: "資料庫" }])).values()],
    chunkIds: hits.map((h) => h.chunk.id),
  };
}

/**
 * 節の全文 (見られる節だけ。表は列の印つき)。先に添えた候補の抜粋だけで AI が「分からない」と答えたとき、全文を渡して書き直させる (agent.ts)
 */
export function materialChunksText(user: User, chunkIds: string[], maxChars = 8000): string {
  const mdb = openMaterials();
  if (!mdb) return "";
  const out: string[] = [];
  let size = 0;
  let table = false;
  for (const id of [...new Set(chunkIds)]) {
    const chunk = getChunk(mdb, id);
    const doc = chunk ? getDoc(mdb, chunk.docId) : undefined;
    if (!chunk || !doc || !chunkVisible(user, doc, chunk) || cautionsOf(doc, chunk.section).length) continue;
    const body = doc.kind === "spreadsheet" ? tableView(chunk.body) : chunk.body;
    if (body !== chunk.body) table = true;
    const room = maxChars - size;
    if (room < 400) break;
    const text = `### ${doc.name} — ${chunk.head} [開く](${docHref(doc.id)})\n${body.length > room ? `${body.slice(0, room)}…` : body}`;
    out.push(text);
    size += text.length;
  }
  if (!out.length) return "";
  return [...out, ...(table ? [TABLE_NOTE] : [])].join("\n\n");
}
