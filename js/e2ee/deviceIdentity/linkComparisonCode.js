const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function linkComparisonCode(verifierHashBytes) {
    if (!(verifierHashBytes instanceof Uint8Array) || verifierHashBytes.length !== 32) {
        throw new TypeError('Link verifier hash must contain 32 bytes');
    }
    let code = '';
    for (let index = 0; index < 20; index += 1) {
        const bit = index * 5;
        const offset = bit % 8;
        const word = (verifierHashBytes[Math.floor(bit / 8)] << 8) | verifierHashBytes[Math.floor(bit / 8) + 1];
        if (index > 0 && index % 5 === 0) code += '-';
        code += ALPHABET[(word >>> (11 - offset)) & 31];
    }
    return code;
}
