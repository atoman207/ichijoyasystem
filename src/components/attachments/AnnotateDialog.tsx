"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Eraser, Hand, Hash, LoaderCircle, Maximize, Pencil, Save, Undo2, X, ZoomIn, ZoomOut } from "lucide-react";
import { prepareFile } from "./image-prep";
import { NUMBER_COLORS, NUMBER_SIZES, nextNumberOf, numberRadius, type NumberSize } from "@/lib/annotate-numbers";
import { ZOOM_MAX, ZOOM_MIN, anchorAt, clampZoom, fitSize, scrollFor, zoomLayout, type Box } from "@/lib/annotate-zoom";

/**
 * 登録済みの図面・写真に、スマートフォン・タブレットの画面で直接書き込んで保存する (お客様のご要望 2026-11-25「⑤」)
 * ------------------------------------------------------------
 * - ペン (赤・青・緑・黒、細・太) と「番号」(押した場所に ① ② ③ … を順に置く。襖・障子・網戸の番号を図面に振る)。1 つ前に戻す・全部消す
 * - 番号の色は赤・青・緑の 3 色。番号は色ごとに 1 から数える (例: 襖は赤の ①②…、障子は青の ①②…)。数字の大きさは 小・中・大・特大
 *   (お客様のご要望 2026-12-09「⑥」)
 * - 保存すると、書き込んだ画像を同じ記録の新しい写真として登録する (元の写真は残す。台帳の derivedFrom)。種類 (現場図面など) は元の写真と同じ
 * - 画面に合わせて表示し、書き込みは元の画像の大きさ (長い辺 2400px まで) で描く
 * - 拡大したまま番号・線を書ける (お客様のご要望 2026-12-21「■3」): 拡大・縮小のボタン、2 本指で広げる・動かす、
 *   Ctrl (Mac は ⌘) + ホイール。タッチの番号は指を離したときに置き (1 本指でなぞると画面を動かす)、「移動」でペン・マウスでも動かせる
 */

type Tool = "pen" | "number" | "move";
type Op = { kind: "line"; color: string; width: number; pts: [number, number][] } | { kind: "number"; color: string; n: number; x: number; y: number; r: number };

const PEN_COLORS = [...NUMBER_COLORS, { id: "#111827", label: "黒" }];
const MAX_SIDE = 2400;

function draw(ctx: CanvasRenderingContext2D, img: HTMLImageElement, ops: Op[], w: number, h: number) {
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  for (const op of ops) {
    if (op.kind === "line") {
      ctx.strokeStyle = op.color;
      ctx.lineWidth = op.width;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      op.pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      if (op.pts.length === 1) ctx.lineTo(op.pts[0][0] + 0.1, op.pts[0][1] + 0.1);
      ctx.stroke();
    } else {
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.strokeStyle = op.color;
      ctx.lineWidth = Math.max(2, op.r * 0.14);
      ctx.beginPath();
      ctx.arc(op.x, op.y, op.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = op.color;
      ctx.font = `bold ${Math.round(op.r * (op.n >= 10 ? 1.05 : 1.3))}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(op.n), op.x, op.y + op.r * 0.05);
    }
  }
}

export function AnnotateDialog({ attachmentId, rev = 0, fileName, parentType, parentId, onClose, onSaved }: { attachmentId: string; rev?: number; fileName: string; parentType: string; parentId: string; onClose: () => void; onSaved: (newId?: string) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [ops, setOps] = useState<Op[]>([]);
  const [tool, setTool] = useState<Tool>("number");
  const [color, setColor] = useState<string>(NUMBER_COLORS[0].id);
  const [numSize, setNumSize] = useState<NumberSize>("m");
  const [thick, setThick] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const live = useRef<Op | null>(null);
  // 拡大: 表示の枠の大きさ・拡大の倍率・倍率を変えたあとに合わせるスクロールの位置
  const scroller = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box>({ w: 0, h: 0 });
  const [zoom, setZoom] = useState(1);
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);
  // 枠の大きさが分かるまでは画像 (canvas) を置かない
  const shown = Boolean(size && box.w > 16 && box.h > 12);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number; a: { fx: number; fy: number } } | null>(null);
  const tap = useRef<{ id: number; cx: number; cy: number; pt: [number, number] } | null>(null);
  const pan = useRef<{ id: number; cx: number; cy: number; left: number; top: number } | null>(null);
  const gesture = useRef(false);

  // 元の画像を読む (同じサイトの /api/attachments/<ID>。権限はサーバーで確かめる)
  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      imgRef.current = img;
      setSize({ w: Math.round(img.naturalWidth * scale), h: Math.round(img.naturalHeight * scale) });
    };
    img.onerror = () => setError("画像を読み込めませんでした。");
    // v = 画像の版 (向きを回して保存したあとも、前の向きの画像を使わない)
    img.src = `/api/attachments/${encodeURIComponent(attachmentId)}?v=${rev}`;
  }, [attachmentId, rev]);

  useEffect(() => {
    const c = canvas.current;
    const img = imgRef.current;
    if (!c || !img || !size) return;
    const ctx = c.getContext("2d");
    if (ctx) draw(ctx, img, live.current ? [...ops, live.current] : ops, size.w, size.h);
  }, [ops, size, shown]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose, saving]);

  const base = size ? Math.max(size.w, size.h) : 1000;
  const lineWidth = Math.max(3, Math.round(base * (thick ? 0.009 : 0.004)));
  const radius = numberRadius(base, numSize);
  // 番号は黒を使わない (黒を選んでいたら赤にする)。色ごとに 1 から
  const numberColor = NUMBER_COLORS.some((c) => c.id === color) ? color : NUMBER_COLORS[0].id;
  const nextNumber = nextNumberOf(ops, numberColor);
  const colorChoices = tool === "number" ? NUMBER_COLORS : PEN_COLORS;

  const point = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * (size?.w ?? 1), ((e.clientY - r.top) / r.height) * (size?.h ?? 1)];
  };
  const redrawLive = () => {
    const c = canvas.current;
    const img = imgRef.current;
    const ctx = c?.getContext("2d");
    if (ctx && img && size) draw(ctx, img, live.current ? [...ops, live.current] : ops, size.w, size.h);
  };
  const fit = size ? fitSize(size, { w: Math.max(0, box.w - 16), h: Math.max(0, box.h - 12) }) : { w: 0, h: 0 };
  const lay = zoomLayout(fit, box, zoom);
  const view = useRef({ fit, box, zoom });
  useEffect(() => {
    view.current = { fit, box, zoom };
  });

  // 表示の枠の大きさ (画面を回したとき・ブラウザーの大きさを変えたときも)
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    const s = pendingScroll.current;
    if (!el || !s) return;
    pendingScroll.current = null;
    el.scrollLeft = s.left;
    el.scrollTop = s.top;
  }, [zoom]);

  /** 枠の中の点 (mx, my) を動かさずに倍率を変える */
  const zoomAt = (z: number, mx: number, my: number, a?: { fx: number; fy: number }) => {
    const el = scroller.current;
    if (!el) return;
    const v = view.current;
    const z1 = clampZoom(z);
    const anchor = a ?? anchorAt(v.fit, v.box, v.zoom, { left: el.scrollLeft, top: el.scrollTop }, mx, my);
    const s = scrollFor(v.fit, v.box, z1, anchor, mx, my);
    if (z1 === v.zoom) {
      el.scrollLeft = s.left;
      el.scrollTop = s.top;
      return;
    }
    pendingScroll.current = s;
    setZoom(z1);
  };
  const zoomStep = (f: number) => zoomAt(view.current.zoom * f, box.w / 2, box.h / 2);

  // パソコン: Ctrl (⌘) + ホイールで拡大・縮小 (ホイールだけなら上下に動かす)
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(view.current.zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const placeNumber = ([x, y]: [number, number]) => setOps((o) => [...o, { kind: "number", color: numberColor, n: nextNumberOf(o, numberColor), x, y, r: radius }]);

  const startPinch = () => {
    const el = scroller.current;
    const [p1, p2] = [...pointers.current.values()];
    if (!el || !p1 || !p2) return;
    if (live.current) {
      live.current = null;
      redrawLive();
    }
    tap.current = null;
    pan.current = null;
    const r = el.getBoundingClientRect();
    const v = view.current;
    pinch.current = {
      dist: Math.max(1, Math.hypot(p1.x - p2.x, p1.y - p2.y)),
      zoom: v.zoom,
      a: anchorAt(v.fit, v.box, v.zoom, { left: el.scrollLeft, top: el.scrollTop }, (p1.x + p2.x) / 2 - r.left, (p1.y + p2.y) / 2 - r.top),
    };
    gesture.current = true;
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!size) return;
    e.preventDefault();
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);
    if (pointers.current.size >= 2) {
      startPinch();
      return;
    }
    if (gesture.current) return;
    const el = scroller.current;
    if (tool === "move") {
      if (el) pan.current = { id: e.pointerId, cx: e.clientX, cy: e.clientY, left: el.scrollLeft, top: el.scrollTop };
      return;
    }
    if (tool === "number") {
      // マウスは押した場所にすぐ置く。指・ペンは離したときに置く (2 本指で拡大するときに番号を置かないように)
      if (e.pointerType === "mouse") placeNumber(point(e));
      else tap.current = { id: e.pointerId, cx: e.clientX, cy: e.clientY, pt: point(e) };
      return;
    }
    live.current = { kind: "line", color, width: lineWidth, pts: [point(e)] };
    redrawLive();
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    e.preventDefault();
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const el = scroller.current;
    if (pinch.current && pointers.current.size >= 2 && el) {
      const [p1, p2] = [...pointers.current.values()];
      const r = el.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(p1.x - p2.x, p1.y - p2.y));
      zoomAt(pinch.current.zoom * (dist / pinch.current.dist), (p1.x + p2.x) / 2 - r.left, (p1.y + p2.y) / 2 - r.top, pinch.current.a);
      return;
    }
    // 番号のときに 1 本指でなぞったら、番号を置かずに画面を動かす
    const t = tap.current;
    if (t && t.id === e.pointerId && Math.hypot(e.clientX - t.cx, e.clientY - t.cy) > 12 && el) {
      tap.current = null;
      pan.current = { id: e.pointerId, cx: t.cx, cy: t.cy, left: el.scrollLeft, top: el.scrollTop };
    }
    const p = pan.current;
    if (p && p.id === e.pointerId && el) {
      el.scrollLeft = p.left - (e.clientX - p.cx);
      el.scrollTop = p.top - (e.clientY - p.cy);
      return;
    }
    if (!live.current || live.current.kind !== "line") return;
    live.current.pts.push(point(e));
    redrawLive();
  };
  const onUp = (e: React.PointerEvent<HTMLCanvasElement>, cancel = false) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (gesture.current) {
      if (pointers.current.size === 0) gesture.current = false;
      return;
    }
    if (pan.current?.id === e.pointerId) pan.current = null;
    const t = tap.current;
    if (t && t.id === e.pointerId) {
      tap.current = null;
      if (!cancel) placeNumber(t.pt);
    }
    const op = live.current;
    live.current = null;
    if (op) setOps((o) => [...o, op]);
  };

  async function save() {
    const c = canvas.current;
    if (!c || !ops.length) return;
    setSaving(true);
    setError("");
    try {
      const blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/jpeg", 0.88));
      if (!blob) throw new Error("画像を作れませんでした。");
      const name = `${fileName.replace(/\.[^.]+$/, "")}_書き込み.jpg`;
      const p = await prepareFile(new File([blob], name, { type: "image/jpeg" }));
      const fd = new FormData();
      fd.set("parentType", parentType);
      fd.set("parentId", parentId);
      fd.set("derivedFrom", attachmentId);
      fd.set("file", p.file, p.file.name);
      if (p.thumb) fd.set("thumb", p.thumb, "thumb.jpg");
      if (p.width) fd.set("width", String(p.width));
      if (p.height) fd.set("height", String(p.height));
      const res = await fetch("/api/attachments", { method: "POST", body: fd });
      const body = res.headers.get("content-type")?.includes("application/json") ? ((await res.json()) as { ok: boolean; id?: string; error?: string }) : null;
      if (!body?.ok) throw new Error(body?.error ?? "保存できませんでした (ログインの有効期限が切れた可能性があります)。");
      onSaved(body.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存できませんでした。");
      setSaving(false);
    }
  }

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="図面・写真に書き込む" className="fixed inset-0 z-[60] flex flex-col bg-black/90 text-white" data-testid="annotate-dialog">
      <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 text-xs">
        <span className="mr-1 min-w-0 max-w-[40%] truncate text-sm font-medium">{fileName}</span>
        <div className="flex gap-1 rounded-lg bg-white/10 p-0.5">
          <button type="button" onClick={() => setTool("number")} aria-pressed={tool === "number"} className={clsx("inline-flex h-9 items-center gap-1 rounded-md px-2.5", tool === "number" ? "bg-white text-ink" : "hover:bg-white/20")} title="押した場所に番号を置く">
            <Hash className="h-4 w-4" aria-hidden />番号 (<span data-testid="annotate-next">{NUMBER_COLORS.find((c) => c.id === numberColor)?.label}{nextNumber}</span>)
          </button>
          <button type="button" onClick={() => setTool("pen")} aria-pressed={tool === "pen"} className={clsx("inline-flex h-9 items-center gap-1 rounded-md px-2.5", tool === "pen" ? "bg-white text-ink" : "hover:bg-white/20")}>
            <Pencil className="h-4 w-4" aria-hidden />ペン
          </button>
          <button type="button" onClick={() => setTool("move")} aria-pressed={tool === "move"} className={clsx("inline-flex h-9 items-center gap-1 rounded-md px-2.5", tool === "move" ? "bg-white text-ink" : "hover:bg-white/20")} title="なぞって拡大した図面を動かす" data-testid="annotate-move">
            <Hand className="h-4 w-4" aria-hidden />移動
          </button>
        </div>
        <div className="flex items-center gap-0.5 rounded-lg bg-white/10 p-0.5" role="group" aria-label="拡大">
          <button type="button" onClick={() => zoomStep(1 / 1.5)} disabled={zoom <= ZOOM_MIN} className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/20 disabled:opacity-40" aria-label="縮小" title="縮小" data-testid="annotate-zoom-out">
            <ZoomOut className="h-4 w-4" aria-hidden />
          </button>
          <span className="w-11 text-center tnum" data-testid="annotate-zoom">{Math.round(zoom * 100)}%</span>
          <button type="button" onClick={() => zoomStep(1.5)} disabled={zoom >= ZOOM_MAX} className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/20 disabled:opacity-40" aria-label="拡大" title="拡大 (2 本指で広げる・Ctrl + ホイールでも)" data-testid="annotate-zoom-in">
            <ZoomIn className="h-4 w-4" aria-hidden />
          </button>
          {zoom > 1 && (
            <button type="button" onClick={() => zoomAt(1, 0, 0, { fx: 0, fy: 0 })} className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-white/20" aria-label="全体を表示" title="全体を表示" data-testid="annotate-zoom-fit">
              <Maximize className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
        <div className="flex gap-1" role="radiogroup" aria-label="色">
          {colorChoices.map((c) => {
            const on = (tool === "number" ? numberColor : color) === c.id;
            return (
              <button key={c.id} type="button" role="radio" aria-checked={on} onClick={() => setColor(c.id)} className={clsx("h-8 min-w-8 rounded-full border-2 px-1 text-[10px] font-bold text-white", on ? "border-white" : "border-transparent")} style={{ background: c.id }} aria-label={c.label} data-testid={`annotate-color-${c.label}`}>
                {tool === "number" ? nextNumberOf(ops, c.id) : ""}
              </button>
            );
          })}
        </div>
        {tool === "number" && (
          <div className="flex gap-1 rounded-lg bg-white/10 p-0.5" role="radiogroup" aria-label="数字の大きさ">
            {NUMBER_SIZES.map((z) => (
              <button key={z.id} type="button" role="radio" aria-checked={numSize === z.id} onClick={() => setNumSize(z.id)} className={clsx("inline-flex h-8 items-center rounded-md px-2", numSize === z.id ? "bg-white text-ink" : "hover:bg-white/20")} data-testid={`annotate-size-${z.id}`}>
                {z.label}
              </button>
            ))}
          </div>
        )}
        {tool === "pen" && (
          <button type="button" onClick={() => setThick((t) => !t)} className="inline-flex h-9 items-center rounded-md bg-white/10 px-2.5 hover:bg-white/20">
            {thick ? "太い線" : "細い線"}
          </button>
        )}
        <button type="button" onClick={() => setOps((o) => o.slice(0, -1))} disabled={!ops.length} className="inline-flex h-9 items-center gap-1 rounded-md bg-white/10 px-2.5 hover:bg-white/20 disabled:opacity-40">
          <Undo2 className="h-4 w-4" aria-hidden />戻す
        </button>
        <button type="button" onClick={() => setOps([])} disabled={!ops.length} className="inline-flex h-9 items-center gap-1 rounded-md bg-white/10 px-2.5 hover:bg-white/20 disabled:opacity-40">
          <Eraser className="h-4 w-4" aria-hidden />全部消す
        </button>
        <span className="flex-1" />
        <button type="button" onClick={save} disabled={!ops.length || saving} className="inline-flex h-9 items-center gap-1 rounded-md bg-accent px-3 font-medium hover:bg-accent-hover disabled:opacity-50" data-testid="annotate-save">
          {saving ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <Save className="h-4 w-4" aria-hidden />}
          保存 (新しい写真として)
        </button>
        <button type="button" onClick={onClose} disabled={saving} className="inline-flex h-9 w-9 items-center justify-center rounded-md bg-white/10 hover:bg-white/20" aria-label="閉じる">
          <X className="h-5 w-5" aria-hidden />
        </button>
      </div>
      {error && <p className="mx-3 mb-2 rounded-lg bg-critical px-3 py-1.5 text-xs">{error}</p>}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto" style={{ touchAction: "none" }} data-testid="annotate-scroller">
        {size && shown ? (
          <div className="relative" style={{ width: Math.max(box.w, lay.w), height: Math.max(box.h, lay.h) }}>
            <canvas
              ref={canvas}
              width={size.w}
              height={size.h}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={(e) => onUp(e)}
              onPointerCancel={(e) => onUp(e, true)}
              className={clsx("absolute bg-white", tool === "move" && "cursor-grab")}
              style={{ touchAction: "none", left: lay.offX, top: lay.offY, width: lay.w, height: lay.h }}
              aria-label="書き込む場所 (指・ペンでなぞる / 番号は押した場所に置く / 2 本指で拡大)"
            />
          </div>
        ) : (
          !error && (
            <div className="flex h-full items-center justify-center">
              <LoaderCircle className="h-8 w-8 animate-spin text-white/70" aria-label="読み込み中" />
            </div>
          )
        )}
      </div>
      <p className="px-3 py-2 text-center text-[11px] text-white/60">「番号」で押した場所に ① ② ③ … を置けます (襖・障子・網戸の番号)。番号は色 (赤・青・緑) ごとに 1 から数え、数字の大きさは 小・中・大・特大 から選べます。図面は 2 本指で広げる・虫めがねのボタンで拡大したまま番号・線を書けます (1 本指でなぞる・「移動」で拡大した図面を動かす)。保存すると元の写真は残したまま、書き込んだ写真を新しく登録します。</p>
    </div>,
    document.body,
  );
}
