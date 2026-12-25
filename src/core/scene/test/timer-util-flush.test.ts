import { TimerUtil } from '../scene-process/service/utils/timer-util';

describe('TimerUtil.flush', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('runs a throttled call at once, and only once', () => {
        const timer = new TimerUtil();
        const calls: number[] = [];
        timer.callFunctionLimit('key', (n: number) => calls.push(n), 1);
        timer.callFunctionLimit('key', (n: number) => calls.push(n), 2);
        expect(calls).toEqual([1]);
        timer.flush();
        timer.flush();
        jest.runAllTimers();
        expect(calls).toEqual([1, 2]);
    });
});
