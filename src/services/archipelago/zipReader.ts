import zlib from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** Reads all entries of a zip file (stored or deflated; no zip64, no encryption). Enough for .apopenwf files. */
export const readZipEntries = (zip: Buffer): Map<string, Buffer> => {
    let eocd = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); --i) {
        if (zip.readUInt32LE(i) == EOCD_SIGNATURE) {
            eocd = i;
            break;
        }
    }
    if (eocd == -1) {
        throw new Error("Not a zip file");
    }
    const entryCount = zip.readUInt16LE(eocd + 10);
    let offset = zip.readUInt32LE(eocd + 16);

    const entries = new Map<string, Buffer>();
    for (let i = 0; i < entryCount; ++i) {
        if (zip.readUInt32LE(offset) != CENTRAL_SIGNATURE) {
            throw new Error("Corrupt zip central directory");
        }
        const method = zip.readUInt16LE(offset + 10);
        const compressedSize = zip.readUInt32LE(offset + 20);
        const nameLength = zip.readUInt16LE(offset + 28);
        const extraLength = zip.readUInt16LE(offset + 30);
        const commentLength = zip.readUInt16LE(offset + 32);
        const localOffset = zip.readUInt32LE(offset + 42);
        const name = zip.toString("utf-8", offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extraLength + commentLength;

        if (zip.readUInt32LE(localOffset) != LOCAL_SIGNATURE) {
            throw new Error("Corrupt zip local header");
        }
        const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
        const raw = zip.subarray(dataStart, dataStart + compressedSize);
        if (method == 0) {
            entries.set(name, Buffer.from(raw));
        } else if (method == 8) {
            entries.set(name, zlib.inflateRawSync(raw));
        } else {
            throw new Error(`Unsupported zip compression method ${method} for ${name}`);
        }
    }
    return entries;
};
