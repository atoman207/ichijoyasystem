/**
 * 配布業者のファイルの読み込み (バイト列 → 区域表・部数)。サーバー・道具で共通 (読むだけ。書き込みはしない)
 * 大きなファイル (ハイコムの今の様式は 30 枚ほどのシート) は要るシートだけを読み、見分けられなければ全部のシートを読み直す
 * (以前の様式はシート 1 枚で、名前がファイルごとに違う)
 */
import { readXlsx } from "@/lib/xlsx";
import { readVendorFile, vendorSheetWanted, type VendorFileRead } from "./vendor-files";

export const VENDOR_FILE_MAX = 4 * 1024 * 1024;

export function isVendorWorkbookName(name: string): boolean {
  return /\.(xlsx|xlsm)$/i.test(name);
}

export function readVendorBytes(bytes: Uint8Array | Buffer): VendorFileRead | undefined {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const first = readVendorFile(readXlsx(buf, { sheet: vendorSheetWanted }));
  if (first) return first;
  return readVendorFile(readXlsx(buf));
}
