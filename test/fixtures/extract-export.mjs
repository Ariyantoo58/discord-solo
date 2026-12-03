import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";

export async function extractExport(file, destination, downloadName) {
  const folder = downloadName.replace(/\.zip$/, "");
  const root = path.resolve(destination, folder);
  const zip = await new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, archive) => error ? reject(error) : resolve(archive));
  });

  return new Promise((resolve, reject) => {
    zip.once("error", reject);
    zip.once("end", () => zip.entryCount ? resolve(root) : reject(new Error("The export ZIP is empty")));
    zip.on("entry", async (entry) => {
      try {
        const target = path.resolve(destination, entry.fileName);
        if (!entry.fileName.startsWith(`${folder}/`) || !target.startsWith(root + path.sep)) {
          throw new Error(`Entry outside the export folder: ${entry.fileName}`);
        }
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        const stream = await new Promise((resolveStream, rejectStream) => {
          zip.openReadStream(entry, (error, input) => error ? rejectStream(error) : resolveStream(input));
        });
        await pipeline(stream, fs.createWriteStream(target));
        zip.readEntry();
      } catch (error) {
        zip.close();
        reject(error);
      }
    });
    zip.readEntry();
  });
}
