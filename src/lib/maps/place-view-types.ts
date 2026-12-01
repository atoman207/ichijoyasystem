import type { CaseSiteState } from "./case-places";

/** 「現場住所・顧客住所と地図」の欄のデータ (サーバー → 画面。src/lib/maps/place-view.ts) */
export interface PlaceSide {
  /** site = 現場 / customer = 顧客 / event = この予定だけの場所 / other = 同じ案件の別の現場 */
  key: "site" | "customer" | "event" | "other";
  label: string;
  hint?: string;
  address: string;
  /** 地図の検索・住所コピーの文字 (市区町村を補ったもの) */
  searchText: string;
  searchUrl?: string;
  directionsUrl?: string;
  /** 番地のない住所 */
  incomplete: boolean;
  docs: { id: string; title: string }[];
  /** 住宅地図の登録先 (via = 案件の画面から顧客住所の地図を登録するときの案件の記録) */
  target: { type: string; id: string; via?: string };
  canEdit: boolean;
  placeHref?: string;
}

export interface PlacesView {
  state: CaseSiteState;
  corporate: boolean;
  sides: PlaceSide[];
  /** 現場住所の登録・変更 (案件のあるとき) */
  edit?: { caseId: string; text: string; canEdit: boolean; lock?: string };
  customerAddress: string;
  zenrinUrl: string;
  /** この予定だけの場所がある */
  custom?: boolean;
}
