"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { Database, Material, MaterialKind, User } from "@/lib/db/types";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { canEditMgmt } from "@/lib/mgmt/access";
import { mgmtTablesMissing } from "@/lib/mgmt/tables";
import { lastClosedMonth, monthOf } from "@/lib/mgmt/close";
import { MATERIAL_KIND_LABEL, setMaterialCost } from "@/lib/mgmt/costing";
import { brandKey, tatamiCostDefaults } from "@/lib/mgmt/tatami-auto";
import { saveTatamiDefaults } from "@/lib/mgmt/tatami-defaults";
import { closeCostRequest, costRequests, newMaterialDraft, refreshCostRequests, reopenCostRequest, requestResolves, COST_REQUEST_KIND_LABEL, costRequestLabel, type CostRequest } from "@/lib/mgmt/cost-requests";
import { dokoTypeOf } from "@/lib/mgmt/doko";
import { isLiveMaterial } from "@/lib/mgmt/material-usable";

/**
 * 原価表の操作 (お客様のご要望 2026-12-06「■原価単価の変更・設定方法」「■原価の削除・復元」「③ 原価未設定の材料」)。本部・管理者 (canEditMgmt)
 * ------------------------------------------------------------
 * - 単価の変更: 一覧の「編集」でその場で保存 (1 件ずつ・まとめて)。単価は適用開始日つきの新しい行 (前の単価は履歴に残り、それより前の売上日の原価は変わらない)
 * - 削除: 一覧・選択肢・新しい案件の照合から外す (Material.deletedAt)。削除した日までの売上日の原価・集計は変えない。「元に戻す」で戻せる
 * - 原価未設定 (売上確定のときに登録した、原価表にない縁・畳床・明細の銘柄): 原価表の材料に結び付ける / 新しい材料として登録 / 決まった原価 / 対応不要
 * 画面は 管理会計 → マスタ (src/app/(app)/management/tab-masters.tsx)
 */

const BASE = "/management";
const MASTERS = `${BASE}?tab=masters`;

type Result = { ok: boolean; error?: string; message?: string };

class Refuse extends Error {}

const decimal = (v: string) => {
  const t = v.normalize("NFKC").replace(/[,\s円¥]/g, "");
  return /^\d+(\.\d{1,4})?$/.test(t) ? Number(t) : NaN;
};
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

async function guard(): Promise<User> {
  const user = await requireActionUser();
  if (!canEditMgmt(user)) throw new Refuse("原価表の変更は本部スタッフ・管理者が行います。");
  const missing = await mgmtTablesMissing();
  if (missing) throw new Refuse(missing);
  return user;
}

async function run(fn: (user: User) => Promise<string>): Promise<Result> {
  try {
    const user = await guard();
    const message = await fn(user);
    revalidatePath(BASE);
    return { ok: true, message };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, error: e.message };
    throw e;
  }
}

/** 月次確定した月にかかる適用開始日は断る */
function assertOpenMonth(db: Database, validFrom: string) {
  const lc = lastClosedMonth(db);
  if (lc && monthOf(validFrom) <= lc) throw new Refuse(`${lc} まで月次確定済みです。適用開始日は確定した月より後にしてください。`);
}

/**
 * 単価をその場で変える (一覧の「編集」・「まとめて編集」)。rows = 変えた材料だけ。適用開始日は共通 (空なら今日)
 */
export async function updateMaterialPrices(input: { rows: { materialId: string; unitCost: string; kind?: "provisional" | "standard" }[]; validFrom?: string; note?: string }): Promise<Result> {
  return run(async (user) => {
    const validFrom = (input.validFrom ?? "").trim() || toDateKey(new Date());
    if (!isDate(validFrom)) throw new Refuse("適用開始日を正しく入れてください。");
    const rows = (input.rows ?? []).slice(0, 500);
    if (!rows.length) throw new Refuse("単価を変えた材料がありません。");
    const note = String(input.note ?? "").trim().slice(0, 100) || undefined;
    let n = 0;
    await mutate((db) => {
      assertOpenMonth(db, validFrom);
      const now = nowIso();
      for (const r of rows) {
        const m = db.materials.find((x) => x.id === r.materialId);
        if (!m || m.deletedAt) throw new Refuse("材料が見つかりません (削除された材料は「元に戻す」してから単価を変えてください)。");
        const unitCost = decimal(String(r.unitCost ?? ""));
        if (!(unitCost >= 0)) throw new Refuse(`${m.name}: 単価は 0 以上の数 (小数 4 桁まで) で入れてください。`);
        const kind = r.kind === "provisional" || r.kind === "standard" ? r.kind : m.kind === "omote" ? "provisional" : "standard";
        const before = (db.materialCosts ?? []).filter((c) => c.materialId === m.id && c.validFrom <= validFrom && (!c.validTo || validFrom <= c.validTo)).sort((a, b) => b.validFrom.localeCompare(a.validFrom))[0];
        if (before && before.unitCost === unitCost && before.kind === kind) continue;
        const row = setMaterialCost(db, { materialId: m.id, unitCost, kind, validFrom, note }, user.id, newId("mc"), now);
        addAudit(db, {
          userId: user.id,
          action: "update",
          entity: "material_cost",
          entityId: row.id,
          entityLabel: m.name,
          summary: `${m.name} の単価 ${unitCost.toLocaleString("ja-JP")} 円 (${kind === "provisional" ? "仮原価" : "原価単価"}) ${validFrom} から`,
          changes: [
            { field: "unitCost", before: before?.unitCost ?? null, after: unitCost },
            { field: "validFrom", before: before?.validFrom ?? null, after: validFrom },
          ],
        });
        n++;
      }
      if (n) refreshCostRequests(db, user.id, now);
    });
    return n ? `${n} 件の単価を保存しました (${validFrom} から。前の単価は履歴に残り、それより前の売上日の原価は変わりません)。` : "単価は変わっていません。";
  });
}

/** 原価表から削除 (一覧・選択肢・新しい案件の照合から外す。削除した日までの売上日の原価・集計は変えない) */
export async function deleteMaterialAction(materialId: string): Promise<Result> {
  return run(async (user) => {
    let name = "";
    await mutate((db) => {
      const m = db.materials.find((x) => x.id === materialId);
      if (!m) throw new Refuse("材料が見つかりません。");
      if (m.deletedAt) throw new Refuse(`${m.name} はもう削除されています。`);
      const d = tatamiCostDefaults(db);
      if (d.heriId === m.id || d.dokoId === m.id) throw new Refuse(`${m.name} は「畳の材料原価の自動計算」の既定の${d.heriId === m.id ? "縁" : "畳床"}です。先に既定を変えてから削除してください。`);
      const today = toDateKey(new Date());
      const bom = (db.boms ?? []).find((b) => (!b.validTo || b.validTo >= today) && b.lines.some((l) => l.materialId === m.id || l.defaultMaterialId === m.id));
      if (bom) throw new Refuse(`${m.name} は材料構成「${bom.name}」で使っています。先に材料構成から外してください。`);
      const now = nowIso();
      m.deletedAt = now;
      m.deletedBy = user.id;
      m.updatedAt = now;
      name = m.name;
      addAudit(db, { userId: user.id, action: "update", entity: "material", entityId: m.id, entityLabel: m.name, summary: `原価表から削除: ${m.name} (${MATERIAL_KIND_LABEL[m.kind]})。削除した日までの売上日の原価は変わりません`, changes: [{ field: "deletedAt", before: null, after: now }] });
    });
    return `${name} を原価表から削除しました。これまでに売上確定した案件の原価・集計は変わりません。「削除した材料」から元に戻せます。`;
  });
}

/** 削除した材料を元に戻す */
export async function restoreMaterialAction(materialId: string): Promise<Result> {
  return run(async (user) => {
    let name = "";
    await mutate((db) => {
      const m = db.materials.find((x) => x.id === materialId);
      if (!m) throw new Refuse("材料が見つかりません。");
      if (!m.deletedAt) throw new Refuse(`${m.name} は削除されていません。`);
      const before = m.deletedAt;
      m.deletedAt = undefined;
      m.deletedBy = undefined;
      m.updatedAt = nowIso();
      name = m.name;
      addAudit(db, { userId: user.id, action: "update", entity: "material", entityId: m.id, entityLabel: m.name, summary: `原価表に元に戻す: ${m.name}`, changes: [{ field: "deletedAt", before, after: null }] });
      refreshCostRequests(db, user.id, m.updatedAt);
    });
    return `${name} を原価表に戻しました。`;
  });
}

/* ---------------- 原価未設定の記録 (フォーム。結果は画面の上の知らせ) ---------------- */

const KINDS_OF: Record<CostRequest["kind"], MaterialKind[]> = { heri: ["heri"], doko: ["doko"], omote: ["omote", "chem_omote"], other: ["omote", "chem_omote", "heri", "doko", "sub", "other"] };

function uniqueCode(db: Database, kind: MaterialKind): string {
  const prefix = kind.toUpperCase().replace("_", "-");
  for (let i = 1; i < 10000; i++) {
    const code = `${prefix}-N${String(i).padStart(3, "0")}`;
    if (!db.materials.some((m) => m.code === code)) return code;
  }
  return `${prefix}-${Date.now().toString(36)}`;
}

/** 読み替え「from = to」を足す (同じ言葉の前の読み替えは置き換える) */
function addAlias(db: Database, from: string, to: string, userId: string, now: string, note: string) {
  const list = (tatamiCostDefaults(db).aliases ?? []).filter((a) => brandKey(a.from) !== brandKey(from));
  const r = saveTatamiDefaults(db, { aliases: [...list, { from: from.slice(0, 40), to: to.slice(0, 40) }] }, userId, now, note);
  if (r.errors.length) throw new Refuse(r.errors.join(" "));
}

/** 原価未設定の記録の対応 (mode = link 原価表の材料に結び付ける / new 新しい材料として登録 / fixed 決まった原価 / dismiss 対応不要 / reopen 未対応に戻す) */
export async function resolveCostRequest(fd: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(fd, "back"), MASTERS);
  if (!canEditMgmt(user)) fail(back, "原価の設定は本部スタッフ・管理者が行います。");
  const missing = await mgmtTablesMissing();
  if (missing) fail(back, missing);
  const id = str(fd, "id");
  const mode = str(fd, "mode");
  let msg = "";
  try {
    await mutate((db) => {
      const r = costRequests(db).find((x) => x.id === id);
      if (!r) throw new Refuse("原価未設定の記録が見つかりません。");
      const label = costRequestLabel(r);
      const now = nowIso();
      const note = ` (原価未設定「${label}」の対応)`;
      if (mode === "reopen") {
        if (r.status !== "dismissed") throw new Refuse("対応不要にした記録だけ未対応に戻せます。");
        reopenCostRequest(db, r.id, user.id, now);
        addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: r.id, entityLabel: label, summary: `原価未設定「${label}」を未対応に戻す` });
        msg = `「${label}」を未対応に戻しました。`;
        return;
      }
      if (r.status !== "open") throw new Refuse("この記録はもう対応済みです。");
      if (mode === "dismiss") {
        const reason = str(fd, "reason").slice(0, 200);
        if (!reason) throw new Refuse("対応不要にする理由を書いてください (例: 入力の誤り・材料を使わない明細)。");
        closeCostRequest(db, r.id, { status: "dismissed", reason }, user.id, now);
        addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: r.id, entityLabel: label, summary: `原価未設定「${label}」を対応不要に (${reason})` });
        msg = `「${label}」を対応不要にしました。`;
        return;
      }
      const unitRaw = str(fd, "unitCost");
      const unitCost = unitRaw ? decimal(unitRaw) : undefined;
      if (unitRaw && !(unitCost! >= 0)) throw new Refuse("単価は 0 以上の数 (小数 4 桁まで) で入れてください。");
      const firstSale = r.uses.map((u) => u.salesDate).filter((d): d is string => Boolean(d)).sort()[0];
      const validFrom = str(fd, "validFrom") || firstSale || toDateKey(new Date());
      if (!isDate(validFrom)) throw new Refuse("適用開始日を正しく入れてください。");
      const costKind: "provisional" | "standard" = str(fd, "costKind") === "provisional" ? "provisional" : "standard";
      const word = (str(fd, "word") || r.text).slice(0, 40);
      if (mode === "fixed") {
        if (unitCost === undefined) throw new Refuse("1 つあたりの原価を入れてください。");
        const list = (tatamiCostDefaults(db).fixed ?? []).filter((f) => brandKey(f.word) !== brandKey(word));
        const s = saveTatamiDefaults(db, { fixed: [...list, { word, unitCost }] }, user.id, now, note);
        if (s.errors.length) throw new Refuse(s.errors.join(" "));
        closeCostRequest(db, r.id, { status: "resolved", how: "fixed" }, user.id, now);
        msg = `「${word}」を決まった原価 (1 つ ${unitCost.toLocaleString("ja-JP")} 円) として登録しました。品名にこの言葉がある明細は次から自動で計算します。`;
        return;
      }
      let m: Material | undefined;
      if (mode === "link") {
        m = db.materials.find((x) => x.id === str(fd, "materialId"));
        if (!m || !isLiveMaterial(m) || !KINDS_OF[r.kind].includes(m.kind)) throw new Refuse(`結び付ける${COST_REQUEST_KIND_LABEL[r.kind]}を原価表から選んでください。`);
        if (unitCost !== undefined) {
          assertOpenMonth(db, validFrom);
          const row = setMaterialCost(db, { materialId: m.id, unitCost, kind: costKind, validFrom, note: `原価未設定「${label}」` }, user.id, newId("mc"), now);
          addAudit(db, { userId: user.id, action: "update", entity: "material_cost", entityId: row.id, entityLabel: m.name, summary: `${m.name} の単価 ${unitCost.toLocaleString("ja-JP")} 円 ${validFrom} から${note}` });
        }
      } else if (mode === "new") {
        if (unitCost === undefined) throw new Refuse("単価を入れてください (新しい材料として原価表に登録します)。");
        assertOpenMonth(db, validFrom);
        const draft = newMaterialDraft(r);
        const name = (str(fd, "name") || draft.name).slice(0, 80);
        if (!name) throw new Refuse("材料の名前を入れてください。");
        const kindIn = str(fd, "kind") as MaterialKind;
        const kind: MaterialKind = KINDS_OF[r.kind].includes(kindIn) ? kindIn : draft.kind;
        if (db.materials.some((x) => isLiveMaterial(x) && x.kind === kind && brandKey(x.name) === brandKey(name))) throw new Refuse(`原価表に同じ名前の${MATERIAL_KIND_LABEL[kind]}「${name}」があります。「原価表の材料に結び付ける」から選んでください。`);
        const size = str(fd, "size") || draft.size;
        const thicknessRaw = str(fd, "thickness");
        const thickness = thicknessRaw ? decimal(thicknessRaw) : draft.thickness;
        if (thicknessRaw && !(thickness! > 0)) throw new Refuse("厚みは mm の数で入れてください。");
        m = {
          id: newId("mat"),
          code: uniqueCode(db, kind),
          name,
          kind,
          ...(kind === "doko" ? { spec: draft.spec ?? r.doko?.type, size: size || undefined, thickness: thickness || undefined } : {}),
          unit: "枚",
          itemCategory: "tatami",
          active: true,
          note: `原価未設定「${label}」から登録`,
          createdAt: now,
          updatedAt: now,
        } as Material;
        db.materials.push(m);
        addAudit(db, { userId: user.id, action: "create", entity: "material", entityId: m.id, entityLabel: m.name, summary: `材料 ${m.code} ${m.name} (${MATERIAL_KIND_LABEL[kind]}) を原価表に登録${note}` });
        const row = setMaterialCost(db, { materialId: m.id, unitCost, kind: costKind, validFrom, note: `原価未設定「${label}」` }, user.id, newId("mc"), now);
        addAudit(db, { userId: user.id, action: "update", entity: "material_cost", entityId: row.id, entityLabel: m.name, summary: `${m.name} の単価 ${unitCost.toLocaleString("ja-JP")} 円 ${validFrom} から${note}` });
        if (kind === "doko" && r.doko?.type && dokoTypeOf(m) !== r.doko.type) {
          // 名前から種別が読めないとき (「床暖房用」の名前を変えたなど) は仕様に種別を書く
          m.spec = r.doko.type;
        }
      } else throw new Refuse("対応を選んでください。");
      // 入力した言葉で次から決まるように、読み替えを足す (名前と同じなら要らない)
      const from = r.kind === "omote" || r.kind === "other" ? word : r.text;
      if (!requestResolves(db, { ...r, text: from })) addAlias(db, from, m.name, user.id, now, note);
      closeCostRequest(db, r.id, { status: "resolved", how: mode === "new" ? "new" : "link", materialId: m.id }, user.id, now);
      refreshCostRequests(db, user.id, now);
      msg = `「${label}」を${mode === "new" ? "新しい材料として原価表に登録" : `原価表の「${m.name}」に結び付け`}ました。この${COST_REQUEST_KIND_LABEL[r.kind]}は次から自動で原価を計算します (登録した案件の原価にも反映します)。`;
    });
  } catch (e) {
    if (e instanceof Refuse) fail(back, e.message);
    throw e;
  }
  revalidatePath(BASE);
  redirect(withMsg(back, msg));
}

