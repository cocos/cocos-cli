import { computeMp3DurationFromHeader } from '../asset-handler/assets/utils/mp3-duration';

function makeSyntheticMp3(opts: { withId3?: boolean; frames?: number; srIdx?: number; version?: number; noXing?: boolean; mono?: boolean; badBitrate?: number } = {}): Buffer {
    const { withId3 = true, frames = 610, srIdx = 0, version = 3, noXing = false, mono = false } = opts;
    const id3 = Buffer.alloc(withId3 ? 10 : 0);
    if (withId3) { id3[0] = 0x49; id3[1] = 0x44; id3[2] = 0x33; id3[3] = 3; id3[9] = 0; } // tag size 0 -> frame starts at byte 10
    const sr = Math.floor([44100, 48000, 32000][srIdx] / (version === 3 ? 1 : version === 2 ? 2 : 4));
    const samplesPerFrame = version === 3 ? 1152 : 576;
    const sideInfo = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const frame = Buffer.alloc(4 + sideInfo + 16 + 64, 0);
    frame[0] = 0xff; frame[1] = (version << 3) | 0x02 | 0xe0; // sync + MPEG version + Layer III + no CRC
    frame[2] = 0x90 | (srIdx << 2);
    frame[3] = (mono ? 0xc0 : 0x00);
    const xOff = 4 + sideInfo;
    if (!noXing) {
        frame.write('Xing', xOff, 'latin1');
        frame.writeUInt32BE(1, xOff + 4); // flags: frames present
        frame.writeUInt32BE(frames, xOff + 8);
    }
    return Buffer.concat([id3, frame, Buffer.alloc(32000, 0x55)]); // pad enough bytes for bitrate guard
}

describe('computeMp3DurationFromHeader', () => {
    it('computes exact six-decimal duration matching frames * samplesPerFrame / sampleRate', () => {
        const b = makeSyntheticMp3({ frames: 610, srIdx: 0 });
        const expected = parseFloat(((610 * 1152) / 44100).toFixed(6));
        expect(computeMp3DurationFromHeader(b)).toBe(expected);
        expect(expected).toBe(15.934694);

        const mpeg2 = makeSyntheticMp3({ version: 2, srIdx: 1, frames: 200, mono: true });
        expect(computeMp3DurationFromHeader(mpeg2)).toBe(parseFloat(((200 * 576) / 24000).toFixed(6)));
    });

    it('throws on malformed input or missing Xing frame count so caller falls back with warning', () => {
        expect(() => computeMp3DurationFromHeader(Buffer.alloc(10))).toThrow();
        expect(() => computeMp3DurationFromHeader(makeSyntheticMp3({ noXing: true }))).toThrow();
        expect(() => computeMp3DurationFromHeader(makeSyntheticMp3({ frames: 0 }))).toThrow();
        expect(() => computeMp3DurationFromHeader(makeSyntheticMp3({ frames: 999999999 }))).toThrow();
    });
});
