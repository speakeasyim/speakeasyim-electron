let authInstance = null;

export async function getAuth() {
    if (!authInstance) {
        const { auth } = await import('../auth.js');
        authInstance = auth;
    }
    return authInstance;
}
