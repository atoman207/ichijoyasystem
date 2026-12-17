/**
 * 「質問する」の会話だけを印刷する (お客様のご連絡 2026-12-17 夜「■1」: 印刷すると後ろの画面全体が印刷されていた)。
 * 会話の一覧 (data-chat-log) を写して body の直下に置き、印刷のあいだだけ、それ以外の画面を隠す。
 * ボタン・入力欄・読み上げなどの操作の部品は写さない。印刷が終われば写しを消す
 */

const ROOT_ID = "chat-print-root";
const STYLE_ID = "chat-print-style";

const PRINT_CSS = `
#${ROOT_ID} { display: none; }
@media print {
  body > *:not(#${ROOT_ID}) { display: none !important; }
  html, body { background: #fff !important; overflow: visible !important; height: auto !important; }
  #${ROOT_ID} { display: block !important; color: #000; font-size: 11pt; }
  #${ROOT_ID} * { animation: none !important; transition: none !important; }
  #${ROOT_ID} [class*="overflow-"], #${ROOT_ID} [class*="max-h-"] { overflow: visible !important; max-height: none !important; }
  #${ROOT_ID} .chat-print-head { border-bottom: 1px solid #999; padding-bottom: 6px; margin-bottom: 10px; }
  #${ROOT_ID} .chat-print-head h1 { font-size: 14pt; font-weight: 700; margin: 0; }
  #${ROOT_ID} .chat-print-head p { font-size: 9pt; color: #444; margin: 2px 0 0; }
  #${ROOT_ID} [data-chat-log] > * { break-inside: avoid; page-break-inside: avoid; }
  #${ROOT_ID} table { break-inside: auto; font-size: 9pt; }
  #${ROOT_ID} img, #${ROOT_ID} svg { max-width: 100% !important; }
  @page { size: A4 portrait; margin: 12mm; }
}
`;

/** 写しから外す操作の部品 */
const DROP = "button, textarea, input, select, [data-no-print], [role='status'][aria-busy='true']";

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 写しの中身を作る (テストのため document を渡せる) */
export function buildChatPrint(doc: Document, log: Element, opts: { userName?: string; now?: Date }): HTMLElement {
  const root = doc.createElement("div");
  root.id = ROOT_ID;
  const head = doc.createElement("div");
  head.className = "chat-print-head";
  const h1 = doc.createElement("h1");
  h1.textContent = "「質問する」の記録";
  const meta = doc.createElement("p");
  meta.textContent = `印刷: ${stamp(opts.now ?? new Date())}${opts.userName ? ` · ${opts.userName}` : ""}`;
  head.append(h1, meta);
  const copy = log.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(DROP).forEach((el) => el.remove());
  copy.querySelectorAll("details").forEach((el) => el.setAttribute("open", ""));
  copy.removeAttribute("aria-live");
  copy.style.height = "auto";
  copy.style.overflow = "visible";
  root.append(head, copy);
  return root;
}

/** 会話を印刷する。会話の一覧が見つからなければ false */
export function printChat(log: Element | null | undefined, opts: { userName?: string } = {}): boolean {
  if (!log || typeof window === "undefined") return false;
  const doc = log.ownerDocument;
  doc.getElementById(ROOT_ID)?.remove();
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = PRINT_CSS;
    doc.head.appendChild(style);
  }
  const root = buildChatPrint(doc, log, opts);
  doc.body.appendChild(root);
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    window.removeEventListener("afterprint", cleanup);
    root.remove();
  };
  // 写しは印刷のとき以外は見えないので、afterprint の来ないブラウザーでも画面は変わらない (次の印刷で作り直す)
  window.addEventListener("afterprint", cleanup);
  window.print();
  return true;
}
