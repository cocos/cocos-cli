'use strict';

const { crc32 } = require('node:zlib');

// Local ZIP64 headers use 0xffffffff placeholders. Reuse the same size
// decoding as the central directory without walking any other local headers.
function sizesMatch(buffer, local, record, reader, ZipEntry) {
    const sizes = new ZipEntry({}, {});
    sizes.compressedSize = buffer.readInt32LE(local + 18);
    sizes.uncompressedSize = buffer.readInt32LE(local + 22);
    if (sizes.compressedSize === -1 || sizes.uncompressedSize === -1) {
        sizes.extraFieldsLength = buffer.readUInt16LE(local + 28);
        reader.setIndex(local + 30 + buffer.readUInt16LE(local + 26) - reader.zero);
        sizes.readExtraFields(reader);
        sizes.parseZIP64ExtraField(reader);
    }
    return sizes.compressedSize === record.compressedSize && sizes.uncompressedSize === record.uncompressedSize;
}

// JSZip normalizes names and skips the CRC in the local header. Follow the
// central directory's offset to the exact header the native unzipper reads.
// Use JSZip 3's ZIP64 reader for large toolkits and inspect only the entry
// we need, without inflating or building a second index of all dependencies.
function entryCRC(buffer, entry, cliRoot) {
    const paths = [__dirname, cliRoot];
    const ZipEntries = require(require.resolve('jszip/lib/zipEntries', { paths }));
    const ZipEntry = require(require.resolve('jszip/lib/zipEntry', { paths }));
    const directory = new ZipEntries({ decodeFileName: bytes => Buffer.from(bytes).toString('utf8') });
    directory.prepareReader(buffer);
    directory.readEndOfCentral();
    const { reader, centralDirOffset, centralDirSize } = directory;
    const start = reader.zero + centralDirOffset;
    let expected;
    for (let pos = start; pos < start + centralDirSize && buffer.readUInt32LE(pos) === 0x02014b50;) {
        const nameStart = pos + 46;
        const nameEnd = nameStart + buffer.readUInt16LE(pos + 28);
        const next = nameEnd + buffer.readUInt16LE(pos + 30) + buffer.readUInt16LE(pos + 32);
        const name = buffer.toString('utf8', nameStart, nameEnd);
        if (name.replace(/^(?:\.\/)+/, '') === entry) {
            if (expected !== undefined) throw new Error('Duplicate ZIP entry ' + entry);
            reader.setIndex(pos + 4 - reader.zero);
            const record = new ZipEntry({ zip64: directory.zip64 }, directory.loadOptions);
            record.readCentralPart(reader);
            const local = reader.zero + record.localHeaderOffset;
            const flags = buffer.readUInt16LE(local + 6);
            const localName = buffer.toString('utf8', local + 30, local + 30 + buffer.readUInt16LE(local + 26));
            // Native unzip uses the local method and sizes. JSZip uses the central ones.
            // Bit 3 permits placeholder sizes and CRCs in a streamed local header.
            const streamed = flags & 8;
            if (buffer.readUInt32LE(local) !== 0x04034b50 || localName.replace(/^(?:\.\/)+/, '') !== entry
                || ((flags ^ record.bitFlag) & 9) // encryption and data descriptor flags
                || buffer.readUInt16LE(local + 8) !== buffer.readUInt16LE(pos + 10)
                || (!streamed && !sizesMatch(buffer, local, record, reader, ZipEntry))) {
                throw new Error('Inconsistent ZIP headers for ' + entry);
            }
            expected = record.crc32 >>> 0;
            if (!streamed && buffer.readUInt32LE(local + 14) !== expected) {
                throw new Error('Local header CRC mismatch for ' + entry);
            }
        }
        pos = next;
    }
    if (expected === undefined) throw new Error('Missing central directory entry ' + entry);
    return expected;
}

async function validateToolEntry(buffer, zip, { entry, scripts: requiredScripts }, cliRoot = __dirname) {
    const file = zip.file(entry);
    if (!file || file.unsafeOriginalName?.replace(/^(?:\.\/)+/, '') !== entry
        || (file.unixPermissions & 0o170000) === 0o120000) {
        throw new Error('Missing regular file ' + entry);
    }
    const expected = entryCRC(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer), entry, cliRoot);
    const bytes = await file.async('nodebuffer');
    if (crc32(bytes) !== expected) throw new Error('CRC mismatch for ' + entry);
    const content = bytes.toString('utf8').replace(/^\uFEFF/, '');
    if (!content.trim()) throw new Error('Empty ' + entry);
    if (requiredScripts) {
        const { scripts } = JSON.parse(content);
        for (const script of requiredScripts) {
            if (typeof scripts?.[script] !== 'string' || !scripts[script].trim()) throw new Error('Missing npm script ' + script);
        }
    }
}

module.exports = { validateToolEntry };
