/**
 * 端末の見分け (import なし。画面の部品とテストで共通)
 * ------------------------------------------------------------
 * 「アプリとして開いている」(display-mode: standalone) だけでは、スマートフォンのホーム画面のアプリか、
 * パソコンの Edge・Chrome の「アプリとしてインストール」か分からない。パソコンのアプリは別の画面を閉じれば戻れるので、
 * PDF はブラウザーと同じに別の画面で開き、印刷できるようにする (スマートフォン・タブレットのアプリは戻れなくなるため、システムの画面の中で見る)。
 * 指で押せるパソコン (タッチパネル) もパソコンとして扱う
 */
export interface DeviceNav {
  userAgent: string;
  maxTouchPoints?: number;
}

/** パソコンか。coarse = 主な操作が指 (pointer: coarse。OS の分からない端末のときだけ使う) */
export function isPcDevice(nav: DeviceNav, coarse: boolean): boolean {
  const ua = nav.userAgent || "";
  if (/Windows NT|CrOS/.test(ua)) return true;
  if (/iPhone|iPad|iPod|Android/.test(ua)) return false;
  // iPad は「Macintosh」と名乗ることがある (Mac は指で押せない)
  if (/Macintosh/.test(ua)) return (nav.maxTouchPoints ?? 0) <= 1;
  // Android の「PC 版サイト」は「X11; Linux」と名乗る
  return !coarse;
}

/** 帳票の PDF をシステムの画面の中 (/docs/view) で見るか: スマートフォン・タブレットだけ (パソコンは PDF を別の画面で開く) */
export function viewsPdfInApp(nav: DeviceNav, coarse: boolean, standalone: boolean): boolean {
  return (coarse || standalone) && !isPcDevice(nav, coarse);
}
