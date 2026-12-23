/**
 * Pure MP3 duration reader from Xing/Info header frame count.
 * Matches `ffprobe -show_entries format=duration -of csv=p=0` output formatted to 6 decimals for Xing VBR MP3.
 * Throws Error on unsupported or malformed input so caller can log and fall back to ffprobe.
 */
export function computeMp3DurationFromHeader(buf: Buffer): number {
    if (!Buffer.isBuffer(buf) || buf.length < 64) {
        throw new Error(`buffer too small (${buf ? buf.length : 0} bytes)`);
    }
    let pos = 0;
    if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
        // ID3v2 header: size is 4 synchsafe bytes; footer flag 0x10 adds 10 more bytes
        if ((buf[6] & 0x80) || (buf[7] & 0x80) || (buf[8] & 0x80) || (buf[9] & 0x80)) {
            throw new Error('invalid ID3v2 synchsafe size bytes');
        }
        const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
        pos = 10 + tagSize + (buf[5] & 0x10 ? 10 : 0);
    }
    if (pos >= buf.length - 64) {
        throw new Error(`no room for MPEG frame header after ID3 tag (pos=${pos}, len=${buf.length})`);
    }

    const bitratesV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const bitratesV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    const rates = [44100, 48000, 32000];
    const scanEnd = Math.min(buf.length - 4, pos + 65536);

    for (let i = pos; i < scanEnd; i++) {
        if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
        const b1 = buf[i + 1];
        const b2 = buf[i + 2];
        const b3 = buf[i + 3];
        const version = (b1 >> 3) & 3; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5, 1=reserved
        const layer = (b1 >> 1) & 3; // 1 = Layer III
        const brIdx = (b2 >> 4) & 15;
        const srIdx = (b2 >> 2) & 3;
        if (version === 1 || layer !== 1 || srIdx === 3) continue;
        const br = (version === 3 ? bitratesV1L3 : bitratesV2L3)[brIdx] * 1000;
        if (br <= 0) continue;
        const sr = Math.floor(rates[srIdx] / (version === 3 ? 1 : version === 2 ? 2 : 4));
        if (sr <= 0) continue;

        const mode = (b3 >> 6) & 3; // 3 = mono
        const sideInfo = version === 3 ? (mode === 3 ? 17 : 32) : (mode === 3 ? 9 : 17);
        const xOff = i + 4 + sideInfo;
        if (xOff + 12 > buf.length) continue;
        const tag = buf.toString('latin1', xOff, xOff + 4);
        if (tag !== 'Xing' && tag !== 'Info') continue;
        const flags = buf.readUInt32BE(xOff + 4);
        if ((flags & 1) === 0) continue;
        const frames = buf.readUInt32BE(xOff + 8);
        if (frames <= 0) continue;

        const samplesPerFrame = version === 3 ? 1152 : 576;
        const dur = parseFloat(((frames * samplesPerFrame) / sr).toFixed(6));
        if (!Number.isFinite(dur) || dur <= 0) continue;

        // Plausibility guard on average stream bitrate to catch bogus frame counts
        const audioBytes = buf.length - i;
        const avgBps = (audioBytes * 8) / dur;
        if (avgBps < 16000 || avgBps > 700000) {
            throw new Error(`implausible average bitrate ${Math.round(avgBps)} bps from frames=${frames}`);
        }
        return dur;
    }
    throw new Error('no Xing/Info MP3 frame header with valid frame count found');
}
