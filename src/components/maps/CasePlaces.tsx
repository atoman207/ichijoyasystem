"use client";

import { useState } from "react";
import clsx from "clsx";
import { Building2, ExternalLink, FileText, FileUp, HardHat, MapPin, Navigation, Pencil, TriangleAlert } from "lucide-react";
import Link from "@/components/ui/Link";
import { Button, buttonClass } from "@/components/ui";
import { setCaseSite } from "@/lib/actions/case-quick";
import { mapViewHref } from "@/lib/maps/links";
import type { PlaceSide, PlacesView } from "@/lib/maps/place-view-types";
import { CopyAddress } from "./CopyAddress";
import { MapDocUploader } from "./MapDocUploader";

/**
 * 現場住所・顧客住所と、それぞれの地図 (お客様のご要望 2026-12-01「■1 顧客住所と現場住所の管理」)
 * ------------------------------------------------------------
 * 案件・問い合わせ・見積・受注・予定・依頼の画面と、予定表の小さな画面で共通。
 * - 顧客住所と現場住所が違う案件は、オレンジの帯と「現場」「顧客」の色分けで一目で分かるようにし、両方の住所と地図 (Google マップ・経路・住宅地図) を並べる
 * - 現場住所の登録・変更と、現場・顧客それぞれの住宅地図の登録をこの欄で行う
 * - 現場住所の登録がなければ顧客住所を使う (1 行だけ)
 */

const SIDE_STYLE: Record<PlaceSide["key"], { box: string; chip: string; icon: typeof MapPin; short: string }> = {
  site: { box: "border-serious/50 bg-serious-soft/50", chip: "bg-[#c2410c] text-white", icon: HardHat, short: "現場" },
  other: { box: "border-serious/50 bg-serious-soft/50", chip: "bg-[#c2410c] text-white", icon: HardHat, short: "現場" },
  customer: { box: "border-info/40 bg-info-soft/60", chip: "bg-info-ink text-white", icon: Building2, short: "顧客" },
  event: { box: "border-warn/50 bg-warn-soft/60", chip: "bg-warn-ink text-white", icon: MapPin, short: "予定" },
};

function PlaceRow({ side, plain, backHref, zenrinUrl, anchor, onReload }: { side: PlaceSide; plain: boolean; backHref: string; zenrinUrl: string; anchor: string; onReload?: () => void }) {
  const [upload, setUpload] = useState(false);
  const [done, setDone] = useState("");
  const st = SIDE_STYLE[side.key];
  const Icon = st.icon;
  return (
    <div className={clsx("min-w-0 rounded-xl border px-3 py-2", plain ? "border-line bg-panel" : `border-2 ${st.box}`)} data-testid={`place-${side.key}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={clsx("inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-bold", plain ? "bg-subtle text-ink-2" : st.chip)}>
          <Icon className="h-3.5 w-3.5" aria-hidden />
          {side.label}
        </span>
        {side.hint && <span className="text-[11px] text-ink-2">{side.hint}</span>}
        {side.incomplete && <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[10px] text-warn-ink">番地なし・位置は目安</span>}
      </div>
      <p className="mt-1 text-sm font-semibold break-words text-ink">{side.address || <span className="font-normal text-ink-3">住所の登録なし</span>}</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {side.searchUrl && (
          <a href={side.searchUrl} target="_blank" rel="noreferrer" className={buttonClass("secondary", "sm")}>
            <MapPin />
            Google マップ
          </a>
        )}
        {side.directionsUrl && (
          <a href={side.directionsUrl} target="_blank" rel="noreferrer" className={buttonClass("primary", "sm")}>
            <Navigation />
            経路
          </a>
        )}
        {side.docs.map((d, i) => (
          // システムの画面の中で地図を開き、「元の画面に戻る」でこの画面に戻る (お客様のご要望 2026-11-24「①」)
          <Link key={d.id} href={mapViewHref(d.id, backHref)} className={buttonClass("secondary", "sm")} title={d.title}>
            <FileText />
            住宅地図{side.docs.length > 1 ? ` ${i + 1}` : ""}
          </Link>
        ))}
        {side.docs.length === 0 && side.canEdit && (
          <button type="button" onClick={() => setUpload((u) => !u)} aria-expanded={upload} className={buttonClass(upload ? "soft" : "secondary", "sm")} data-testid={`place-upload-${side.key}`}>
            <FileUp />
            住宅地図を登録
          </button>
        )}
        {side.docs.length === 0 && !side.canEdit && side.address && <span className="text-[11px] text-ink-3">住宅地図 未登録</span>}
        {side.placeHref && (
          <Link href={`${side.placeHref}?returnTo=${encodeURIComponent(backHref)}`} className="px-1 text-[11px] text-accent hover:underline">
            位置・地図の詳細
          </Link>
        )}
      </div>
      {done && <p className="mt-1 text-[11px] text-good-ink">{done}</p>}
      {upload && (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            <a href={zenrinUrl} target="_blank" rel="noreferrer" className={buttonClass("secondary", "sm")}>
              <MapPin />
              ゼンリン GIS で探す
              <ExternalLink className="h-3 w-3" />
            </a>
            <CopyAddress text={side.searchText || side.address} />
          </div>
          <MapDocUploader
            targetType={side.target.type}
            targetId={side.target.id}
            via={side.target.via}
            anchor={anchor}
            onDone={
              onReload
                ? (text) => {
                    setDone(text);
                    setUpload(false);
                    onReload();
                  }
                : undefined
            }
          />
        </div>
      )}
    </div>
  );
}

/** 現場住所の登録・変更 (案件の記録にそろえて保存: actions/case-quick.ts の setCaseSite) */
function SiteEdit({ view, returnTo }: { view: PlacesView; returnTo: string }) {
  const [open, setOpen] = useState(false);
  const edit = view.edit;
  if (!edit) return null;
  const missing = !edit.text;
  if (!edit.canEdit) return edit.lock ? <p className="mt-2 text-[11px] text-ink-3">{edit.lock}</p> : null;
  return (
    <div className="mt-2">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className={buttonClass(open ? "soft" : missing && view.corporate ? "primary" : "secondary", "sm")} data-testid="site-toggle">
        <Pencil />
        {open ? "閉じる" : missing ? "現場住所を登録" : "現場住所を変更"}
      </button>
      {open && (
        <form action={setCaseSite.bind(null, edit.caseId)} className="mt-2 space-y-1.5 rounded-xl border border-line bg-panel p-3" data-testid="site-form">
          <input type="hidden" name="returnTo" value={returnTo} />
          <label className="block">
            <span className="label">現場住所 (顧客住所と違うとき)</span>
            <input name="siteAddress" defaultValue={edit.text} maxLength={200} placeholder="例: 合志市須屋 123-4" className="field mt-1" aria-label="現場住所" />
          </label>
          <p className="text-[11px] leading-relaxed text-ink-3">予定表の町名・場所と地図は、この住所になります。顧客住所{view.customerAddress ? ` (${view.customerAddress})` : ""} はお客様の情報のままです。空にすると顧客住所を使います。</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm">
              現場住所を保存
            </Button>
            {!missing && (
              <Button type="submit" name="clear" value="1" variant="ghost" size="sm">
                登録を外す (顧客住所を使う)
              </Button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}

export function CasePlaces({ view, returnTo, anchor = "places", onReload, className }: { view: PlacesView; returnTo: string; anchor?: string; onReload?: () => void; className?: string }) {
  const differs = view.state === "differs";
  const shown = view.sides;
  const two = shown.length > 1;
  if (!shown.length && !view.edit?.canEdit) return null;
  return (
    <section id={anchor} aria-label="現場住所・顧客住所と地図" data-testid="case-places" data-state={view.state} className={clsx("@container scroll-mt-24", className)}>
      {differs && (
        <p className="mb-2 flex items-center gap-2 rounded-xl bg-[#c2410c] px-3 py-2 text-sm font-bold text-white" role="note" data-testid="places-differ">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
          {view.edit ? "現場住所と顧客住所が違います" : "予定の場所と顧客住所が違います"}
        </p>
      )}
      {view.state === "area" && <p className="mb-2 rounded-xl bg-warn-soft px-3 py-1.5 text-xs text-warn-ink">現場住所か顧客住所が地区までの登録 (番地なし) です。同じ地区のため、別の場所かどうかを確かめてください。</p>}
      {view.state === "unregistered" && view.corporate && view.edit && <p className="mb-2 rounded-xl bg-warn-soft px-3 py-1.5 text-xs font-medium text-warn-ink">業者からの依頼です。現場住所の登録がないため、顧客住所を使っています。現場が別の場所なら、現場住所を登録してください。</p>}
      {shown.length ? (
        <div className={clsx("grid grid-cols-1 gap-2", two && "@3xl:grid-cols-2")}>
          {shown.map((s, i) => (
            <PlaceRow key={`${s.key}-${i}`} side={s} plain={!two && view.state !== "differs"} backHref={onReload ? returnTo : `${returnTo}#${anchor}`} zenrinUrl={view.zenrinUrl} anchor={anchor} onReload={onReload} />
          ))}
        </div>
      ) : (
        <p className="text-xs text-ink-3">顧客住所・現場住所の登録がありません。</p>
      )}
      <SiteEdit view={view} returnTo={onReload ? returnTo : `${returnTo}#${anchor}`} />
    </section>
  );
}
