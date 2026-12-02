"use client";

import { useEffect, useRef, useState } from "react";
import type { CustomerBasicsView } from "@/lib/customer-basics-update";
import { loadCustomerBasics } from "@/lib/actions/quotes";
import { toKatakana } from "@/lib/kana";

/**
 * 見積の登録の画面の「お客様の情報の確認」(お客様のご要望 2026-12-02「■3 顧客情報の更新」)。
 * 同じフォームの「お客様」(select name=customerId) で選んだお客様の登録内容 (お名前・フリガナ・電話番号・住所) を出し、
 * 見積書から AI が読み取った内容と比べて、足りない・違う項目を知らせる。別の画面に移らずにこの欄で直すと、見積の登録と一緒に顧客情報を更新する。
 * - お名前・フリガナ・住所: 欄の値を直す (「見積書の…にする」で読み取った値を入れる)。登録と同じ値のままなら何も変えない
 * - 電話番号: 登録済みの番号は残したまま足す (見積書の番号が登録になければ、最初から「追加する電話番号」に入れる。違えば直す・空にする)
 * 送る値: custFor (どのお客様の欄か)・custName・custKana・custAddress・custAddPhone → createQuote → src/lib/customer-basics-update.ts の applyCustomerBasics
 */

export interface CustomerRead {
  name: string;
  kana: string;
  phone: string;
  address: string;
}

const squash = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "");
const digits = (s: string) => s.normalize("NFKC").replace(/[^0-9]/g, "");
/** 個人のお客様のお名前が名字だけのよう (空白なし・3 文字まで) */
const surnameOnly = (c: CustomerBasicsView) => !c.corporate && Boolean(c.name) && !/[\s　]/.test(c.name) && [...c.name].length <= 3;

export function QuoteCustomerCheck({ initial, read }: { initial?: CustomerBasicsView; read: CustomerRead }) {
  const ref = useRef<HTMLDivElement>(null);
  const [customerId, setCustomerId] = useState(initial?.id ?? "");
  const [loaded, setLoaded] = useState<Record<string, CustomerBasicsView | null>>(initial ? { [initial.id]: initial } : {});

  // 同じフォームのお客様の選択を見る
  useEffect(() => {
    const select = ref.current?.closest("form")?.querySelector<HTMLSelectElement>('select[name="customerId"]');
    if (!select) return;
    const onChange = () => setCustomerId(select.value);
    onChange();
    select.addEventListener("change", onChange);
    return () => select.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!customerId || loaded[customerId] !== undefined) return;
    let live = true;
    loadCustomerBasics(customerId)
      .then((r) => live && setLoaded((m) => ({ ...m, [customerId]: r })))
      .catch(() => live && setLoaded((m) => ({ ...m, [customerId]: null })));
    return () => {
      live = false;
    };
  }, [customerId, loaded]);

  const c = customerId ? loaded[customerId] : undefined;
  return (
    <div ref={ref} data-testid="quote-customer-check">
      {customerId && c === undefined && <p className="text-xs text-ink-3">お客様の登録内容を確かめています…</p>}
      {c && <Panel key={c.id} c={c} read={read} />}
    </div>
  );
}

function Panel({ c, read }: { c: CustomerBasicsView; read: CustomerRead }) {
  const readPhoneNew = Boolean(read.phone) && digits(read.phone).length >= 9 && !c.phones.some((p) => digits(p.phone) === digits(read.phone));
  const [name, setName] = useState(c.name);
  const [kana, setKana] = useState(c.kana);
  const [address, setAddress] = useState(c.address);
  const [phone, setPhone] = useState(readPhoneNew ? read.phone : "");
  const partial = surnameOnly(c);
  const nameDiff = Boolean(read.name) && squash(read.name) !== squash(c.name);
  const readKana = read.kana ? toKatakana(read.kana) : "";
  const kanaDiff = Boolean(readKana) && squash(readKana) !== squash(toKatakana(c.kana));
  const addressDiff = Boolean(read.address) && squash(read.address) !== squash(c.address);
  const flags = [partial && !nameDiff ? "お名前が名字だけ" : "", nameDiff ? "お名前" : "", kanaDiff ? (c.kana ? "フリガナ" : "フリガナが未登録") : "", readPhoneNew ? "電話番号 (登録にない番号)" : "", !c.address && read.address ? "住所が未登録" : ""].filter(Boolean);
  const changed = [name.trim() !== c.name && name.trim() ? "お名前" : "", kana.trim() !== c.kana && kana.trim() ? "フリガナ" : "", address.trim() !== c.address && address.trim() ? "住所" : "", phone.trim() ? "電話番号の追加" : ""].filter(Boolean);
  const useBtn = "rounded-md border border-accent/50 bg-panel px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft";
  const readLine = "mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-warn-ink";
  return (
    <div className={`rounded-xl border px-3 py-3 ${flags.length ? "border-warn/50 bg-warn-soft/40" : "border-line bg-subtle/40"}`}>
      <input type="hidden" name="custFor" value={c.id} />
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-sm font-semibold text-ink">お客様の情報の確認</span>
        <span className="font-mono text-[11px] text-ink-3">{c.code}</span>
        {flags.length > 0 ? (
          <span className="text-xs font-medium text-warn-ink" data-testid="cust-check-flags">
            確認してください: {flags.join("・")}
          </span>
        ) : (
          <span className="text-xs text-ink-3">登録内容です。違うところがあれば、この欄で直せます (見積の登録と一緒に顧客情報を更新します)。</span>
        )}
      </div>
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
        <label className="block">
          <span className="label">お名前</span>
          <input name="custName" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className="field" data-testid="cust-name" />
          {partial && !nameDiff && <span className="mt-1 block text-[11px] text-warn-ink">名字だけで登録されているようです。フルネームが分かれば、名字と名前の間にスペースを入れて直してください。</span>}
          {nameDiff && (
            <span className={readLine}>
              見積書のお名前: <span className="font-semibold">{read.name}</span>
              {squash(name) !== squash(read.name) && (
                <button type="button" className={useBtn} onClick={() => setName(read.name)} data-testid="cust-name-use">
                  見積書のお名前にする
                </button>
              )}
            </span>
          )}
        </label>
        <label className="block">
          <span className="label">フリガナ</span>
          <input name="custKana" value={kana} onChange={(e) => setKana(e.target.value)} maxLength={80} className="field" />
          {kanaDiff && (
            <span className={readLine}>
              見積書のフリガナ: <span className="font-semibold">{readKana}</span>
              {squash(toKatakana(kana)) !== squash(readKana) && (
                <button type="button" className={useBtn} onClick={() => setKana(readKana)}>
                  見積書のフリガナにする
                </button>
              )}
            </span>
          )}
        </label>
        <div>
          <span className="label">電話番号</span>
          <p className="text-sm text-ink" data-testid="cust-phones">
            {c.phones.length ? c.phones.map((p, i) => <span key={i} className="mr-3 inline-block">{p.phone}{p.label && p.label !== "電話番号" ? <span className="ml-1 text-[11px] text-ink-3">({p.label})</span> : null}</span>) : <span className="text-warn-ink">登録なし</span>}
          </p>
          <label className="mt-1.5 block">
            <span className="text-[11px] text-ink-2">追加する電話番号 (登録済みの番号は残します)</span>
            <input name="custAddPhone" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} inputMode="tel" placeholder="例: 090-1234-5678" className="field" data-testid="cust-add-phone" />
          </label>
          {readPhoneNew && (
            <span className={readLine}>
              {squash(phone) === squash(read.phone) ? (
                <>見積書の電話番号 <span className="font-semibold">{read.phone}</span> は登録にないため、追加します。番号を確かめてください (違えば直す・追加しないなら空に)。</>
              ) : (
                <>
                  見積書の電話番号: <span className="font-semibold">{read.phone}</span> (登録にない番号)
                  <button type="button" className={useBtn} onClick={() => setPhone(read.phone)}>
                    この番号を追加する
                  </button>
                </>
              )}
            </span>
          )}
        </div>
        <label className="block">
          <span className="label">住所</span>
          <input name="custAddress" value={address} onChange={(e) => setAddress(e.target.value)} maxLength={200} className="field" data-testid="cust-address" />
          {addressDiff && (
            <span className={readLine}>
              見積書の住所: <span className="font-semibold">{read.address}</span>
              {squash(address) !== squash(read.address) && (
                <button type="button" className={useBtn} onClick={() => setAddress(read.address)}>
                  お客様の住所にする
                </button>
              )}
              <span className="w-full text-ink-3">お客様の住所と別の現場 (ご実家など) のときは、このままにして下の「施工場所」に入れます。</span>
            </span>
          )}
        </label>
      </div>
      {changed.length > 0 && (
        <p className="mt-2 text-[11px] font-medium text-accent-ink" data-testid="cust-check-changed">
          見積の登録と一緒に、顧客情報の {changed.join("・")} を更新します (変更は履歴に残ります)。
        </p>
      )}
    </div>
  );
}
