import data from "./kyushu.json";

/**
 * 住所の正式な書き方 (お客様のご要望 2026-12-01「■3 住所の読み取り・登録・帳票表記の統一」)
 * ------------------------------------------------------------
 * - 熊本県内は 市・郡 から (「須屋1-1」→「合志市須屋1-1」、「大津町室」→「菊池郡大津町室」、「北区植木町」→「熊本市北区植木町」、「熊本県合志市」→「合志市」)
 * - 熊本県外は 県名 から (「大牟田市有明町」→「福岡県大牟田市有明町」。九州 7 県の市区町村が分かるときだけ補う。ほかの県は書かれたまま)
 * - 町名から書いた住所は、日本郵便の町名 (kyushu.json) で市・郡が 1 つに決まるときだけ補う。決まらない・住所ではない文字 (会社名など) は変えない
 *   (同じ町名が 2 つ以上の市・区にあるときは、郵便番号・登録済みのほかのお客様の住所 = opts で 1 つに決まるときだけ)
 * - 番地・建物名は書かれたまま (全角・半角も変えない)。途中の「町」の省略 (「植木岩野」「泗水永」) は町名を正式な形に直す
 * このファイルは画面からも読み込む (サーバー専用の import をしない)
 */

type TownMap = Record<string, string | string[]>;
const PREFS = (data as { prefs: Record<string, Record<string, TownMap>> }).prefs;
export const HOME_PREF = "熊本県";
const PREF_RE = /^(東京都|北海道|(?:京都|大阪)府|[^\d市区町村郡]{2,3}県)/;

export interface FormalCandidate {
  pref: string;
  city: string;
  /** 町域 (市区町村だけが分かったときは空) */
  town: string;
}

export interface FormalAddress {
  /** 正式な書き方の住所 (決まらないときは元のまま) */
  text: string;
  changed: boolean;
  /** ok = 市・郡 (県外は県名) から始まる / unresolved = 決まらないので元のまま / none = 住所なし */
  status: "ok" | "unresolved" | "none";
  reason?: "ambiguous" | "not_found" | "not_address";
  candidates?: FormalCandidate[];
  /** 住所の頭に書かれていた郵便番号 (数字 7 桁) */
  postalCode?: string;
}

export interface FormalOptions {
  /** 登録済みの郵便番号 (候補が 2 つ以上のときに 1 つに決める) */
  postalCode?: string;
  /** 候補が 2 つ以上のときの手がかり (登録済みのほかのお客様の住所など)。1 つを返したときだけ使う */
  pick?: (cands: FormalCandidate[], chome: string | undefined) => FormalCandidate | undefined;
}

/**
 * 町名だけの住所 (市・郡が書かれていない) を補ってよい市区町村 (一畳屋の店舗の近く)。遠くの市町村の同じ町名と取り違えないように、
 * 町名だけのときはこの中だけで探す (「清水」= 美里町清水、「植木」= 湯前町植木 のような取り違えを防ぐ)
 */
const NEAR_RE = /^(熊本市|合志市|菊池市|菊池郡|玉名市|玉名郡|荒尾市|山鹿市|宇土市|宇城市|阿蘇市|阿蘇郡(西原村|南阿蘇村)|上益城郡(益城町|嘉島町|御船町))/;
export const isNearCity = (pref: string, city: string) => pref === HOME_PREF && NEAR_RE.test(city);

/** 市町村・合併前の町村の短い呼び名だけの地区 (「植木」「大津」「泗水」)。同じ文字の町名 (湯前町植木・合志 など) と取り違えない */
const BARE: Record<string, string> = {
  植木: "熊本市北区植木町",
  城南: "熊本市南区城南町",
  富合: "熊本市南区富合町",
  河内: "熊本市西区河内町",
  泗水: "菊池市泗水町",
  七城: "菊池市七城町",
  旭志: "菊池市旭志",
  岱明: "玉名市岱明町",
  横島: "玉名市横島町",
  天水: "玉名市天水町",
  鹿本: "山鹿市鹿本町",
  菊鹿: "山鹿市菊鹿町",
  鹿央: "山鹿市鹿央町",
  鹿北: "山鹿市鹿北町",
  松橋: "宇城市松橋町",
  小川: "宇城市小川町",
  不知火: "宇城市不知火町",
  三角: "宇城市三角町",
  豊野: "宇城市豊野町",
  大津: "菊池郡大津町",
  菊陽: "菊池郡菊陽町",
  長洲: "玉名郡長洲町",
  玉東: "玉名郡玉東町",
  和水: "玉名郡和水町",
  南関: "玉名郡南関町",
  益城: "上益城郡益城町",
  嘉島: "上益城郡嘉島町",
  御船: "上益城郡御船町",
  南阿蘇: "阿蘇郡南阿蘇村",
  菊池: "菊池市",
  山鹿: "山鹿市",
  荒尾: "荒尾市",
  玉名: "玉名市",
  宇土: "宇土市",
  八代: "八代市",
};
/** 東京 23 区のうち、ほかの都市にない名前 (中央区・北区・港区は町名で決める) */
const TOKYO_WARDS = /^(千代田区|新宿区|文京区|台東区|墨田区|江東区|品川区|目黒区|大田区|世田谷区|渋谷区|中野区|杉並区|豊島区|荒川区|板橋区|練馬区|足立区|葛飾区|江戸川区)/;
const TOKYO_CHUO = /^中央区(銀座|築地|八丁堀|日本橋|京橋|新川|月島|勝どき|勝ケどき|晴海|佃|入船|湊|明石町|新富|八重洲|東日本橋|日本橋)/;

/** 九州のほかの県の市 (県名を補う)。同じ名前の市がほかにないものだけ */
const FAR_CITIES: [string, string][] = [
  ["北海道", "札幌市 函館市 旭川市 小樽市 釧路市 帯広市 苫小牧市"],
  ["青森県", "青森市 弘前市 八戸市"],
  ["岩手県", "盛岡市"],
  ["宮城県", "仙台市 石巻市"],
  ["秋田県", "秋田市"],
  ["山形県", "山形市 酒田市"],
  ["福島県", "福島市 郡山市 いわき市 会津若松市"],
  ["茨城県", "水戸市 つくば市 日立市"],
  ["栃木県", "宇都宮市 小山市"],
  ["群馬県", "前橋市 高崎市 太田市"],
  ["埼玉県", "さいたま市 川口市 川越市 所沢市 越谷市 草加市 春日部市 上尾市 熊谷市 三郷市 和光市 朝霞市 新座市 戸田市 狭山市 入間市"],
  ["千葉県", "千葉市 船橋市 松戸市 市川市 柏市 市原市 八千代市 流山市 佐倉市 浦安市 習志野市 野田市 木更津市"],
  ["東京都", "八王子市 町田市 調布市 三鷹市 立川市 日野市 東村山市 多摩市 青梅市 西東京市 小平市 国分寺市 武蔵野市 狛江市 稲城市 東久留米市 昭島市 福生市 小金井市"],
  ["神奈川県", "横浜市 川崎市 相模原市 藤沢市 横須賀市 平塚市 茅ヶ崎市 茅ケ崎市 厚木市 小田原市 鎌倉市 海老名市 座間市 秦野市"],
  ["新潟県", "新潟市 長岡市 上越市"],
  ["富山県", "富山市 高岡市"],
  ["石川県", "金沢市 小松市 七尾市"],
  ["福井県", "福井市 敦賀市"],
  ["山梨県", "甲府市"],
  ["長野県", "長野市 松本市 上田市"],
  ["岐阜県", "岐阜市 大垣市 多治見市 各務原市 関市 高山市"],
  ["静岡県", "静岡市 浜松市 沼津市 富士市 磐田市"],
  ["愛知県", "名古屋市 豊田市 岡崎市 豊橋市 一宮市 春日井市 安城市 刈谷市 小牧市"],
  ["三重県", "四日市市 鈴鹿市 松阪市 桑名市"],
  ["滋賀県", "彦根市 草津市 近江八幡市 長浜市"],
  ["京都府", "京都市 宇治市 舞鶴市 亀岡市"],
  ["大阪府", "大阪市 堺市 東大阪市 枚方市 豊中市 吹田市 高槻市 茨木市 八尾市 寝屋川市 岸和田市 和泉市 守口市 門真市 箕面市"],
  ["兵庫県", "神戸市 姫路市 西宮市 尼崎市 明石市 加古川市 宝塚市 伊丹市 川西市 芦屋市"],
  ["奈良県", "奈良市 橿原市 生駒市"],
  ["和歌山県", "和歌山市"],
  ["鳥取県", "鳥取市 米子市"],
  ["島根県", "松江市 出雲市"],
  ["岡山県", "岡山市 倉敷市 津山市"],
  ["広島県", "広島市 福山市 呉市 東広島市 尾道市 廿日市市"],
  ["山口県", "下関市 山口市 宇部市 周南市 岩国市 防府市"],
  ["徳島県", "徳島市 鳴門市"],
  ["香川県", "高松市 丸亀市"],
  ["愛媛県", "松山市 今治市 新居浜市"],
  ["高知県", "高知市"],
  ["沖縄県", "那覇市 沖縄市 うるま市 浦添市 宜野湾市 名護市"],
];
const FAR = FAR_CITIES.flatMap(([pref, cs]) => cs.split(" ").map((c) => [pref, c] as const));

/** 市町村の呼び名と同じで、どちらか決められない地区 (合志市 / 熊本市南区合志) */
const BARE_AMBIGUOUS = new Set(["合志", "阿蘇", "清水", "西原", "小国", "高森", "人吉", "水俣", "天草"]);

/** 市町村の短い呼び名だけの住所か (「植木」「大津町」「合志」) */
export function isBareName(address: string | undefined | null): boolean {
  const s = norm((address ?? "").trim()).s;
  return s in BARE || BARE_AMBIGUOUS.has(s) || (/町$/.test(s) && s.slice(0, -1) in BARE);
}

interface Norm {
  /** 比べる文字 (NFKC・空白なし・大字なし・ヶ→ケ・ヵ→カ) */
  s: string;
  /** s の i 文字目までを使ったとき、元の文字のどこまでか */
  end: number[];
}

/** 元の文字との対応を持った、比べるための文字 */
function norm(raw: string): Norm {
  const chars: string[] = [];
  const end: number[] = [];
  let i = 0;
  for (const ch of raw) {
    i += ch.length;
    if (/[\s　]/.test(ch)) continue;
    for (const n of ch.normalize("NFKC")) {
      if (/\s/.test(n)) continue;
      chars.push(n === "ヶ" || n === "ｹ" ? "ケ" : n === "ヵ" ? "カ" : n);
      end.push(i);
    }
  }
  // 「大字」は比べるときだけ除く
  for (let k = 0; k + 1 < chars.length; k++) {
    if (chars[k] === "大" && chars[k + 1] === "字") {
      chars.splice(k, 2);
      end.splice(k, 2);
      k -= 1;
    }
  }
  return { s: chars.join(""), end };
}

const keyOf = (t: string) => t.replace(/ヶ/g, "ケ").replace(/ヵ/g, "カ");
/** 町域の書き方のゆれ: 途中の「町」の省略 (植木町岩野 = 植木岩野)・熊本市の「清水町」「健軍町」などは町域の一覧どおり */
const withoutMachi = (t: string) => t.replace(/町(?=.)/g, "");
const noGun = (city: string) => city.replace(/^[^\d]+?郡/, "");
const ward = (city: string) => /^(.+?市)(.+?区)$/.exec(city);
/** 市区町村の短い書き方 (菊池市 = 菊池・大津町 = 大津・南阿蘇村 = 南阿蘇) */
const shortCity = (city: string) => noGun(city).replace(/[市町村]$/, "");

interface Hit {
  pref: string;
  city: string;
  /** 町域 (空 = 市区町村だけ) */
  town: string;
  /** s のうち市区町村・町域に使った文字数 */
  used: number;
  /** 町域の前までに使った文字数 (町域を正式な形に直すときの境目) */
  head: number;
  /** 町域を略して書いていた (正式な町名に直す) */
  abbr: boolean;
  zip: string[];
}

const zipsOf = (z: string | string[]) => (Array.isArray(z) ? z : [z]);

/** 町域のあとの文字が住所の続きらしいか (番地・丁目・字・空白・建物名・おわり)。「池田屋」「坪井商店」のような名前を住所と取り違えない */
function boundaryOk(rest: string): boolean {
  if (!rest) return true;
  return /^([0-9０-９]|[-－ー−]|[〇零一二三四五六七八九十百]+(丁目|番|号|[-－の])|丁目|番地|字|の\d|[(（])/.test(rest);
}

/** 市区町村の後ろの町域のいちばん長い一致 */
function townHits(pref: string, city: string, s: string, head: number, strict: boolean): Hit[] {
  const rest = s.slice(head);
  const out: Hit[] = [];
  for (const [town, zip] of Object.entries(PREFS[pref]?.[city] ?? {})) {
    if (!town) continue;
    const k = keyOf(town);
    if (rest.startsWith(k)) out.push({ pref, city, town, used: head + k.length, head, abbr: false, zip: zipsOf(zip) });
    else {
      const sh = withoutMachi(k);
      if (sh !== k && sh.length >= 2 && rest.startsWith(sh)) out.push({ pref, city, town, used: head + sh.length, head, abbr: true, zip: zipsOf(zip) });
    }
  }
  const ok = strict ? out.filter((h) => boundaryOk(s.slice(h.used))) : out;
  const best = Math.max(0, ...ok.map((h) => h.used));
  return ok.filter((h) => h.used === best);
}

const dedupe = (hits: Hit[]): Hit[] => {
  const seen = new Map<string, Hit>();
  for (const h of hits) {
    const k = `${h.pref}|${h.city}|${h.town}`;
    const p = seen.get(k);
    if (!p || (p.abbr && !h.abbr)) seen.set(k, h);
  }
  return [...seen.values()];
};

/** 住所を正式な書き方 (熊本県内 = 市・郡から / 県外 = 県名から) にする */
export function formalAddress(address: string | undefined | null, opts: FormalOptions = {}): FormalAddress {
  const original = address ?? "";
  let raw = original.trim();
  if (!raw) return { text: "", changed: false, status: "none" };
  // 頭の郵便番号・「日本」
  let postalCode: string | undefined;
  const pm = /^(?:〒\s*)?([0-9０-９]{3})[-－ー‐−]?([0-9０-９]{4})(?![0-9０-９])[\s　]*/.exec(raw);
  if (pm && pm[0].length < raw.length && /[^\d\s]/.test(raw.slice(pm[0].length)) && (raw.startsWith("〒") || /^[0-9０-９]{3}[-－ー‐−][0-9０-９]{4}[\s　]/.test(pm[0]) || /^[0-9０-９]{7}[\s　]/.test(pm[0]))) {
    postalCode = `${pm[1]}${pm[2]}`.normalize("NFKC");
    raw = raw.slice(pm[0].length);
  }
  raw = raw.replace(/^日本[、,\s　]+/, "");
  const done = (text: string): FormalAddress => ({ text, changed: text !== original, status: "ok", postalCode });
  const keep = (reason: FormalAddress["reason"], candidates?: FormalCandidate[]): FormalAddress => ({ text: original, changed: false, status: "unresolved", reason, candidates });

  let n = norm(raw);
  // 都道府県
  const pf = PREF_RE.exec(n.s);
  const written = pf?.[1];
  if (written && written !== HOME_PREF) return done(raw);
  const tail = (used: number) => (used > 0 ? raw.slice(n.end[used - 1]).replace(/^[\s　]+/, "") : raw);
  if (written) {
    raw = tail(written.length);
    if (!raw) return done(HOME_PREF);
    n = norm(raw);
  }
  // 「菊地市」「菊地郡」「菊地隈府」は菊池の書き違い
  if (n.s.startsWith("菊地") && (n.s.length === 2 || /^菊地[市郡]/.test(n.s) || townHits(HOME_PREF, "菊池市", n.s, 2, true).length)) {
    raw = `菊池${tail(2)}`;
    n = norm(raw);
  }
  const s = n.s;
  // 電話番号・数字だけ・記号だけは住所ではない
  if (!/[㐀-鿿ぁ-ゖァ-ヺ]/.test(s)) return keep("not_address");

  const home = PREFS[HOME_PREF];
  const zipHint = (opts.postalCode ?? "").replace(/\D/g, "");
  /** 候補を 1 つにする: 登録済みのほかのお客様の住所・担当店舗 → 郵便番号 */
  const narrow = (hits: Hit[]): Hit | undefined => {
    const list = dedupe(hits);
    if (list.length === 1) return list[0];
    if (!list.length) return undefined;
    if (opts.pick) {
      const rest = s.slice(Math.max(...list.map((h) => h.used)));
      const chome = /^(\d+)/.exec(rest)?.[1];
      const p = opts.pick(list.map(({ pref, city, town }) => ({ pref, city, town })), chome);
      if (p) return list.find((h) => h.pref === p.pref && h.city === p.city && h.town === p.town);
    }
    if (zipHint.length === 7) {
      const z = list.filter((h) => h.zip.includes(zipHint));
      if (z.length === 1) return z[0];
    }
    return undefined;
  };
  const cands = (hits: Hit[]) => dedupe(hits).map(({ pref, city, town }) => ({ pref, city, town }));
  const out = (h: Hit): FormalAddress => {
    const city = h.pref === HOME_PREF ? h.city : `${h.pref}${h.city}`;
    if (!h.town) return done(`${city}${tail(h.head)}`);
    // 町域を略して書いていたら正式な町名に (「植木岩野1」→「植木町岩野1」)。そうでなければ書かれたまま
    if (h.abbr) return done(`${city}${h.town}${tail(h.used)}`);
    return done(`${city}${tail(h.head)}`);
  };

  // ① 市・郡 から書いてある (熊本県)
  const full = Object.keys(home).filter((c) => s.startsWith(keyOf(c)));
  if (full.length) return done(raw);
  // 熊本市 + 区なし: 町名から区が 1 つに決まれば補う
  if (s.startsWith("熊本市")) {
    const hits = Object.keys(home).filter((c) => c.startsWith("熊本市")).flatMap((c) => townHits(HOME_PREF, c, s, 3, false));
    const best = Math.max(0, ...hits.map((h) => h.used));
    const h = narrow(hits.filter((x) => x.used === best));
    if (h) return out(h);
    return done(raw);
  }
  // 市・郡 から書いてある (一覧にない = 合併の前の市町村・県外): 県外の市なら県名を補う
  if (/^[^\d\s]{1,5}郡/.test(s) || /^[^\d\s町村]{1,6}市/.test(s)) {
    if (written) return done(raw);
    const other = Object.keys(PREFS).filter((p) => p !== HOME_PREF).flatMap((p) => Object.keys(PREFS[p]).map((c) => ({ p, c }))).filter(({ c }) => s.startsWith(c) || (ward(c) && s.startsWith(ward(c)![1])));
    const prefs = [...new Set(other.map((o) => o.p))];
    if (prefs.length === 1) return done(`${prefs[0]}${raw}`);
    const far = FAR.filter(([, c]) => s.startsWith(c));
    if (far.length === 1) return done(`${far[0][0]}${raw}`);
    return done(raw);
  }
  if (!written && (TOKYO_WARDS.test(s) || TOKYO_CHUO.test(s))) return done(`東京都${raw}`);

  // 市町村の短い呼び名だけ (「植木」「大津」「泗水町」): その市・郡の町まで
  if (s in BARE) return done(BARE[s]);
  if (/町$/.test(s) && s.slice(0, -1) in BARE && BARE[s.slice(0, -1)].endsWith("町")) return done(BARE[s.slice(0, -1)]);
  if (BARE_AMBIGUOUS.has(s)) return keep("ambiguous");

  // ② 熊本市の区から (「北区植木町…」)。区の中の町名が合うときだけ (「中央区銀座」は東京かもしれない)
  const wards = Object.keys(home).filter((c) => ward(c) && s.startsWith(ward(c)![2]));
  if (wards.length === 1) {
    const len = ward(wards[0])![2].length;
    const hits = townHits(HOME_PREF, wards[0], s, len, false);
    if (hits.length) return out(hits[0].abbr ? hits[0] : { ...hits[0], head: len });
    return written ? done(`熊本市${raw}`) : keep("not_found");
  }

  // ③ 郡を省いた町村から (「大津町室」「菊陽町光の森」「長洲町宮野」)
  const towns = Object.keys(home).filter((c) => noGun(c) !== c && s.startsWith(keyOf(noGun(c))));
  if (towns.length === 1) {
    const c = towns[0];
    const len = noGun(c).length;
    // 同じ文字で始まる、市の中の町名 (「○○町」) がもっと長く一致するなら ④ で決める
    const inner = Object.keys(home).filter((x) => x !== c).flatMap((x) => townHits(HOME_PREF, x, s, 0, false)).filter((h) => !h.abbr && h.used > len);
    if (!inner.length) {
      const hits = townHits(HOME_PREF, c, s, len, false);
      return hits.length === 1 && hits[0].abbr ? out(hits[0]) : done(`${c}${tail(len)}`);
    }
  }

  // ④ 町名から (「須屋1-1」「横島町横島」「植木岩野」「大津引水」「菊池隈府」)
  const hits: Hit[] = [];
  for (const c of Object.keys(home)) {
    if (!isNearCity(HOME_PREF, c)) continue;
    hits.push(...townHits(HOME_PREF, c, s, 0, true));
    // 市町村の短い書き方 + 町名 (「大津引水」「菊陽津久礼」「菊池隈府」)
    for (const pre of new Set([shortCity(c), ...(c.startsWith("熊本市") ? [ward(c)![2]] : [])])) {
      if (pre.length >= 2 && s.startsWith(pre) && s.length > pre.length) hits.push(...townHits(HOME_PREF, c, s, pre.length, true).map((h) => ({ ...h, abbr: true })));
    }
  }
  if (hits.length) {
    const best = Math.max(...hits.map((h) => h.used));
    const top = hits.filter((h) => h.used === best);
    // 市町村の呼び名と同じ町名 (「大津1」「植木12」) は、番地が続いていても町名とは限らないので決めない (「大津町大津」と書いてあれば ③)
    const bare = s.slice(0, best);
    if ((bare in BARE && !top.some((h) => h.head > 0)) || BARE_AMBIGUOUS.has(bare)) return keep("ambiguous", cands(top));
    const one = narrow(top);
    // 1 文字の町名 (「栄」「中」「上」) は、番地が続いていて 1 つに決まるときだけ
    if (one && (best >= 2 || /^\d/.test(s.slice(best)) || opts.pick?.([{ pref: one.pref, city: one.city, town: one.town }], undefined))) return out(one);
    if (top.length) return keep(one ? "not_found" : "ambiguous", cands(top));
  }

  // ⑤ 県外 (九州) の市町村から (県名を省いた「大牟田市…」は ① の後ろで決まる。ここは町村だけ)
  if (!written) {
    const other = Object.keys(PREFS).filter((p) => p !== HOME_PREF).flatMap((p) => Object.keys(PREFS[p]).map((c) => ({ p, c }))).filter(({ c }) => noGun(c) !== c && s.startsWith(keyOf(noGun(c))));
    if (other.length === 1) {
      const { p, c } = other[0];
      const h = townHits(p, c, s, noGun(c).length, false);
      if (h.length) return done(`${p}${c}${tail(noGun(c).length)}`);
    }
  }
  return keep("not_found");
}

/** 保存する住所 (正式な書き方。決まらなければ書かれたまま) */
export function formalOr(address: string | undefined | null, opts?: FormalOptions): string {
  const r = formalAddress(address, opts);
  return r.status === "none" ? "" : r.text;
}

/**
 * 登録済みの住所 (市・区まで書いてあるもの) から作る手がかり: 町名 + 丁目 → 市区町村 (同じ町名が 2 つの区にあるとき。例: 帯山)。
 * 2 件以上あって、すべて同じ市区町村のときだけ使う
 */
export interface AreaKnowledge {
  /** その店舗のお客様として 1 つに決める (storeId なしなら町名 + 丁目だけ) */
  pick: (storeId?: string) => NonNullable<FormalOptions["pick"]>;
}

export function areaKnowledge(customers: Iterable<{ address?: string | null; storeId?: string | null }>): AreaKnowledge {
  const home = PREFS[HOME_PREF];
  const byTown = new Map<string, string[]>();
  for (const [city, towns] of Object.entries(home)) for (const t of Object.keys(towns)) if (t) byTown.set(t, [...(byTown.get(t) ?? []), city]);
  const shared = [...byTown].filter(([, cs]) => cs.length > 1);
  const counts = new Map<string, Map<string, number>>();
  const add = (k: string, city: string) => {
    const m = counts.get(k) ?? new Map<string, number>();
    m.set(city, (m.get(city) ?? 0) + 1);
    counts.set(k, m);
  };
  const sharedByCity = new Map<string, string[]>();
  for (const [t, cs] of shared) for (const c of cs) sharedByCity.set(c, [...(sharedByCity.get(c) ?? []), t]);
  const cities = Object.keys(home);
  // 店舗ごとの、お客様の市区町村の件数
  const byStore = new Map<string, Map<string, number>>();
  for (const { address: a, storeId } of customers) {
    if (!a) continue;
    const s = norm(a.replace(/^熊本県/, "")).s;
    const city = cities.find((c) => s.startsWith(c));
    if (!city) continue;
    if (storeId) {
      const m = byStore.get(storeId) ?? new Map<string, number>();
      m.set(city, (m.get(city) ?? 0) + 1);
      byStore.set(storeId, m);
    }
    if (!sharedByCity.has(city)) continue;
    const rest = s.slice(city.length);
    const town = sharedByCity.get(city)!.filter((t) => rest.startsWith(keyOf(t))).sort((x, y) => y.length - x.length)[0];
    if (!town) continue;
    const chome = /^(\d+)/.exec(rest.slice(town.length))?.[1];
    if (chome) add(`${town}|${chome}`, city);
  }
  return {
    pick: (storeId) => (cands, chome) => {
      if (!cands.length) return undefined;
      // ① 同じ町名・同じ丁目のほかのお客様の市区町村 (ほぼすべて = 95% 以上・2 件以上が同じ)
      const m = chome ? counts.get(`${cands[0].town}|${chome}`) : undefined;
      if (m) {
        const list = [...m].sort((a, b) => b[1] - a[1]);
        const total = list.reduce((t, [, c]) => t + c, 0);
        if (list[0][1] >= 2 && list[0][1] / total >= 0.95) {
          const hit = cands.find((c) => c.city === list[0][0]);
          if (hit) return hit;
        }
      }
      // ② 担当店舗のお客様の市区町村: 候補のうち 1 つだけがその店舗の地域 (ほかの候補の 10 倍以上・全体の 2% 以上)
      const st = storeId ? byStore.get(storeId) : undefined;
      if (!st) return undefined;
      const all = [...st.values()].reduce((a, b) => a + b, 0);
      const ranked = cands.map((c) => ({ c, n: st.get(c.city) ?? 0 })).sort((a, b) => b.n - a.n);
      if (all < 100 || ranked[0].n / all < 0.02) return undefined;
      if (ranked.length > 1 && ranked[1].n * 10 > ranked[0].n) return undefined;
      return ranked[0].c;
    },
  };
}
