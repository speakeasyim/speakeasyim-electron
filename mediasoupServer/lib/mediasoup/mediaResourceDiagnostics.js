const histories = new WeakMap();

export function recordMediaResourceEvent(resource, event, detail = null) {
    const history = histories.get(resource) ?? [];
    history.push({ t: Date.now(), event, detail: structuredClone(detail) });
    if (history.length > 10) history.shift();
    histories.set(resource, history);
}

export function readMediaResourceEvents(resource) {
    return structuredClone(histories.get(resource)?.slice(-5) ?? []);
}
