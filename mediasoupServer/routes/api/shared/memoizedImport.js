// Shared memoized dynamic-import factory for /api route modules. Each
// memoizedImport(loader) call returns a closure owning its own module
// promise; the factory itself is stateless.
export const memoizedImport = (loader) => {
    let modulePromise;

    return () => {
        if (!modulePromise) {
            modulePromise = loader();
        }

        return modulePromise;
    };
};
