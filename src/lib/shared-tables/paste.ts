/**
 * Excel・Google スプレッドシートからコピーした範囲 (タブ区切り。改行を含むセルは "…" で囲まれる) を行 × 列にする。
 * import なし (画面とテストで共通)
 */
export function parseClipboard(text: string): string[][] {
  const src = text.replace(/\r\n?/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let atStart = true;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && atStart) {
      quoted = true;
      atStart = false;
      continue;
    }
    if (ch === "\t") {
      row.push(field);
      field = "";
      atStart = true;
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      atStart = true;
      continue;
    }
    field += ch;
    atStart = false;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  // 最後の空の行 (コピーの最後の改行) は除く
  while (rows.length && rows[rows.length - 1].every((c) => c === "")) rows.pop();
  return rows;
}

export interface PastePlan {
  /** 今の行に入れる (行の ID → 列の ID → 文字) */
  edits: { rowId: string; cells: Record<string, string> }[];
  /** 足す行 (列の ID → 文字) */
  adds: Record<string, string>[];
  /** 入れられない列 (写真・ファイル・お客様・案件) の名前 */
  skipped: string[];
  /** 編集できない行の数 (ほかの店舗の行など) */
  locked: number;
}

/**
 * 貼り付けの計画: 選んだセルから右・下へ入れる。表の最後より下は新しい行
 */
export function planPaste(
  grid: string[][],
  start: { row: number; col: number },
  rows: { id: string; canEdit: boolean }[],
  columns: { id: string; name: string; type: string }[],
): PastePlan {
  const edits: PastePlan["edits"] = [];
  const adds: PastePlan["adds"] = [];
  const skipped = new Set<string>();
  let locked = 0;
  grid.forEach((line, i) => {
    const cells: Record<string, string> = {};
    line.forEach((v, j) => {
      const col = columns[start.col + j];
      if (!col) return;
      if (col.type === "file" || col.type === "record") {
        if (v.trim()) skipped.add(col.name);
        return;
      }
      cells[col.id] = v;
    });
    if (!Object.keys(cells).length) return;
    const target = rows[start.row + i];
    if (!target) adds.push(cells);
    else if (!target.canEdit) locked++;
    else edits.push({ rowId: target.id, cells });
  });
  return { edits, adds, skipped: [...skipped], locked };
}
