import { BACKEND } from "@/lib/db/store";
import { aiEnabled } from "./provider";

/**
 * サンプルの読み取り (ファイルなしで試す・AI のキーがないときの見本の値) を使えるか。
 * 開発用のサンプルデータ (JSON) のサーバーで、AI のキーがないときだけ。本番のデータベースには見本の値を決して入れない
 */
export function sampleAllowed(): boolean {
  return BACKEND === "json" && !aiEnabled();
}
