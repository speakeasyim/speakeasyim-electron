export function hasExactObjectKeys(value, expectedKeys) {
    return Boolean(
        value
        && typeof value === 'object'
        && !Array.isArray(value)
        && JSON.stringify(Object.keys(value).sort()) === JSON.stringify(expectedKeys)
    );
}
