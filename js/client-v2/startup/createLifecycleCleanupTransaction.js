function createLifecycleCleanupTransaction(options = {}) {
    const label = String(options.label || 'lifecycle cleanup');
    const stages = [];
    let teardownInFlight = null;

    function register(name, dispose) {
        const normalizedName = String(name || '').trim();
        if (!normalizedName) {
            throw new Error(`[${label}] Cleanup stage requires a name`);
        }
        if (typeof dispose !== 'function') {
            throw new Error(`[${label}] Cleanup stage "${normalizedName}" requires a disposer`);
        }
        const stage = { name: normalizedName, dispose, completed: false };
        stages.push(stage);
        return stage;
    }

    async function runTeardown() {
        const failures = [];
        for (let index = stages.length - 1; index >= 0; index -= 1) {
            const stage = stages[index];
            if (stage.completed) {
                continue;
            }
            try {
                await stage.dispose();
                stage.completed = true;
            } catch (error) {
                failures.push(new Error(`[${label}] Cleanup stage "${stage.name}" failed`, { cause: error }));
            }
        }
        if (failures.length === 1) {
            throw failures[0];
        }
        if (failures.length > 1) {
            throw new AggregateError(failures, `[${label}] ${failures.length} cleanup stages failed`);
        }
    }

    function teardownSync() {
        const failures = [];
        for (let index = stages.length - 1; index >= 0; index -= 1) {
            const stage = stages[index];
            if (stage.completed) {
                continue;
            }
            try {
                const result = stage.dispose();
                if (result && typeof result.then === 'function') {
                    throw new Error(`[${label}] Cleanup stage "${stage.name}" is asynchronous during synchronous rollback`);
                }
                stage.completed = true;
            } catch (error) {
                failures.push(new Error(`[${label}] Cleanup stage "${stage.name}" failed`, { cause: error }));
            }
        }
        if (failures.length === 1) {
            throw failures[0];
        }
        if (failures.length > 1) {
            throw new AggregateError(failures, `[${label}] ${failures.length} cleanup stages failed`);
        }
    }

    function teardown() {
        if (teardownInFlight) {
            return teardownInFlight;
        }
        teardownInFlight = runTeardown().finally(() => {
            teardownInFlight = null;
        });
        return teardownInFlight;
    }

    function hasIncompleteStages() {
        return stages.some((stage) => !stage.completed);
    }

    return Object.freeze({
        register,
        teardown,
        teardownSync,
        hasIncompleteStages
    });
}

export { createLifecycleCleanupTransaction };
