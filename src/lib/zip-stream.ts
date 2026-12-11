import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import { pipeline, Readable } from "node:stream";

/**
 * ZIP を少しずつ作って流す (大きなファイルをメモリに載せない。バックアップのダウンロード用)
 * ------------------------------------------------------------
 * - 中身は先に並べたファイル (path) と、最後に作る文 (data。それまでのファイルの SHA-256 などを書ける)
 * - 圧縮 (deflate) するファイルは大きさが分からないので、データの後ろに大きさと CRC を書く (汎用フラグのビット 3)。
 *   圧縮しないファイル (store。もとから圧縮されている .dump など) は先に CRC を数えてから見出しに書く
 * - ZIP64 は使わない (1 つのファイル・全体とも 4 GB 未満。超えるときは始める前に断る = zipTooLarge)
 * - ファイル名は ASCII だけにする (Windows の「圧縮フォルダー」が UTF-8 の名前を読み違えることがあるため)
 * Windows のエクスプローラー・macOS・unzip で開ける形 (scripts/tests/backup で unzip -t と Python で確かめる)
 */

export interface ZipFileEntry {
  name: string;
  /** ディスクのファイル */
  path?: string;
  /** 文など (ほかのファイルをすべて書いたあとに作る) */
  data?: () => Buffer;
  /** 圧縮しない (もとから圧縮されているファイル) */
  store?: boolean;
  /** ZIP の中の日時 (日本時間の年月日・時刻のまま書く) */
  mtime?: Date;
}

export interface ZipEntryResult {
  name: string;
  bytes: number;
  sha256: string;
}

const LIMIT = 0xffff_fff0;

/** 1 つの ZIP に入れられない大きさか (合計 4 GB 近く) */
export function zipTooLarge(totalBytes: number): boolean {
  return totalBytes >= LIMIT;
}

/** 日本時間の年月日・時刻 → MS-DOS の日付と時刻 */
function dosTime(d: Date): { time: number; date: number } {
  const j = new Date(d.getTime() + 9 * 3600_000);
  const y = Math.max(1980, j.getUTCFullYear());
  return {
    time: (j.getUTCHours() << 11) | (j.getUTCMinutes() << 5) | Math.floor(j.getUTCSeconds() / 2),
    date: ((y - 1980) << 9) | ((j.getUTCMonth() + 1) << 5) | j.getUTCDate(),
  };
}

function localHeader(name: Buffer, flags: number, method: number, t: { time: number; date: number }, crc: number, comp: number, size: number): Buffer {
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4);
  b.writeUInt16LE(flags, 6);
  b.writeUInt16LE(method, 8);
  b.writeUInt16LE(t.time, 10);
  b.writeUInt16LE(t.date, 12);
  b.writeUInt32LE(crc >>> 0, 14);
  b.writeUInt32LE(comp, 18);
  b.writeUInt32LE(size, 22);
  b.writeUInt16LE(name.length, 26);
  b.writeUInt16LE(0, 28);
  return Buffer.concat([b, name]);
}

interface Central {
  name: Buffer;
  flags: number;
  method: number;
  t: { time: number; date: number };
  crc: number;
  comp: number;
  size: number;
  offset: number;
}

function centralHeader(c: Central): Buffer {
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(20, 4); // version made by (MS-DOS 互換)
  b.writeUInt16LE(20, 6);
  b.writeUInt16LE(c.flags, 8);
  b.writeUInt16LE(c.method, 10);
  b.writeUInt16LE(c.t.time, 12);
  b.writeUInt16LE(c.t.date, 14);
  b.writeUInt32LE(c.crc >>> 0, 16);
  b.writeUInt32LE(c.comp, 20);
  b.writeUInt32LE(c.size, 24);
  b.writeUInt16LE(c.name.length, 28);
  // extra・comment・disk・internal attrs = 0、external attrs = 0
  b.writeUInt32LE(c.offset, 42);
  return Buffer.concat([b, c.name]);
}

function endRecord(count: number, size: number, offset: number): Buffer {
  const b = Buffer.alloc(22);
  b.writeUInt32LE(0x06054b50, 0);
  b.writeUInt16LE(count, 8);
  b.writeUInt16LE(count, 10);
  b.writeUInt32LE(size, 12);
  b.writeUInt32LE(offset, 16);
  return b;
}

function checkSize(n: number, what: string) {
  if (n >= LIMIT) throw new Error(`${what} が大きすぎるため ZIP にできません (4 GB 未満)`);
}

/**
 * ZIP のデータを順に返す。onDone は最後まで書けたときに、入れたファイルの大きさと SHA-256 を受け取る。
 * 途中で読み手が止めたら (ダウンロードの中止) 開いたファイルを閉じて終わる
 */
export async function* zipChunks(entries: ZipFileEntry[], opts: { level?: number; results?: ZipEntryResult[] } = {}): AsyncGenerator<Buffer> {
  const central: Central[] = [];
  const results = opts.results ?? [];
  let offset = 0;
  const level = opts.level ?? 6;
  for (const e of entries) {
    if (!/^[\x21-\x7e][\x20-\x7e]*$/.test(e.name) || e.name.includes("\\") || e.name.startsWith("/") || e.name.split("/").includes("..")) throw new Error(`ZIP に入れられない名前です: ${e.name}`);
    const name = Buffer.from(e.name, "ascii");
    const t = dosTime(e.mtime ?? new Date());
    const start = offset;
    if (e.data) {
      const data = e.data();
      checkSize(data.length, e.name);
      const crc = zlib.crc32(data);
      const body = e.store ? data : zlib.deflateRawSync(data, { level });
      const method = e.store ? 0 : 8;
      const head = localHeader(name, 0, method, t, crc, body.length, data.length);
      yield head;
      yield body;
      offset += head.length + body.length;
      central.push({ name, flags: 0, method, t, crc, comp: body.length, size: data.length, offset: start });
      results.push({ name: e.name, bytes: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex") });
      continue;
    }
    if (!e.path) throw new Error(`ZIP に入れるファイルがありません: ${e.name}`);
    const fh = await fs.promises.open(e.path, "r");
    try {
      const { size } = await fh.stat();
      checkSize(size, e.name);
      const hash = crypto.createHash("sha256");
      if (e.store) {
        // 先に CRC を数えて見出しに書く (圧縮しないファイルはデータの後ろに大きさを書く形を避ける。読めない道具があるため)
        let crc = 0;
        for await (const c of fh.createReadStream({ start: 0, autoClose: false }) as AsyncIterable<Buffer>) crc = zlib.crc32(c, crc);
        const head = localHeader(name, 0, 0, t, crc, size, size);
        yield head;
        offset += head.length;
        let read = 0;
        let crc2 = 0;
        for await (const c of fh.createReadStream({ start: 0, autoClose: false }) as AsyncIterable<Buffer>) {
          read += c.length;
          crc2 = zlib.crc32(c, crc2);
          hash.update(c);
          yield c;
        }
        if (read !== size || crc2 >>> 0 !== crc >>> 0) throw new Error(`${e.name} が読み込み中に変わりました`);
        offset += size;
        central.push({ name, flags: 0, method: 0, t, crc, comp: size, size, offset: start });
      } else {
        const head = localHeader(name, 0x0008, 8, t, 0, 0, 0);
        yield head;
        offset += head.length;
        let crc = 0;
        let read = 0;
        let comp = 0;
        const src = fh.createReadStream({ start: 0, autoClose: false });
        const deflate = zlib.createDeflateRaw({ level });
        src.on("data", (c: string | Buffer) => {
          const b = typeof c === "string" ? Buffer.from(c) : c;
          crc = zlib.crc32(b, crc);
          read += b.length;
          hash.update(b);
        });
        // 読み込みの失敗は deflate の失敗として下の for await に届く
        pipeline(src, deflate, () => {});
        try {
          for await (const c of deflate as AsyncIterable<Buffer>) {
            comp += c.length;
            yield c;
          }
        } finally {
          src.destroy();
          deflate.destroy();
        }
        checkSize(comp, e.name);
        const desc = Buffer.alloc(16);
        desc.writeUInt32LE(0x08074b50, 0);
        desc.writeUInt32LE(crc >>> 0, 4);
        desc.writeUInt32LE(comp, 8);
        desc.writeUInt32LE(read, 12);
        yield desc;
        offset += comp + 16;
        central.push({ name, flags: 0x0008, method: 8, t, crc, comp, size: read, offset: start });
      }
      results.push({ name: e.name, bytes: size, sha256: hash.digest("hex") });
    } finally {
      await fh.close().catch(() => {});
    }
    checkSize(offset, "ZIP 全体");
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const c of central) {
    const h = centralHeader(c);
    cdSize += h.length;
    yield h;
  }
  checkSize(cdStart + cdSize, "ZIP 全体");
  yield endRecord(central.length, cdSize, cdStart);
}

/** ZIP を Node のストリームで返す */
export function zipStream(entries: ZipFileEntry[], opts: { level?: number; results?: ZipEntryResult[] } = {}): Readable {
  return Readable.from(zipChunks(entries, opts), { objectMode: false });
}
