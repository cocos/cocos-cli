import { EventEmitter } from 'events';
import { waitForPrewarmGate, GateProcessLike } from '../common/prewarm-gate';

class FakeProc extends EventEmitter implements GateProcessLike {
    sent: unknown[] = [];
    send(msg: unknown): boolean { this.sent.push(msg); return true; }
}

describe('scene prewarm IPC gate', () => {
    it('resolves when resume message arrives and removes listener', async () => {
        const p = new FakeProc();
        let done = false;
        const pr = waitForPrewarmGate(p, 5000).then(() => { done = true; });
        expect(p.sent).toContain('scene-process:prewarm-waiting');
        p.emit('message', 'unrelated');
        await new Promise(r => setTimeout(r, 20));
        expect(done).toBe(false);
        p.emit('message', 'scene-process:resume-prewarm');
        await pr;
        expect(done).toBe(true);
        expect(p.listenerCount('message')).toBe(0);
    });

    it('never releases early on timeout (warns only) and resolves on explicit parent release', async () => {
        const p = new FakeProc();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        let done = false;
        const pr = waitForPrewarmGate(p, 30).then(() => { done = true; });
        await new Promise(r => setTimeout(r, 60));
        expect(done).toBe(false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('prewarm gate still waiting'));
        warnSpy.mockRestore();
        p.emit('message', 'scene-process:resume-prewarm');
        await pr;
        expect(done).toBe(true);
        expect(p.listenerCount('message')).toBe(0);
    });
});
