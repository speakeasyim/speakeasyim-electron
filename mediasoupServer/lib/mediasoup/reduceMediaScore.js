// One canonical reduction of a mediasoup media score to a single number.
// Producer scores arrive as a per-encoding array ([{ ssrc, score }, ...]);
// consumer scores arrive as an object ({ score, producerScore, producerScores }).
// A health score must reflect the WORST-performing layer so a healthy layer
// cannot mask degradation, hence min() across a producer array.
export function reduceMediaScoreToNumber(rawScore) {
    if (rawScore === null || rawScore === undefined) {
        return null;
    }
    if (typeof rawScore === 'number') {
        return Number.isFinite(rawScore) ? rawScore : null;
    }
    if (Array.isArray(rawScore)) {
        let worst = null;
        for (const entry of rawScore) {
            const candidate = Number(entry?.score);
            if (Number.isFinite(candidate)) {
                worst = worst === null ? candidate : Math.min(worst, candidate);
            }
        }
        return worst;
    }
    if (typeof rawScore === 'object') {
        const candidate = Number(rawScore.score);
        return Number.isFinite(candidate) ? candidate : null;
    }
    return null;
}
