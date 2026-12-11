import { foldAddressVariants, normalizeAddress } from "@/lib/maps/address";

/**
 * 販促の計画・町別反応率の「町名」(集計の単位)
 * ------------------------------------------------------------
 * - 町名のキー (townKey) = 市区町村 + 町名 (丁目・番地・建物は入れない。郡は外す。異体字・ヶ・の をそろえる)。
 *   お客様の住所は src/lib/maps/address.ts の normalizeAddress の town から作る (熊本市の区は「熊本市南区…」)
 * - 反応率エリア (店舗ごと) と業者の発注エリアは、どちらも「町名の書き方」(パターン) の集まり。
 *   パターンは「須屋」「合志市須屋」「南区荒尾」「泗水町」「大津」のような書き方のまま持ち、matchScore で町名のキーと照らし合わせる
 * - 照らし合わせの順 (強い順): 同じ / 町名のキーの終わりが同じ (前が市区町村の区切り) / 市区町村の名前 (泗水町・大津 → 大津町…) /
 *   市区町村の字を外して終わりが同じ (岱明下前原 = 玉名市岱明町下前原) / 町名の始まり (伊倉 → 伊倉北方)。
 *   同じ店舗で 2 つのエリアに当たる町は、強い照らし合わせ・長いパターンのエリアにする (画面で知らせる)
 * import は住所の正規化だけ (画面・テストからも読む)
 */

const BOUND = /[市区町村郡]$/;

/** 町名の書き方を照合用のキーにそろえる (丁目・番地・「全域」「の一部」・印を外す)。町名でなければ "" */
export function townKey(text: string | undefined | null): string {
  let s = foldAddressVariants((text ?? "").normalize("NFKC"));
  s = s.replace(/[\s　]+/g, "");
  s = s.replace(/^[〇○◯●◎・※*]+/, "");
  s = s.replace(/^熊本県/, "");
  s = s.replace(/大字/g, "").replace(/[ヶヵｹ]/g, "ケ").replace(/の/g, "ノ");
  // 郡は外す (菊池郡菊陽町 → 菊陽町。normalizeAddress と同じ)
  s = s.replace(/^([^市区町村]{1,6})郡(?=.{1,}[町村])/, "");
  // 丁目・番地 (数字・漢数字の丁目から後ろ)
  s = s.replace(/[一二三四五六七八九十]+丁目.*$/, "");
  s = s.replace(/[0-9０-９].*$/, "");
  s = s.replace(/(全域|全部|の一部|ノ一部|一部|付近|周辺|方面|他|ほか|等)$/, "");
  s = s.replace(/[・、,，/／+＋\-–—]+$/, "").replace(/^[・、,，/／+＋\-–—]+/, "");
  if (!s || !/[㐀-鿿豈-﫿々〆ァ-ヺー]/.test(s)) return "";
  return s;
}

/** お客様・現場の住所の町名のキー (住所が地区だけのときはその地区) */
export function townOfAddress(address: string | undefined | null): string {
  const t = (address ?? "").trim();
  if (!t) return "";
  const n = normalizeAddress(t);
  return townKey(n.town || t);
}

/** 市区町村の字を外した形 (照らし合わせの最後の手段) */
const loose = (s: string) => s.replace(/[市区町村郡]/g, "");

/**
 * パターン p (エリアの町名の書き方) が町名のキー t に当たるか。強さ (0 = 当たらない、大きいほど強い)。
 * 100 番台 = 同じ・終わりが同じ、80 番台 = 市区町村の名前、60 番台 = 字を外して同じ、40 番台 = 町名の始まり
 */
export function matchScore(pattern: string, town: string): number {
  const p = townKey(pattern);
  const t = townKey(town);
  if (!p || !t) return 0;
  if (p === t) return 300 + p.length;
  if (t.endsWith(p)) {
    const head = t.slice(0, -p.length);
    if (!head || BOUND.test(head)) return 200 + p.length;
  }
  // 住所に市区町村が書かれていない町名 (地区だけの住所「須屋」) と、市区町村つきのパターン (合志市須屋)
  if (t.length >= 2 && p.endsWith(t)) {
    const head = p.slice(0, -t.length);
    if (BOUND.test(head)) return 190 + t.length;
  }
  // 市区町村の名前 (泗水町 → 菊池市泗水町豊水、大津 → 大津町大津)
  const muni = BOUND.test(p) ? [p] : p.length >= 2 ? [`${p}市`, `${p}町`, `${p}村`] : [];
  for (const q of muni) {
    for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + 1)) {
      const head = t.slice(0, i);
      if (head && !BOUND.test(head)) continue;
      if (i + q.length < t.length || q !== p) return 150 + p.length;
    }
  }
  const lp = loose(p);
  const lt = loose(t);
  if (lp.length >= 3 && lt.endsWith(lp)) return 100 + lp.length;
  // 町名の始まり (伊倉 → 玉名市伊倉北方)。2 文字以上
  if (p.length >= 2) {
    for (let i = t.indexOf(p); i >= 0; i = t.indexOf(p, i + 1)) {
      const head = t.slice(0, i);
      if (!head || BOUND.test(head)) return 50 + p.length;
    }
  }
  return 0;
}

/** 町名のキーに当たるパターンの一番強い値 (除く町名に当たれば 0) */
export function bestMatch(patterns: string[], town: string, exclude: string[] = []): number {
  let best = 0;
  for (const p of patterns) best = Math.max(best, matchScore(p, town));
  if (!best) return 0;
  if (exclude.some((x) => matchScore(x, town) >= 100)) return 0;
  return best;
}

/* ------------------------------------------------------------------ */
/* エリアの書き方 (スプレッドシートの町別反応率の行) → 町名                     */
/* ------------------------------------------------------------------ */

export interface SplitArea {
  /** 町名の書き方 (パターン) */
  towns: string[];
  /** 除く町名 */
  exclude: string[];
  /** まとめの名前 (「玉名南(…)」の「玉名南」・「(西部)」) */
  group?: string;
  /** 確認が必要なところ (「の一部」・国道の以北など町名でない書き方) */
  review: string[];
}

const OPEN = "(（{｛【[［〔";
const CLOSE = ")）}｝】]］〕";
const isOpen = (c: string) => OPEN.includes(c);
const isClose = (c: string) => CLOSE.includes(c);

/** 最上位の区切り (かっこの中は分けない) */
function splitTop(s: string, seps: RegExp): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (isOpen(ch)) depth++;
    else if (isClose(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && seps.test(ch)) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 町名でない書き方 (道路・校区・方角・新聞の名前) */
const NOT_TOWN = /号線|国道|県道|以北|以南|以東|以西|校区|方面|沿い|熊日|読売|朝日|毎日|西日本|日経|新聞|折込|ポス/;
const PARTIAL = /(の一部|一部)$/;
const EXCEPT = /(を除く|以外|除く)$/;
/** まとめの名前 (方角・地域の呼び名。町名の前に付けない) */
const GROUP_NAME = /(南|西|東|北|中央|中部|西部|東部|南部|北部|地区|エリア)$/;

function cleanPiece(s: string): string {
  return s.replace(/^[〇○◯●◎※*]+/, "").replace(/^(及び|および)/, "").replace(/(全域|全部)$/, "").trim();
}

function addTown(out: SplitArea, raw: string, prefix: string, note: string): void {
  let s = cleanPiece(raw);
  if (!s) return;
  if (NOT_TOWN.test(s) || /\d/.test(s.replace(/[0-9]+丁目.*$/, ""))) {
    out.review.push(`${note}「${s}」は町名として読めません`);
    return;
  }
  if (PARTIAL.test(s)) {
    s = s.replace(PARTIAL, "");
    out.review.push(`${note}「${raw.trim()}」は町の一部です`);
    // 「一部」だけ (どの町の一部か書かれていない) は町名にしない
    if (!s) return;
  }
  const key = townKey(`${prefix}${s}`);
  if (key && !out.towns.includes(key)) out.towns.push(key);
}

function parseToken(out: SplitArea, token: string, prefix: string, note: string): void {
  const t = token.trim();
  if (!t) return;
  // 「X(…)」「X{…}」
  const m = /^([^(（{｛【\[［〔]*)[(（{｛【\[［〔](.*)[)）}｝】\]］〕]\s*(.*)$/.exec(t);
  if (!m) {
    // 「長嶺南・東・西」「北・南千反畑町」: 1 文字の方角は前・後ろの町名につなげる
    const parts = t.split(/[・]/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1 && parts.some((x) => x.length === 1)) {
      const long = parts.find((x) => x.length > 1) ?? "";
      const dirAtEnd = /[南東西北]$/.test(long) && parts.indexOf(long) === 0;
      for (const x of parts) {
        if (x.length > 1) addTown(out, x, prefix, note);
        else if (dirAtEnd) addTown(out, `${long.slice(0, -1)}${x}`, prefix, note);
        else if (/^[南東西北]/.test(long)) addTown(out, `${x}${long.slice(1)}`, prefix, note);
        else out.review.push(`${note}「${x}」は町名として読めません`);
      }
      return;
    }
    for (const x of parts) addTown(out, x, prefix, note);
    return;
  }
  const head = cleanPiece(m[1].replace(/[・、,]+$/, ""));
  const inner = m[2];
  const tail = m[3];
  const items = splitTop(inner, /[、,，・]/);
  const exceptAt = items.findIndex((x) => EXCEPT.test(x));
  const headIsMuni = BOUND.test(head);
  // 「坪井（内・南）」= 内坪井・南坪井 (1 文字の前に付く言葉)
  if (head && items.length && items.every((x) => /^[内外南北東西上下新本中]$/.test(x.trim()))) {
    for (const x of items) addTown(out, `${x.trim()}${head}`, prefix, note);
    if (tail) for (const x of splitTop(tail, /[\s　、,，]/)) parseToken(out, x, prefix, note);
    return;
  }
  if (!head) {
    // 「(西部)松尾町全域」のような前のかっこ = まとめの名前
    out.group = out.group ?? inner.trim();
    if (tail) parseToken(out, tail, prefix, note);
    return;
  }
  if (exceptAt >= 0) {
    // 「菊池市七城町（小野崎、松島、新村を除く）」「岱明(下前原、野口、山下以外、長洲町折崎…)」
    addTown(out, head, prefix, note);
    items.forEach((x, i) => {
      const s = cleanPiece(x.replace(EXCEPT, ""));
      if (i <= exceptAt) {
        const k = townKey(s);
        if (k && !out.exclude.includes(k)) out.exclude.push(k);
      } else parseToken(out, s, prefix, note);
    });
  } else if (headIsMuni) {
    // 「菊池市（隈府、河原…）」= 菊池市隈府・菊池市河原…
    for (const x of items) parseToken(out, x, `${prefix}${head}`, note);
  } else if (GROUP_NAME.test(head)) {
    // 「玉名南(横島、伊倉…)」= まとめの名前 + 町名
    out.group = out.group ?? head;
    for (const x of items) parseToken(out, x, prefix, note);
  } else {
    // 「旭志（伊萩、小原…）」= 旭志伊萩…
    for (const x of items) parseToken(out, x, `${prefix}${head}`, note);
  }
  if (tail) for (const x of splitTop(tail, /[\s　、,，]/)) parseToken(out, x, prefix, note);
}

/**
 * スプレッドシートのエリアの書き方を町名に分ける。
 * 例: 「白藤　合志　刈草」「玉名南(横島、伊倉…)」「菊池市（隈府、河原…）、旭志（伊萩…）」「菊池市七城町（小野崎、松島、新村を除く）」
 */
export function splitAreaLabel(label: string): SplitArea {
  const out: SplitArea = { towns: [], exclude: [], review: [] };
  let s = (label ?? "").normalize("NFKC").replace(/\r?\n/g, " ").trim();
  s = s.replace(/^[〇○◯●◎]+/, "").trim();
  // 先頭のかっこ = まとめの名前 (「(八代西)」「【近見力合・川尻)」= 閉じかっこの種類が違っても)
  const lead = /^[(（【\[［〔]([^)）】\]］〕]{1,20})[)）】\]］〕]\s*/.exec(s);
  if (lead) {
    out.group = lead[1].trim();
    s = s.slice(lead[0].length);
  }
  // 「菊陽武蔵ヶ丘+【北】・花立」: 【北】のような小さな印は町名の一部として外す
  s = s.replace(/[+＋]?【[^】]{1,3}】/g, "");
  for (const token of splitTop(s, /[\s　、,，/／＋+]/)) parseToken(out, token, "", "");
  return out;
}

/* ------------------------------------------------------------------ */
/* 業者の区域表の配布地区名 → 町名                                        */
/* ------------------------------------------------------------------ */

/**
 * 業者の区域表の「配布地区名」から町名を取り出す。
 * 例: 「京町１丁目1～10」→ 京町 / 「南坪井町・草葉町」→ 南坪井町, 草葉町 / 「春日4丁目1・40～43、横手2丁目3」→ 春日, 横手 /
 * 「本荘町・本山町の一部・世安１丁目（旧6～8・10）」→ 本荘町, 本山町, 世安
 */
export function vendorAreaTowns(name: string): string[] {
  const s = (name ?? "").normalize("NFKC").replace(/[(（][^)）]*[)）]/g, " ").replace(/\s+他\s*$/, "");
  const out: string[] = [];
  for (const piece of s.split(/[、,，\s]+/)) {
    for (const part of piece.split(/[・]/)) {
      const p = part.trim();
      if (!p || /^[0-9]/.test(p)) continue;
      const k = townKey(p);
      if (k && !out.includes(k)) out.push(k);
    }
  }
  return out;
}

/** 町名の一覧の入力 (「須屋 合志市栄、菊陽町:1200」) → 町名と世帯数 */
export function parseTownList(text: string): { name: string; households?: number }[] {
  const out: { name: string; households?: number }[] = [];
  for (const raw of (text ?? "").normalize("NFKC").split(/[\n、,，\s]+/)) {
    const m = /^(.+?)(?:[:：=](\d+))?$/.exec(raw.trim());
    if (!m) continue;
    const k = townKey(m[1]);
    if (!k || out.some((x) => x.name === k)) continue;
    out.push(m[2] ? { name: k, households: Number(m[2]) } : { name: k });
  }
  return out;
}

/** 町名の読み替え (「書き方 = 町名」の 1 行ずつ) */
export interface TownAlias {
  from: string;
  to: string;
}

export function parseAliases(text: string): { aliases: TownAlias[]; errors: string[] } {
  const aliases: TownAlias[] = [];
  const errors: string[] = [];
  for (const line of (text ?? "").normalize("NFKC").split(/\n+/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(.+?)\s*(?:=|→|->)\s*(.+)$/.exec(line);
    const from = m ? townKey(m[1]) : "";
    const to = m ? townKey(m[2]) : "";
    if (!from || !to) {
      errors.push(`「${line}」は「書き方 = 町名」の形で入力してください`);
      continue;
    }
    if (from !== to && !aliases.some((a) => a.from === from)) aliases.push({ from, to });
  }
  return { aliases, errors };
}

/** 読み替えを当てた町名のキー */
export function applyAliases(town: string, aliases: TownAlias[]): string {
  if (!town || !aliases.length) return town;
  for (const a of aliases) {
    if (town === a.from) return a.to;
    if (town.endsWith(a.from)) {
      const head = town.slice(0, -a.from.length);
      if (!head || BOUND.test(head)) return `${head}${a.to}`;
    }
  }
  return town;
}

/** 町名の表示 (市区町村を薄く) 用に分ける: 熊本市南区荒尾 → { city: 熊本市南区, name: 荒尾 } */
export function splitTownName(town: string): { city: string; name: string } {
  const m = /^(.*?[市郡](?:[^市区町村]{1,4}区)?|[^市区町村]{1,4}[町村](?=[^町村]))(.+)$/.exec(town);
  return m && m[2].length >= 1 ? { city: m[1], name: m[2] } : { city: "", name: town };
}
