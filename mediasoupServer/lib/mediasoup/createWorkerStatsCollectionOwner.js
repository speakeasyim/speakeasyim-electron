export function createWorkerStatsCollectionOwner({
    getGeneration,
    getWorkers,
    getBaseline,
    collectSnapshot,
    commitSnapshot
}) {
    for (const [name, dependency] of Object.entries({
        getGeneration,
        getWorkers,
        getBaseline,
        collectSnapshot,
        commitSnapshot
    })) {
        if (typeof dependency !== 'function') {
            throw new TypeError(`createWorkerStatsCollectionOwner requires ${name}`);
        }
    }

    let trackedCollection = null;

    return {
        collect() {
            if (!trackedCollection) {
                const generation = getGeneration();
                const collection = Promise.resolve()
                    .then(() => collectSnapshot({
                        generation,
                        workers: [...getWorkers()],
                        baseline: new Map(getBaseline()),
                        isCurrent: () => generation === getGeneration()
                    }))
                    .then((stats) => {
                        if (generation !== getGeneration()) {
                            return [];
                        }
                        commitSnapshot(stats);
                        return stats;
                    });
                const ownedCollection = collection.finally(() => {
                    if (trackedCollection === ownedCollection) {
                        trackedCollection = null;
                    }
                });
                trackedCollection = ownedCollection;
            }
            return trackedCollection;
        },
        invalidate() {
            trackedCollection = null;
        }
    };
}
