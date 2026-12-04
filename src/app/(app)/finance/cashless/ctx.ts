import type { Database, StoreId, User } from "@/lib/db/types";
import type { MatchResult, TxnView, UnmatchedPayment } from "@/lib/cashless/match";
import type { CashlessSettings } from "@/lib/cashless/model";

/** PayPay・カードの照合の画面のタブに渡すもの */
export interface CashlessCtx {
  db: Database;
  user: User;
  sp: Record<string, string | undefined>;
  set: CashlessSettings;
  match: MatchResult;
  /** 見られる取引 (店長は自店舗) */
  views: TxnView[];
  unmatchedPayments: UnmatchedPayment[];
  base: string;
  inScope: (storeId: StoreId | undefined) => boolean;
  /** 本部スタッフ・管理者 */
  hq: boolean;
}
