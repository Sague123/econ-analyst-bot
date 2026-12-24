import { createHash } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** Архив исходных файлов: каждый лежит под именем своего SHA-256 и никогда не перезаписывается. */

export const sha256Of = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

export class FileArchive {
  constructor(readonly root: string) {}

  pathOf(sourceId: string, sha256: string): string {
    return path.join(this.root, sourceId, sha256.slice(0, 2), sha256);
  }

  /** Положить файл. Уже лежит — сверить содержимое: испорченный архив важнее заметить, чем молча починить. */
  async put(sourceId: string, data: Buffer): Promise<string> {
    const sha256 = sha256Of(data);
    const target = this.pathOf(sourceId, sha256);
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, data);
    try {
      // link не перезаписывает: обрыв или второй процесс не оставят половину файла под настоящим именем.
      await link(temp, target);
      await chmod(target, 0o444);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      await this.read(sourceId, sha256);
    } finally {
      await rm(temp, { force: true });
    }
    return sha256;
  }

  async read(sourceId: string, sha256: string): Promise<Buffer> {
    const data = await readFile(this.pathOf(sourceId, sha256));
    if (sha256Of(data) !== sha256) throw new Error(`архив повреждён: ${this.pathOf(sourceId, sha256)} не совпадает со своим хешем`);
    return data;
  }
}

/** Строка из файла .CHECKSUM: «<sha256>  <имя>». */
export function parseChecksum(text: string, fileName: string): string | null {
  const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(text.trim());
  return m && m[2] === fileName ? m[1]!.toLowerCase() : null;
}
