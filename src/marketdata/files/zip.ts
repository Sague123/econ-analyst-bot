import { crc32, inflateRawSync } from "node:zlib";

/** Чтение небольшого ZIP из памяти: без шифрования, ZIP64 и многотомности. Всё непонятное — ошибка. */

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRY = 64 * 1024 * 1024;

export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
}

export function readZip(zip: Buffer): ZipEntry[] {
  const fail = (why: string): never => {
    throw new Error(`zip: ${why}`);
  };
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === END) {
      end = i;
      break;
    }
  }
  if (end < 0) return fail("нет оглавления: файл обрезан или это не zip");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL) return fail("повреждено оглавление");
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLen = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (name.endsWith("/")) continue;
    if (flags & 1) return fail(`${name}: зашифрован`);
    if (size > MAX_ENTRY) return fail(`${name}: больше ${MAX_ENTRY} байт`);
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== LOCAL) return fail(`${name}: повреждён заголовок`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + packed);
    const data = method === 0 ? Buffer.from(body) : method === 8 ? inflateRawSync(body, { maxOutputLength: MAX_ENTRY }) : fail(`${name}: сжатие ${method}`);
    if (data.length !== size || crc32(data) !== crc) return fail(`${name}: не сходится контрольная сумма`);
    out.push({ name, data });
  }
  return out;
}
