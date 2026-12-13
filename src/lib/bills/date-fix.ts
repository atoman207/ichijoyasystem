/**
 * 請求書の日付の読み違いを直す (請求書の受信箱。import なし = サーバー・テストで共通)
 * ------------------------------------------------------------
 * 紙の請求書の日付は「令和8年12月10日」「R.08.11.30」「8年11月30日」のように和暦で書かれていることが多く、
 * AI が年号のない「8年」を平成 8 年 (1996 年) と読む・「R.08」を 2018 年と読むなどの読み違いがあった
 * (2026-12-12 にお客様がスキャンした請求書で 1996・2016・2018・2020・2023 年など)。
 * 受け取った日から離れすぎた日付 (前 120 日・後 31 日の外) だけを、同じ月日のまま「令和 N 年」と読み直した年 (それでも合わなければ
 * 年が 2 年以上離れているときだけ、同じ月日のいちばん近い年) に置き換える。
 * 読み直しても合わない日付は変えずに「確かめてください」の注意だけを返す
 */

/** 年号の元年の前の年 (令和 N 年 = 2018 + N) */
const ERA_BASE = { 昭和: 1925, 平成: 1988, 令和: 2018 } as const;

const DAY = 24 * 3600 * 1000;

const parse = (s: string): { y: number; m: number; d: number } | undefined => {
  const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!x) return undefined;
  const y = Number(x[1]);
  const m = Number(x[2]);
  const d = Number(x[3]);
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === d ? { y, m, d } : undefined;
};
const key = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const ms = (s: string) => Date.parse(`${s}T00:00:00Z`);

/** 年の読み直しの候補 (AI が西暦に直した年から、和暦の年の数字を取り出して令和として読む・西暦の下 2 桁を今の世紀として読む) */
function yearCandidates(year: number): number[] {
  const out = new Set<number>();
  for (const base of Object.values(ERA_BASE)) {
    const n = year - base;
    if (n >= 1 && n <= 99) out.add(ERA_BASE.令和 + n);
  }
  out.add(2000 + (year % 100));
  // 「R.08」を 2008 年・「8年」を 2008 年と読んだとき
  if (year >= 2000 && year < 2018) out.add(ERA_BASE.令和 + (year - 2000));
  out.delete(year);
  return [...out];
}

export interface DateFix {
  /** 直した日付 (直さなかったときは元の日付) */
  date: string;
  /** 直したとき */
  fixed?: boolean;
  /** 人に知らせる文 (直したとき・直せないが離れているとき) */
  warning?: string;
}

/**
 * 日付が受け取った日 (ref = YYYY-MM-DD か ISO の日時) の前 back 日 (既定 120)・後 ahead 日 (既定 31) に入っていなければ、年を読み直す。
 * 入る候補のうち受け取った日にいちばん近い日付にする。label は知らせる文の項目名 (請求日・支払期限)
 */
export function fixBillDate(date: string, ref: string, opts: { label: string; back?: number; ahead?: number }): DateFix {
  const p = parse(date);
  const refDay = ref.slice(0, 10);
  const rp = parse(refDay);
  if (!p || !rp) return { date };
  const back = opts.back ?? 120;
  const ahead = opts.ahead ?? 31;
  const r = ms(refDay);
  const inside = (s: string) => ms(s) >= r - back * DAY && ms(s) <= r + ahead * DAY;
  if (inside(date)) return { date };
  const near = (list: number[]) =>
    list
      .map((y) => (parse(key(y, p.m, p.d)) ? key(y, p.m, p.d) : undefined))
      .filter((s): s is string => Boolean(s) && inside(s!))
      .sort((a, b) => Math.abs(ms(a) - r) - Math.abs(ms(b) - r));
  // 1. 和暦の年の数字を令和として読む (「8年」→ 令和 8 年)  2. 年が 2 年以上離れていれば、同じ月日のいちばん近い年 (年の数字だけの読み違い)
  let cands = near(yearCandidates(p.y));
  if (!cands.length && Math.abs(p.y - rp.y) >= 2) cands = near([rp.y - 1, rp.y]);
  if (cands.length) return { date: cands[0], fixed: true, warning: `${opts.label}を ${date} と読み取りましたが、受け取った日から離れているため ${cands[0]} に直しました (和暦の年の読み違い)。請求書の日付と合っているか確かめてください。` };
  return { date, warning: `${opts.label} ${date} は受け取った日 (${refDay}) から離れています。請求書の日付と合っているか確かめてください。` };
}
