import type { Database, Inquiry, Order, User } from "@/lib/db/types";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { caseChainOf } from "@/lib/case-store";
import { completedCaseLock, inquiryAccessInfo } from "@/lib/case-access";

/** 「内容を編集」の初期値 (編集できないときは undefined)。画面は components/features/CaseContentEditor.tsx、保存は actions/case-content.ts */
export interface InquiryContentEdit {
  type: "inquiry";
  id: string;
  number: string;
  summary: string;
  detail: string;
  category: Inquiry["category"];
  siteAddress: string;
  /** 見積・受注のある案件: 施工現場は受注・見積の施工場所が決めるので、この欄では直さない (画面の上の「現場住所」= setCaseSite で直す) */
  siteLocked?: boolean;
  /** お客様が未登録のとき: 聞いたお名前・電話・住所も直せる */
  contact?: { name: string; phone: string; address: string };
  /** 登録済みのお客様の情報を直す画面 */
  customerId?: string;
}

export interface OrderContentEdit {
  type: "order";
  id: string;
  number: string;
  title: string;
  workDetails: string;
}

export type ContentEdit = InquiryContentEdit | OrderContentEdit;

export function inquiryContentEdit(db: Database, user: User, inq: Inquiry): InquiryContentEdit | undefined {
  if (inq.deleted || !canEditCaseStore(user, inq.storeId) || inquiryAccessInfo(db, user, inq).access !== "edit") return undefined;
  const chain = caseChainOf(db, inq.id);
  const order = chain?.order;
  if (order && completedCaseLock(db, user, order).locked) return undefined;
  const customer = inq.customerId ? db.customers.find((c) => c.id === inq.customerId) : undefined;
  return {
    type: "inquiry",
    id: inq.id,
    number: inq.number,
    summary: inq.summary,
    detail: inq.detail ?? "",
    category: inq.category,
    siteAddress: inq.siteAddress ?? "",
    ...(chain?.quote || chain?.order ? { siteLocked: true } : {}),
    contact: inq.customerId ? undefined : { name: inq.contactName, phone: inq.contactPhone ?? inq.intake?.phone ?? "", address: inq.intake?.address ?? "" },
    customerId: customer && canEditCaseStore(user, customer.storeId) ? customer.id : undefined,
  };
}

export function orderContentEdit(db: Database, user: User, o: Order): OrderContentEdit | undefined {
  if (o.deleted || !canEditCaseStore(user, o.storeId) || completedCaseLock(db, user, o).locked) return undefined;
  return { type: "order", id: o.id, number: o.number, title: o.title, workDetails: o.workDetails ?? "" };
}
