import "server-only";
import { addAudit, nowIso } from "@/lib/db/store";
import type { Approval, AuditChange, Database, User } from "@/lib/db/types";
import { NO_APPROVAL_TYPES, skipsApproval } from "@/lib/auth/permissions";
import { APPROVAL_TYPE_LABEL, INQUIRY_STATUS } from "@/lib/constants";
import { removeUpcomingOrderEvents, syncOrderEvent } from "@/lib/db/schedule";
import { followMovedEvents, syncHandoverEvents } from "@/lib/db/handover-events";
import { cleanHandovers, handoverChangeLines, sameHandovers } from "@/lib/handover";
import { fieldLabel, fieldValue } from "@/lib/field-labels";
import { fail } from "@/lib/actions/guards";
import { propagateCustomerAddress } from "@/lib/maps/store";
import { closedReason } from "@/lib/mgmt/close";
import { applyCaseStoreChange, caseChainOf, storeChangeBlocker } from "@/lib/case-store";
import { applyInternalOrderAfterStoreChange, clearInternalOrderAfterStoreChange } from "@/lib/internal-order-store";
import { applyInquiryDelete, inquiryDeleteBlocker } from "@/lib/inquiry-delete";
import { applyCaseDelete, caseDeletePlan } from "@/lib/case-delete";
import { detachFromOtherCustomerCase, moveInquiryToCustomer, moveWholeCaseToCustomer, wholeCaseOf, wholeCaseRelinkBlocker } from "@/lib/customer-link";
import { approvalMergeTarget, customerDeleteBlocker } from "@/lib/customer-delete";
import { runCustomerDelete } from "@/lib/customer-delete-run";
import { approvalSettings, manYen } from "@/lib/approval-rules";
import { addChangeNotice, caseTarget, noticeLines, quoteItemLines } from "@/lib/change-notices";
import { amendBlockedByInvoice, syncInvoiceToOrder } from "@/lib/invoice-sync";
import { followTitle } from "@/lib/doc-title-sync";
import { syncCustomerRequests } from "@/lib/inquiry-request-sync";

/**
 * 承認の反映 (承認・差戻し・却下で申請の対象を変える処理)
 * - 承認者の判断 (src/lib/actions/approvals.ts の decideApproval) と、管理者の申請の承認の省略 (settleOwnApproval) で共通
 * - Server Action のファイルには同期の関数を置けないため、ここに分けている
 */

export type Decision = "approved" | "returned" | "rejected";

/**
 * 承認の判断を反映する (承認 / 差戻し / 却下)
 * - 承認: 申請の内容を反映する
 * - 差戻し: 申請者へ戻す。修正して再申請できる状態にする (見積・経費は下書き・差戻し、受注は「契約差戻し」、仕入は「照会中」)
 * - 却下: 申請を認めない。経費は「却下」(再申請不可)、仕入は「支払却下」、受注 (契約) はキャンセル、見積は下書きに戻す
 */
export function applyDecision(db: Database, a: Approval, decision: Decision, userId: string, comment: string, back: string) {
  const now = nowIso();
  const word = decision === "approved" ? "承認" : decision === "returned" ? "差戻し" : "却下";
  const note = comment ? ` (${comment})` : "";
  const action = decision === "approved" ? "approve" : "reject";
  // 承認不要の登録 (見積の確定・受注の登録。permissions.ts の NO_APPROVAL_TYPES) を登録した本人がその場で確定したとき (settleOwnApproval)。
  // 登録の変更履歴に「確定 (承認不要)」を残しているので、「承認」の行は重ねない
  const selfConfirmed = decision === "approved" && a.requestedBy === userId && NO_APPROVAL_TYPES.includes(a.type);
  switch (a.type) {
    case "quote": {
      const q = db.quotes.find((x) => x.id === a.targetId);
      if (!q) return;
      if (decision === "approved") {
        q.status = "approved";
        q.approvedBy = userId;
        q.approvedAt = now;
        // 現場で手書きの見積書をお渡し済み → 承認と同時に「送付済 (手渡し)」にする
        if (q.handedOver) {
          q.status = "sent";
          q.sentVia = "visit";
          q.issuedAt = q.issuedAt ?? now.slice(0, 10);
          db.commLogs.push({ id: `cl_${Date.now()}`, customerId: q.customerId, storeId: q.storeId, channel: "visit", direction: "outbound", subject: `お見積書 ${q.number}`, body: `現場で手書きの見積書 (合計 ¥${q.total.toLocaleString("ja-JP")}) をお渡し済み。システムの見積として承認しました。`, at: now, userId, relatedType: "quote", relatedId: q.id });
        }
      } else {
        q.status = "draft";
      }
      q.updatedAt = now;
      if (!selfConfirmed) addAudit(db, { userId, action, entity: "quote", entityId: q.id, entityLabel: q.number, summary: decision === "approved" ? "見積を承認" : `見積を${word}${note}`, storeId: q.storeId });
      break;
    }
    case "quote_amend": {
      const q = db.quotes.find((x) => x.id === a.targetId);
      if (!q || !q.pendingChange) return;
      const before = q.total;
      if (decision === "approved") {
        const pc = q.pendingChange;
        // 変更前の版を残す (版の履歴・旧版の PDF 用)
        q.revisions = [
          ...(q.revisions ?? []),
          {
            version: q.version,
            title: q.title,
            items: q.items,
            taxIncluded: q.taxIncluded,
            taxExempt: q.taxExempt,
            subtotal: q.subtotal,
            discount: q.discount,
            tax: q.tax,
            total: q.total,
            workDetails: q.workDetails,
            notes: q.notes,
            validUntil: q.validUntil,
            approvedBy: q.approvedBy,
            approvedAt: q.approvedAt,
            changeReason: pc.reason,
            changeRequestedBy: pc.requestedBy,
            changeApprovedBy: userId,
            replacedAt: now,
          },
        ];
        const beforeTitle = q.title;
        const beforeWork = q.workDetails ?? "";
        q.items = pc.items;
        q.discount = pc.discount;
        q.subtotal = pc.subtotal;
        q.tax = pc.tax;
        q.total = pc.total;
        if (pc.title !== undefined && pc.title) q.title = pc.title;
        if (pc.taxIncluded !== undefined) q.taxIncluded = pc.taxIncluded || undefined;
        // 非課税: 申請に書かれていれば反映 (以前の申請は taxExempt がない = 変えない。内税・外税の申請なら外す)
        if (pc.taxExempt !== undefined) q.taxExempt = pc.taxExempt || undefined;
        else if (pc.taxIncluded) q.taxExempt = undefined;
        if (pc.workDetails !== undefined) q.workDetails = pc.workDetails || undefined;
        if (pc.notes !== undefined) q.notes = pc.notes || undefined;
        q.version += 1;
        q.approvedBy = userId;
        q.approvedAt = now;
        // 受注済みなら受注金額・施工内容も連動 (受注側で施工内容を書き換えていた場合は残す)
        const o = db.orders.find((x) => x.quoteId === q.id && x.status !== "cancelled");
        if (o) {
          const notes: string[] = [];
          if (o.total !== q.total) notes.push(`受注金額を ¥${before.toLocaleString("ja-JP")} → ¥${q.total.toLocaleString("ja-JP")} に更新`);
          o.total = q.total;
          if (q.title !== beforeTitle && o.title === beforeTitle) {
            o.title = q.title;
            const followed = followTitle(db, { orderId: o.id }, beforeTitle, q.title, now);
            notes.push(`件名を「${q.title}」に変更${followed.length ? ` (${followed.join("・")}も)` : ""}`);
          }
          if ((q.workDetails ?? "") !== beforeWork && (o.workDetails ?? "") === beforeWork) {
            o.workDetails = q.workDetails;
            notes.push("施工内容を見積の第" + q.version + "版に合わせて更新");
          }
          // 売上確定のあとの修正: 受注 1 件の請求書も同じ明細・金額に直す (お客様のご要望 2026-11-27「■1」。入金の記録・まとめ請求は前に断っている)
          const invNo = syncInvoiceToOrder(db, o, userId, pc.reason);
          if (invNo) notes.push(`請求書 ${invNo} の明細・金額も変更`);
          o.updatedAt = now;
          o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "change", body: `見積 ${q.number} 第${q.version}版の承認により${notes.length ? notes.join("、") : "内容を更新"} (理由: ${pc.reason})` });
        }
        const changes: AuditChange[] = [{ field: "total", before, after: q.total }];
        if (q.title !== beforeTitle) changes.push({ field: "title", before: beforeTitle, after: q.title });
        // 担当店舗・本部・管理者へのお知らせ (明細の追加・削除・数量・単価と合計。変更した人 = 申請者)
        const beforeItems = q.revisions[q.revisions.length - 1]?.items ?? [];
        addChangeNotice(db, a.requestedBy, caseTarget(db, q.id), q.total !== before ? "明細・金額の変更" : "明細・仕様の変更", [
          ...quoteItemLines(beforeItems, q.items),
          ...(q.total !== before ? [{ label: "合計 (税込)", before: `¥${before.toLocaleString("ja-JP")}`, after: `¥${q.total.toLocaleString("ja-JP")}` }] : []),
          ...(q.title !== beforeTitle ? [{ label: "件名", before: beforeTitle, after: q.title }] : []),
          ...((q.workDetails ?? "") !== beforeWork ? [{ label: "施工内容", before: beforeWork || "(なし)", after: q.workDetails || "(なし)" }] : []),
          { label: "理由", before: "", after: pc.reason },
          ...(userId !== a.requestedBy ? [{ label: "承認", before: "", after: db.users.find((u) => u.id === userId)?.name ?? "-" }] : []),
        ], { href: `/quotes/${q.id}` });
        addAudit(db, { userId, action: "approve", entity: "quote", entityId: q.id, entityLabel: q.number, summary: `見積の変更を承認 (第${q.version}版。理由: ${pc.reason})`, storeId: q.storeId, changes });
      } else {
        addAudit(db, { userId, action: "reject", entity: "quote", entityId: q.id, entityLabel: q.number, summary: `見積の変更を${word}${note}`, storeId: q.storeId });
      }
      q.pendingChange = undefined;
      q.updatedAt = now;
      break;
    }
    case "order": {
      const o = db.orders.find((x) => x.id === a.targetId);
      if (!o) return;
      if (decision === "approved") {
        o.status = o.scheduledStart ? "scheduled" : "confirmed";
        o.approvedBy = userId;
        const q = db.quotes.find((x) => x.id === o.quoteId);
        if (q) {
          // 現場で受注 (見積の承認の前に受注を登録。お客様のご要望 2026-11-25「③」): 契約の承認で見積の承認も済ませる
          const qa = db.approvals.find((x) => x.type === "quote" && x.targetId === q.id && x.status === "pending");
          if (qa) {
            qa.status = "approved";
            qa.decidedBy = userId;
            qa.decidedAt = now;
            qa.decisionComment = "受注 (契約) の承認とあわせて承認";
          }
          if (!q.approvedAt) {
            q.approvedBy = userId;
            q.approvedAt = now;
          }
          q.status = "accepted";
          q.updatedAt = now;
          const inq = db.inquiries.find((x) => x.id === q.inquiryId);
          if (inq) inq.status = "won";
        }
        o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "note", body: selfConfirmed ? "契約を確定しました (承認は不要です)。施工日の調整・材料手配を進めてください。" : "契約が承認されました。施工日の調整・材料手配を進めてください。" });
        // 受注登録時に施工予定日があれば、予定表の施工予定を確定状態で保つ
        if (o.scheduledStart) syncOrderEvent(db, o, userId);
      } else if (decision === "returned") {
        // 差戻し: 受注は残し、内容を見直して再申請できるようにする (施工予定の仮押さえも残す)
        o.status = "returned";
        o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "note", body: `契約承認が差し戻されました${note}。内容を見直して再申請してください。` });
      } else {
        o.status = "cancelled";
        o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "note", body: `契約承認が却下されました${note}` });
        removeUpcomingOrderEvents(db, o.id);
        releaseQuoteFromOrder(db, o.id);
      }
      o.updatedAt = now;
      if (!selfConfirmed) addAudit(db, { userId, action, entity: "order", entityId: o.id, entityLabel: o.number, summary: decision === "approved" ? "受注 (契約) を承認" : `受注 (契約) を${word}${note}`, storeId: o.storeId });
      break;
    }
    case "expense": {
      const e = db.expenses.find((x) => x.id === a.targetId);
      if (!e) return;
      e.status = decision === "approved" ? "approved" : decision === "returned" ? "rejected" : "denied";
      if (decision === "approved") {
        e.approvedBy = userId;
        e.approvedAt = now;
      }
      e.updatedAt = now;
      addAudit(db, { userId, action, entity: "expense", entityId: e.id, entityLabel: e.number, summary: decision === "approved" ? "経費を承認" : `経費を${word}${note}`, storeId: e.storeId });
      break;
    }
    case "purchase": {
      const p = db.purchases.find((x) => x.id === a.targetId);
      if (!p) return;
      p.status = decision === "approved" ? "approved" : decision === "returned" ? "disputed" : "rejected";
      if (decision === "approved") p.approvedBy = userId;
      p.updatedAt = now;
      addAudit(db, { userId, action, entity: "purchase", entityId: p.id, entityLabel: p.number, summary: decision === "approved" ? "仕入請求書の支払を承認" : decision === "returned" ? `支払依頼を差戻し (照会中)${note}` : `支払依頼を却下${note}`, storeId: p.storeId });
      break;
    }
    case "order_change": {
      const o = db.orders.find((x) => x.id === a.targetId);
      if (!o) return;
      if (decision === "approved") {
        assertUnchanged("order", o as unknown as Record<string, unknown>, a.changes ?? [], back);
        if (a.changes?.some((c) => c.field === "total")) {
          if (o.quoteId) fail(back, "見積から作った受注の金額は、見積の金額変更で直します。この申請は却下してください。");
          const blocked = amendBlockedByInvoice(db, { orderId: o.id });
          if (blocked) fail(back, blocked);
        }
        // 売上計上日の変更: 申請のあとに管理会計で月次確定した月にはかけない (src/lib/mgmt/close.ts)
        const sales = a.changes?.find((c) => c.field === "salesDate");
        if (sales) {
          for (const d of [sales.before, sales.after]) {
            const closed = typeof d === "string" ? closedReason(db, d, "売上計上日の変更") : null;
            if (closed) fail(back, closed);
          }
        }
        applyChanges(o as unknown as Record<string, unknown>, a.changes ?? []);
        o.updatedAt = now;
        // 契約金額の変更: 受注 1 件の請求書 (入金前) も同じ金額に直す (お客様のご要望 2026-11-27「■1」)
        const invNo = a.changes?.some((c) => c.field === "total") ? syncInvoiceToOrder(db, o, userId, a.requestComment ?? "契約金額の変更") : undefined;
        o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "change", body: `契約内容の変更が承認されました: ${describe("order", a.changes ?? [])}${invNo ? ` (請求書 ${invNo} の金額も変更)` : ""}` });
        addChangeNotice(db, a.requestedBy, caseTarget(db, o.id), "契約内容の変更", [...noticeLines(db, "order", a.changes), ...(a.requestComment ? [{ label: "理由", before: "", after: a.requestComment }] : []), ...(userId !== a.requestedBy ? [{ label: "承認", before: "", after: db.users.find((u) => u.id === userId)?.name ?? "-" }] : [])]);
        addAudit(db, { userId, action: "approve", entity: "order", entityId: o.id, entityLabel: o.number, summary: `契約内容の変更を承認 (${(a.changes ?? []).map((c) => fieldLabel("order", c.field)).join("・")})`, storeId: o.storeId, changes: a.changes });
      } else {
        addAudit(db, { userId, action: "reject", entity: "order", entityId: o.id, entityLabel: o.number, summary: `契約内容の変更を${word}${note}`, storeId: o.storeId });
      }
      break;
    }
    case "handover_change": {
      // 受注の引取日・納品日 (品目ごと) の変更 (src/lib/handover.ts)。承認で日程を置き換え、予定表の予定も動かす
      const o = db.orders.find((x) => x.id === a.targetId);
      if (!o) return;
      const change = a.changes?.find((c) => c.field === "handovers");
      const lines = change ? handoverChangeLines(change.before, change.after) : [];
      if (decision === "approved" && change) {
        if (o.status === "cancelled") fail(back, "キャンセルした受注のため、日程の変更を反映できません。この申請は却下してください。");
        if (!sameHandovers(o.handovers ?? [], change.before)) fail(back, "申請のあとに引取・納品の日程が変更されています。古い内容で上書きしないよう、この申請は差し戻して出し直してください。");
        o.handovers = cleanHandovers(change.after).rows;
        const { moved } = syncHandoverEvents(db, o, userId);
        const follow = followMovedEvents(db, db.users.find((u) => u.id === userId), moved);
        o.updatedAt = now;
        o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "change", body: `引取・納品日の変更が承認されました: ${lines.join(" / ")}${follow.length ? ` (${follow.join(" ")})` : ""}` });
        addChangeNotice(db, a.requestedBy, caseTarget(db, o.id), "引取・納品の日程の変更", lines.map((t) => ({ label: "日程", before: "", after: t })));
        addAudit(db, { userId, action: "approve", entity: "order", entityId: o.id, entityLabel: o.number, summary: `引取・納品日の変更を承認 (${lines.join(" / ").slice(0, 150)})`, storeId: o.storeId, changes: a.changes });
      } else {
        o.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "change", body: `引取・納品日の変更が${word}されました${note}: ${lines.join(" / ")} (予定表は前の日程のままです)` });
        o.updatedAt = now;
        addAudit(db, { userId, action: "reject", entity: "order", entityId: o.id, entityLabel: o.number, summary: `引取・納品日の変更を${word}${note}`, storeId: o.storeId });
      }
      break;
    }
    case "customer_change": {
      const c = db.customers.find((x) => x.id === a.targetId);
      if (!c) return;
      if (decision === "approved") {
        assertUnchanged("customer", c as unknown as Record<string, unknown>, a.changes ?? [], back);
        const beforeAddress = c.address;
        const beforeName = c.name;
        applyChanges(c as unknown as Record<string, unknown>, a.changes ?? []);
        c.updatedAt = now;
        // お名前の変更: このお客様の問い合わせの依頼 (チャットの件名) のお名前もそろえる (お客様のご要望 2026-12-07「■1」)
        if (beforeName !== c.name) syncCustomerRequests(db, c.id, beforeName, userId, now);
        // 住所の変更の承認: 施工場所がお客様の住所と同じ進行中の受注と、お客様の場所に合わせている今後の予定にも反映する
        if (beforeAddress !== c.address) propagateCustomerAddress(db, { id: userId }, c, beforeAddress);
        addAudit(db, { userId, action: "approve", entity: "customer", entityId: c.id, entityLabel: c.name, summary: `顧客の重要情報の変更を承認 (${(a.changes ?? []).map((x) => fieldLabel("customer", x.field)).join("・")})`, storeId: c.storeId, changes: a.changes });
      } else {
        addAudit(db, { userId, action: "reject", entity: "customer", entityId: c.id, entityLabel: c.name, summary: `顧客の重要情報の変更を${word}${note}`, storeId: c.storeId });
      }
      break;
    }
    case "store_change": {
      // 案件の施工店舗 (= 売上の店舗) の変更 (src/lib/case-store.ts)。承認で案件の記録と案件の予定の店舗をそろえて変える
      const chain = caseChainOf(db, a.targetId);
      const change = a.changes?.find((c) => c.field === "storeId");
      if (!chain || !change) return;
      const storeName = (id: unknown) => db.stores.find((s) => s.id === id)?.name ?? String(id ?? "");
      const what = `${storeName(change.before)} → ${storeName(change.after)}`;
      if (decision === "approved") {
        if (chain.head.storeId !== change.before) fail(back, "申請のあとに案件の店舗が変わっています。古い内容で上書きしないよう、この申請は差し戻して出し直してください。");
        const blocker = storeChangeBlocker(db, chain, String(change.after));
        if (blocker) fail(back, `${blocker} この申請は却下してください。`);
        const internal = a.changes?.find((c) => c.field === "internalOrder")?.after === "yes";
        const fromStore = String(change.before);
        const r = applyCaseStoreChange(db, userId, chain, String(change.after), a.requestComment, { internalOrder: internal });
        if (chain.order) {
          const err = internal
            ? applyInternalOrderAfterStoreChange(db, userId, chain.order, fromStore, String(change.after), a.requestComment)
            : clearInternalOrderAfterStoreChange(db, userId, chain.order, a.requestComment);
          if (err) fail(back, err);
        }
        addAudit(db, { userId, action: "approve", entity: chain.head.type, entityId: chain.head.id, entityLabel: chain.head.number, summary: `施工店舗の変更を承認 (${what}${internal ? "・内部受注" : ""} / 記録 ${r.records} 件・予定 ${r.events} 件)`, storeId: String(change.after), changes: a.changes });
      } else {
        if (chain.order) chain.order.progressNotes.push({ id: `pn_${Date.now()}`, at: now, userId, kind: "change", body: `施工店舗の変更 (${what}) が${word}されました${note}` });
        addAudit(db, { userId, action: "reject", entity: chain.head.type, entityId: chain.head.id, entityLabel: chain.head.number, summary: `施工店舗の変更 (${what}) を${word}${note}`, storeId: chain.head.storeId });
      }
      break;
    }
    case "inquiry_delete": {
      // 問い合わせの削除 (店舗スタッフの申請。src/lib/inquiry-delete.ts)。承認で削除 (記録は残し、一覧・集計に出さない)
      const inq = db.inquiries.find((x) => x.id === a.targetId);
      if (!inq) return;
      if (decision === "approved") {
        const blocker = inquiryDeleteBlocker(db, inq);
        if (blocker) fail(back, `${blocker} この申請は却下してください。`);
        const prev = inq.status;
        const events = applyInquiryDelete(db, inq, { by: a.requestedBy, at: now, reason: a.requestComment, approvedBy: userId, approvalId: a.id });
        addAudit(db, { userId, action: "delete", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `問い合わせの削除を承認して削除 (申請 ${db.users.find((u) => u.id === a.requestedBy)?.name ?? "-"} さん${a.requestComment ? ` · 理由: ${a.requestComment}` : ""}${events ? ` · 予定 ${events} 件もあわせて削除` : ""})`, storeId: inq.storeId, changes: [{ field: "status", before: INQUIRY_STATUS[prev].label, after: "削除済み" }] });
      } else {
        addAudit(db, { userId, action: "reject", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `問い合わせの削除の申請を${word}${note}`, storeId: inq.storeId });
      }
      break;
    }
    case "case_delete": {
      // 案件の削除 (src/lib/case-delete.ts。お客様のご要望 2026-11-28「■1」)。承認で削除 (記録は残し、一覧・集計に出さない)
      const plan = caseDeletePlan(db, a.targetId);
      if (!plan) return;
      if (decision === "approved") {
        if (plan.blocker) fail(back, `${plan.blocker} この申請は却下してください。`);
        const by = db.users.find((u) => u.id === a.requestedBy)?.name ?? "-";
        applyCaseDelete(db, plan, { by: a.requestedBy, at: now, reason: a.requestComment, approvedBy: userId, approvalId: a.id, actor: userId }, (x) =>
          addAudit(db, { userId, action: "delete", entity: x.entity, entityId: x.id, entityLabel: x.label, summary: `${x.summary} (承認。申請 ${by} さん${a.requestComment ? ` · 理由: ${a.requestComment}` : ""})`, storeId: x.storeId, changes: [{ field: "status", before: x.before, after: "削除済み" }] }),
        );
      } else {
        addAudit(db, { userId, action: "reject", entity: plan.orders[0] ? "order" : plan.quotes[0] ? "quote" : "inquiry", entityId: plan.caseId, entityLabel: plan.number, summary: `案件の削除の申請を${word}${note}`, storeId: plan.storeId });
      }
      break;
    }
    case "case_relink": {
      // 案件のお客様の付け替え (src/lib/customer-link.ts。お客様のご要望 2026-11-28「■1」)。changes の customerId (前 → 後)・scope (case / inquiry)
      const ch = (f: string) => a.changes?.find((c) => c.field === f);
      const fromId = ch("customerId")?.before as string | null | undefined;
      const toId = ch("customerId")?.after as string | undefined;
      const scope = ch("scope")?.after === "inquiry" ? "inquiry" : "case";
      const to = toId ? db.customers.find((c) => c.id === toId) : undefined;
      if (decision !== "approved") {
        addAudit(db, { userId, action: "reject", entity: a.targetId.startsWith("o_") ? "order" : a.targetId.startsWith("q_") ? "quote" : "inquiry", entityId: a.targetId, entityLabel: a.title, summary: `お客様の付け替えの申請を${word}${note}`, storeId: a.storeId });
        break;
      }
      if (!to) fail(back, "付け替え先のお客様が見つかりません。この申請は却下してください。");
      const from = fromId ? db.customers.find((c) => c.id === fromId) : undefined;
      const fromText = from ? `${from.name} 様 (${from.code})` : "(未登録)";
      if (scope === "inquiry") {
        const inq = db.inquiries.find((x) => x.id === a.targetId);
        if (!inq) return;
        if ((inq.customerId ?? null) !== (fromId ?? null)) fail(back, "申請のあとにお客様が変わっています。この申請は却下してください。");
        detachFromOtherCustomerCase(db, inq, to.id);
        moveInquiryToCustomer(db, inq, to, a.requestedBy);
        addAudit(db, { userId, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `顧客を付け替え (承認。${fromText} → ${to.name} 様 (${to.code}))`, storeId: inq.storeId, changes: [{ field: "customerId", before: fromId ?? null, after: to.id }] });
        addChangeNotice(db, userId, caseTarget(db, inq.id), "お客様の付け替え", [{ label: "お客様", before: fromText, after: `${to.name} 様 (${to.code})` }]);
        break;
      }
      const w = wholeCaseOf(db, a.targetId);
      if (!w) return;
      if ((w.fromId ?? null) !== (fromId ?? null)) fail(back, "申請のあとにお客様が変わっています。この申請は却下してください。");
      const blocker = wholeCaseRelinkBlocker(db, w);
      if (blocker) fail(back, `${blocker} この申請は却下してください。`);
      moveWholeCaseToCustomer(db, w, to, a.requestedBy);
      for (const o of w.orders) o.progressNotes.push({ id: `pn_rl_${o.id}_${Date.now()}`, at: now, userId, kind: "change", body: `お客様を付け替え (承認): ${fromText} → ${to.name} 様 (${to.code})` });
      addChangeNotice(db, userId, caseTarget(db, w.caseId), "お客様の付け替え", [{ label: "お客様", before: fromText, after: `${to.name} 様 (${to.code})` }]);
      break;
    }
    case "customer_delete": {
      // 顧客の削除 (店舗スタッフの申請。src/lib/customer-delete.ts)。承認で、記録を統合先に移して削除する
      const c = db.customers.find((x) => x.id === a.targetId);
      if (!c) return;
      if (decision === "approved") {
        const targetId = approvalMergeTarget(a);
        const to = targetId ? db.customers.find((x) => x.id === targetId) : undefined;
        const blocker = customerDeleteBlocker(db, c, to, targetId);
        if (blocker) fail(back, `${blocker} この申請は却下してください。`);
        // 申請の取り下げ (applyCustomerDelete) からこの申請を外す
        a.status = "approved";
        runCustomerDelete(db, c, to, { actorId: userId, at: now, reason: a.requestComment ?? "", requestedBy: a.requestedBy, approvalId: a.id });
      } else {
        addAudit(db, { userId, action: "reject", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `顧客の削除の申請を${word}${note}`, storeId: c.storeId });
      }
      break;
    }
    case "record_view": {
      // 閲覧の申請: 承認すると、申請者が決まった日数だけお客様の情報を閲覧のみで見られる (判定は src/lib/case-access.ts の viewGrantUntil)。記録は変えない
      const c = db.customers.find((x) => x.id === a.targetId);
      if (!c) return;
      const requester = db.users.find((u) => u.id === a.requestedBy)?.name ?? "-";
      addAudit(db, { userId, action, entity: "customer", entityId: c.id, entityLabel: c.name, summary: decision === "approved" ? `${requester} さんの顧客情報の閲覧の申請を承認` : `${requester} さんの顧客情報の閲覧の申請を${word}${note}`, storeId: c.storeId });
      break;
    }
  }
}

/** 申請の後に同じ項目がほかで変わっていたら反映しない (古い内容で上書きしないように) */
function assertUnchanged(entity: string, target: Record<string, unknown>, changes: AuditChange[], back: string) {
  const norm = (v: unknown) => (v === undefined || v === null || v === "" ? "" : JSON.stringify(v));
  const moved = changes.filter((c) => norm(target[c.field]) !== norm(c.before));
  if (moved.length) fail(back, `申請の後に「${moved.map((c) => fieldLabel(entity, c.field)).join("・")}」が変更されています。古い内容で上書きしないよう、この申請は差し戻して出し直してください。`);
}

function applyChanges(target: Record<string, unknown>, changes: AuditChange[]) {
  for (const c of changes) target[c.field] = c.after === "" || c.after === null ? undefined : c.after;
}

function describe(entity: string, changes: AuditChange[]): string {
  return changes.map((c) => `${fieldLabel(entity, c.field)} ${fieldValue(c.field, c.before)} → ${fieldValue(c.field, c.after)}`).join("、");
}

/** 受注を解消したとき (契約承認の却下・取下げ)、見積を受注登録の前の状態に戻す (再度「受注登録」「失注」ができるように) */
export function releaseQuoteFromOrder(db: Database, orderId: string) {
  const o = db.orders.find((x) => x.id === orderId);
  const q = o ? db.quotes.find((x) => x.id === o.quoteId && x.orderId === o.id) : undefined;
  if (q) {
    q.orderId = undefined;
    q.updatedAt = nowIso();
  }
}

/**
 * 見積の金額変更を反映できない請求書があるか (入金の記録がある・まとめ請求)。理由の文を返す (なければ undefined)。
 * 受注 1 件の入金前の請求書は反映のときに同じ明細・金額に直す (src/lib/invoice-sync.ts。お客様のご要望 2026-11-27「■1」。以前は請求書があれば断っていた)
 */
export function quoteInvoiced(db: Database, quoteId: string): string | undefined {
  return amendBlockedByInvoice(db, { quoteId });
}

/**
 * 売上確定のあとの金額の修正 (見積の明細・金額の変更、見積のない受注の契約金額の変更)。お客様のご要望 2026-11-27「■1」:
 * 一般社員の修正は店長の承認、店長以上 (店長・管理者) は自分の権限で修正できる。施工完了日・売上計上日・施工店舗の変更は管理者の承認のまま
 */
export function salesAmountCorrection(a: Pick<Approval, "type" | "changes">): boolean {
  if (a.type === "quote_amend") return true;
  if (a.type === "order_change") return (a.changes ?? []).length > 0 && (a.changes ?? []).every((c) => c.field === "total");
  return false;
}

/** 承認を省略したときの画面の言葉 (「…し、反映しました」) */
export const AUTO_APPROVAL_NOTE = "承認不要の申請のため承認を省略";

/** 確定した売上 (施工完了・請求済・入金済の受注) に関わる申請か。店長の申請でも承認を省略しない (お客様の決定 2026-11-24「追加 ①」) */
export function touchesConfirmedSales(db: Database, a: Pick<Approval, "type" | "targetId" | "changes">): boolean {
  const done = (status?: string) => status === "completed" || status === "invoiced" || status === "paid";
  if (a.type === "order_change" || a.type === "handover_change") {
    const o = db.orders.find((x) => x.id === a.targetId);
    return done(o?.status) || (a.changes ?? []).some((c) => c.field === "completedAt" || c.field === "salesDate");
  }
  if (a.type === "quote_amend") return db.orders.some((o) => o.quoteId === a.targetId && done(o.status));
  // 施工店舗の変更: 施工完了・請求済・入金済の受注は確定した売上の店舗が変わる
  if (a.type === "store_change") return done(caseChainOf(db, a.targetId)?.order?.status);
  return false;
}

/**
 * 承認なしで反映する工事金額の変更か (お客様のご要望 2026-11-25「⑥ 1万円以下の工事金額変更は承認なし」。設定 → 承認ルールの smallChangeLimit)。
 * 確定した見積の変更 (quote_amend: 明細・仕様・金額) と受注の契約金額の変更 (order_change で金額だけ) で、変更前と変更後の差がその金額以下。
 * 仕様・品名・数量だけの変更 (差 0 円) も含む。施工完了・請求済・入金済の受注は対象外 (touchesConfirmedSales で管理者の承認)
 */
export function smallAmountChange(db: Database, a: Pick<Approval, "type" | "targetId" | "changes">): boolean {
  const limit = approvalSettings(db).smallChangeLimit;
  if (!(limit > 0)) return false;
  if (touchesConfirmedSales(db, a)) return false;
  if (a.type === "quote_amend") {
    const q = db.quotes.find((x) => x.id === a.targetId);
    if (!q?.pendingChange) return false;
    return Math.abs(q.pendingChange.total - q.total) <= limit;
  }
  if (a.type === "order_change") {
    const ch = a.changes ?? [];
    if (!ch.length || ch.some((c) => c.field !== "total")) return false;
    const c = ch[0];
    return typeof c.before === "number" && typeof c.after === "number" && Math.abs(c.after - c.before) <= limit;
  }
  return false;
}

/**
 * 管理者 (社長) の申請・見積と受注の登録 (誰でも)・店長の顧客と案件の変更は承認を省略する (permissions.ts の skipsApproval)。
 * 申請を作った直後 (同じ mutate の中) に呼ぶ。申請の記録は残し、申請者本人が承認したものとして、その場で内容を反映する。
 * 省略したら true (呼び出し側は「承認を申請しました」ではなく「反映しました」と伝える)。省略しないときは何もしない (false)
 */
export function settleOwnApproval(db: Database, a: Approval, user: Pick<User, "id" | "role">, back: string): boolean {
  if (a.requestedBy !== user.id || a.status !== "pending") return false;
  const own = skipsApproval(user, a.type);
  const small = !own && smallAmountChange(db, a);
  if (!own && !small) return false;
  // 店長の申請でも、確定した売上・入金に関わる変更は管理者の承認を待つ。ただし売上確定のあとの金額の修正は店長が自分の権限で直せる (2026-11-27)
  if (user.role !== "admin" && touchesConfirmedSales(db, a) && !salesAmountCorrection(a)) return false;
  // 見積・受注の登録は誰でも承認不要 (お客様の決定 2026-12-01「■4」。permissions.ts の NO_APPROVAL_TYPES)
  const note = small
    ? `差額が${manYen(approvalSettings(db).smallChangeLimit)}以下の変更のため承認を省略`
    : NO_APPROVAL_TYPES.includes(a.type)
      ? `${a.type === "order" ? "受注" : "見積"}の登録は承認不要のため承認を省略`
      : `${user.role === "admin" ? "管理者" : "店長"}の申請のため承認を省略`;
  const blocked = a.type === "quote_amend" ? quoteInvoiced(db, a.targetId) : undefined;
  if (blocked) fail(back, blocked);
  a.status = "approved";
  a.decidedBy = user.id;
  a.decidedAt = nowIso();
  a.decisionComment = note;
  applyDecision(db, a, "approved", user.id, "", back);
  addAudit(db, { userId: user.id, action: "approve", entity: "approval", entityId: a.id, entityLabel: a.title, summary: `${APPROVAL_TYPE_LABEL[a.type]}を承認 (${note})`, storeId: a.storeId });
  return true;
}
