import runtime from '../serverRuntime.js';

const activeSweeps = new Map();

const SWEEP_TRACE_ENABLED = process.env.SERVER_DIAGNOSTICS_TRACE === '1';

export function startPeriodicSweep({ name, intervalMs, runPass, summarizeTrace = null, initialPass = 'await' }) {
    if (!['await', 'scheduled'].includes(initialPass)) throw new Error(`Periodic sweep ${name} has an invalid initial pass mode`);
    if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) throw new Error('Cannot start periodic work while the server is draining');
    if (activeSweeps.has(name)) throw new Error(`Periodic sweep ${name} already has an owner`);
    let inFlight = null;
    let controller = null;
    let stopped = false;
    let wakeRequested = false;
    let continuation = null;
    const runSweep = async () => {
        if (stopped || inFlight || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) {
            return;
        }
        clearImmediate(continuation);
        continuation = null;
        wakeRequested = false;
        controller = new AbortController();
        inFlight = Promise.resolve().then(() => {
            if (stopped || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) return;
            runtime.servingRuntimeGuard.assertCurrent();
            return runPass({ signal: controller.signal });
        });
        const sweepStartMs = Date.now();
        try {
            const result = await inFlight;
            if (SWEEP_TRACE_ENABLED) {
                const summary = summarizeTrace && result ? ` ${summarizeTrace(result)}` : '';
                console.log(`[SweepTrace] ${name} durationMs=${Date.now() - sweepStartMs}${summary}`);
            }
            if (result?.hasMore) wakeRequested = true;
        } catch (error) {
            console.error(`❌ ${name} sweep failed:`, error);
        } finally {
            inFlight = null;
            controller = null;
            if (stopped) activeSweeps.delete(name);
            else if (wakeRequested) continuation = setImmediate(() => { void runSweep(); });
        }
    };
    const handle = setInterval(runSweep, intervalMs);
    handle.unref();
    const wake = () => {
        if (stopped || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) return false;
        wakeRequested = true;
        void runSweep();
        return true;
    };
    const stop = () => {
        stopped = true;
        controller?.abort();
        clearInterval(handle);
        clearImmediate(continuation);
        continuation = null;
        if (!inFlight) activeSweeps.delete(name);
        return inFlight;
    };
    activeSweeps.set(name, { wake, stop });
    if (initialPass === 'scheduled') {
        continuation = setImmediate(() => { void runSweep(); });
        return Promise.resolve();
    }
    return runSweep();
}

export function wakePeriodicSweep(name) {
    return activeSweeps.get(name)?.wake() ?? false;
}

export async function stopPeriodicSweeps() {
    const results = await Promise.allSettled([...activeSweeps.values()].map(sweep => sweep.stop()));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Periodic sweep shutdown failed');
}
