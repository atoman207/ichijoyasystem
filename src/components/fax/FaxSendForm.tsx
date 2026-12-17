"use client";

import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, FileText, Image as ImageIcon, Trash2, Upload } from "lucide-react";
import { prepareFile } from "@/components/attachments/image-prep";
import { sendFaxDocument } from "@/lib/actions/fax";
import { toast } from "@/components/ui/toast";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Button, Field, Input, Select, Textarea, buttonClass } from "@/components/ui";

/**
 * 発注書以外の FAX の送信の入力 (src/app/(app)/fax/send)。PDF・写真は選んだときに 1 つずつ /api/fax/stage に預け
 * (写真は送る前に縮小)、送るときは預けた ID と帳票の指定だけをサーバーに渡す (1 つの PDF にまとめるのはサーバー。src/lib/fax/general.ts)。
 * 「送る内容を確かめる」= まとめた PDF (/api/fax/preview)。送信先の番号の確認のチェックがないと送れない。Enter キーでは送らない
 */

export interface FaxSendDoc {
  /** q:<見積> / i:<請求書> / d:<受注 = 納品書> */
  ref: string;
  label: string;
}

interface Staged {
  id: string;
  name: string;
  pages: number;
  contentType: string;
}

const ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,.jpg,.jpeg,.png";
const OK_TYPE = /^(application\/pdf|image\/(jpeg|png))$/;
const MAX = Math.floor(9.5 * 1024 * 1024);

export function FaxSendForm({
  sendKey,
  live,
  back,
  docs,
  suppliers,
  initial,
  customerLabel,
  orderLabel,
  stores,
  cover,
  hideSuppliers,
}: {
  sendKey: string;
  live: boolean;
  back: string;
  docs: FaxSendDoc[];
  suppliers: { id: string; name: string; formalName?: string; fax: string }[];
  initial: { to: string; toName: string; supplierId: string; customerId: string; orderId: string; storeId: string; subject: string };
  customerLabel?: string;
  orderLabel?: string;
  stores?: { id: string; name: string }[];
  /** FAX 送付状 (頭紙) の初期値 (送る帳票の種類から。お客様のご要望 2026-12-13「■3」)。on = 初めから付ける */
  cover?: { on: boolean; subject: string; body: string };
  /** 仕入先・協力業者から選ぶ欄を出さない (お客様へ帳票を送る画面 /docs/send) */
  hideSuppliers?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [to, setTo] = useState(initial.to);
  const [toName, setToName] = useState(initial.toName);
  const [supplierId, setSupplierId] = useState(initial.supplierId);
  const [picked, setPicked] = useState<string[]>(docs.map((d) => d.ref));
  const [files, setFiles] = useState<Staged[]>([]);
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [over, setOver] = useState(false);
  const [storeId, setStoreId] = useState(initial.storeId);
  const [coverOn, setCoverOn] = useState(cover?.on ?? false);
  const [coverSubject, setCoverSubject] = useState(cover?.subject ?? "資料送付のご案内");
  const [coverBody, setCoverBody] = useState(cover?.body ?? "");

  async function add(list: File[]) {
    const ok = list.filter((f) => OK_TYPE.test(f.type) || /\.(pdf|jpe?g|png)$/i.test(f.name));
    if (ok.length < list.length) toast.warn(`PDF・写真 (JPEG・PNG) ではないファイルが ${list.length - ok.length} 個あったため、入れていません。`);
    if (!ok.length) return;
    setBusy({ done: 0, total: ok.length });
    const added: Staged[] = [];
    for (const [i, f] of ok.entries()) {
      try {
        const prep = f.type.startsWith("image/") ? (await prepareFile(f)).file : f;
        if (prep.size > MAX) {
          toast.error(`「${f.name}」は ${(prep.size / 1048576).toFixed(1)} MB あります (1 ファイル 9.5 MB まで)。`);
          continue;
        }
        const fd = new FormData();
        fd.set("file", prep, f.name);
        const res = await fetch("/api/fax/stage", { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & Partial<Staged>;
        if (!res.ok || !j.ok || !j.id) toast.error(`「${f.name}」: ${j.error ?? "入れられませんでした"}`);
        else added.push({ id: j.id, name: j.name ?? f.name, pages: j.pages ?? 1, contentType: j.contentType ?? prep.type });
      } catch {
        toast.error(`「${f.name}」を入れられませんでした (通信を確かめてください)。`);
      }
      setBusy({ done: i + 1, total: ok.length });
    }
    setBusy(null);
    if (added.length) setFiles((cur) => [...cur, ...added]);
    if (input.current) input.current.value = "";
  }

  const move = (i: number, d: -1 | 1) =>
    setFiles((cur) => {
      const j = i + d;
      if (j < 0 || j >= cur.length) return cur;
      const next = [...cur];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  const filesText = files.map((f) => `${f.id}|${f.name}`).join("\n");
  const docsText = picked.join(",");
  const pages = files.reduce((a, f) => a + f.pages, 0);
  const nothing = !files.length && !picked.length;
  const previewHref = `/api/fax/preview?${new URLSearchParams({ files: filesText, docs: docsText, ...(coverOn ? { cover: "1", coverSubject, coverBody, to, toName, store: storeId } : {}) }).toString()}`;

  return (
    <form action={sendFaxDocument} className="space-y-4" data-testid="fax-send-form">
      <NoEnterSubmit />
      <input type="hidden" name="key" value={sendKey} />
      <input type="hidden" name="back" value={back} />
      <input type="hidden" name="files" value={filesText} />
      <input type="hidden" name="docs" value={docsText} />
      <input type="hidden" name="customerId" value={initial.customerId} />
      <input type="hidden" name="orderIds" value={initial.orderId} />

      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
        {hideSuppliers ? (
          <input type="hidden" name="supplierId" value="" />
        ) : (
          <Field label="仕入先・協力業者から選ぶ" hint="選ぶと FAX 番号と宛名を入れます (FAX 番号の登録がある先だけ)">
            <Select
              name="supplierId"
              value={supplierId}
              onChange={(e) => {
                const s = suppliers.find((x) => x.id === e.target.value);
                setSupplierId(e.target.value);
                if (s) {
                  setTo(s.fax);
                  setToName(`${s.formalName ?? s.name} 御中`);
                }
              }}
            >
              <option value="">選ばない (番号を直接入れる)</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.fax})
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="送信先の FAX 番号" required>
          <Input name="to" value={to} onChange={(e) => setTo(e.target.value)} inputMode="tel" placeholder="例: 096-123-4567" required data-testid="fax-to" />
        </Field>
        <Field label="宛名">
          <Input name="toName" value={toName} onChange={(e) => setToName(e.target.value)} maxLength={100} placeholder="例: ○○工業 御中" />
        </Field>
      </div>
      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
        <Field label="件名・メモ" hint="送信の一覧に出ます (FAX には印字しません)" className="@3xl:col-span-2">
          <Input name="subject" defaultValue={initial.subject} maxLength={100} placeholder="例: 栄工業団地 会合の出欠のご回答" />
        </Field>
        {stores ? (
          <Field label="送信元の店舗">
            <Select name="storeId" value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <input type="hidden" name="storeId" value={initial.storeId} />
        )}
      </div>
      {(customerLabel || orderLabel) && (
        <p className="text-xs text-ink-3">
          ひも付け: {customerLabel && <>お客様 {customerLabel}</>} {orderLabel && <>· 案件 {orderLabel}</>}
        </p>
      )}

      <div className="rounded-xl border border-line bg-subtle/40 p-3" data-testid="fax-cover">
        <label className="flex items-center gap-2 text-sm font-medium text-ink">
          <input type="checkbox" checked={coverOn} onChange={(e) => setCoverOn(e.target.checked)} data-testid="fax-cover-on" />
          FAX 送付状 (頭紙) を 1 枚目に付ける
        </label>
        {coverOn && <input type="hidden" name="cover" value="1" />}
        {coverOn && (
          <div className="mt-3 grid grid-cols-1 gap-3">
            <p className="text-xs text-ink-3">宛先・送信元 (会社・店舗・TEL・FAX・担当)・日付・送信枚数 (本状を含む)・送付内容 (帳票の番号と金額) は自動で入ります。件名と本文は直せます。</p>
            <Field label="送付状の件名">
              <Input name="coverSubject" value={coverSubject} onChange={(e) => setCoverSubject(e.target.value)} maxLength={60} data-testid="fax-cover-subject" />
            </Field>
            <Field label="送付状の本文">
              <Textarea name="coverBody" value={coverBody} onChange={(e) => setCoverBody(e.target.value)} rows={5} maxLength={1200} data-testid="fax-cover-body" />
            </Field>
          </div>
        )}
      </div>

      {docs.length > 0 && (
        <div>
          <p className="label">システムの帳票</p>
          <div className="space-y-1">
            {docs.map((d) => (
              <label key={d.ref} className="flex items-center gap-2 text-sm text-ink-2">
                <input type="checkbox" checked={picked.includes(d.ref)} onChange={(e) => setPicked((cur) => (e.target.checked ? [...cur, d.ref] : cur.filter((x) => x !== d.ref)))} />
                <FileText className="h-4 w-4 text-ink-3" aria-hidden /> {d.label} (画面の PDF と同じ内容)
              </label>
            ))}
          </div>
        </div>
      )}

      <div
        data-testid="fax-drop"
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setOver(false);
          if (!busy) void add([...e.dataTransfer.files]);
        }}
        className={`rounded-xl border-2 border-dashed p-4 ${over ? "border-accent bg-accent-soft" : "border-line"}`}
      >
        <p className="label">PDF・写真</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={buttonClass("secondary", "sm")} onClick={() => input.current?.click()} disabled={Boolean(busy)}>
            <Upload className="mr-1 h-3.5 w-3.5" aria-hidden /> ファイル・写真を選ぶ
          </button>
          <span className="text-xs text-ink-3">{busy ? `取り込み中 ${busy.done} / ${busy.total}` : "ここにドラッグしても入れられます。写真は A4 に収めて送ります"}</span>
          <input ref={input} type="file" accept={ACCEPT} multiple hidden onChange={(e) => void add([...(e.target.files ?? [])])} aria-label="FAX で送るファイル" />
        </div>
        {files.length > 0 && (
          <ol className="mt-3 space-y-1">
            {files.map((f, i) => (
              <li key={f.id} className="flex items-center gap-2 text-sm">
                {f.contentType === "application/pdf" ? <FileText className="h-4 w-4 text-ink-3" aria-hidden /> : <ImageIcon className="h-4 w-4 text-ink-3" aria-hidden />}
                <span className="min-w-0 flex-1 truncate">
                  {i + 1}. {f.name} <span className="text-xs text-ink-3">({f.pages} ページ)</span>
                </span>
                <button type="button" onClick={() => move(i, -1)} disabled={i === 0} className="rounded p-1 text-ink-3 hover:bg-subtle disabled:opacity-30" aria-label="上へ">
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <button type="button" onClick={() => move(i, 1)} disabled={i === files.length - 1} className="rounded p-1 text-ink-3 hover:bg-subtle disabled:opacity-30" aria-label="下へ">
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
                <button type="button" onClick={() => setFiles((cur) => cur.filter((x) => x.id !== f.id))} className="rounded p-1 text-critical hover:bg-critical-soft" aria-label="外す">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
        <span className="text-xs text-ink-2">
          送る資料: {picked.length ? `帳票 ${picked.length} 件` : ""}
          {picked.length && files.length ? " + " : ""}
          {files.length ? `ファイル ${files.length} 件 (${pages} ページ)` : ""}
          {nothing ? "まだ選んでいません" : ""}
        </span>
        {!nothing && (
          <a href={previewHref} target="_blank" rel="noopener" className={buttonClass("ghost", "sm")} data-testid="fax-preview">
            送る内容を確かめる (PDF)
          </a>
        )}
      </div>
      <label className="flex items-start gap-2 text-sm text-ink-2">
        <input type="checkbox" name="confirmTo" className="mt-1" required data-testid="fax-confirm" />
        <span>送信先の FAX 番号 ({to || "未入力"}) と宛名を確かめました (番号の間違いは、ほかの方へ届いてしまいます)</span>
      </label>
      <div className="flex flex-wrap gap-2">
        {live && (
          <Button type="submit" name="mode" value="send" disabled={nothing || Boolean(busy)} data-testid="fax-send">
            FAX で送信する
          </Button>
        )}
        <Button type="submit" name="mode" value="manual" variant={live ? "secondary" : "primary"} disabled={nothing || Boolean(busy)} data-testid="fax-manual">
          FAX 機で送る (PDF を作って記録)
        </Button>
      </div>
    </form>
  );
}
