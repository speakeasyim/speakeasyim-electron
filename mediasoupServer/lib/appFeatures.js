import { db } from './kyselyDb.js';

// Cache for app features to avoid hitting DB on every request
const CACHE_DURATION = 60000; // 1 minute

// Known feature defaults so admin UI can always render toggles, even before
// the corresponding app_features rows exist in the database.
const FEATURE_DEFAULTS = Object.freeze({
    require_email_verification: false,
    require_manual_approval: false,
    require_invite_code: false,
    'features.adminPanelRefresh': false,
    'features.customEmoji': false,
    'features.mobileWebProfile': true,
    'features.screenShareBitrateCap': false,
    'features.serverIcons': false,
    'features.socialLogin': false,
    'features.webClientCompat': true
});

export function isKnownAppFeatureName(featureName) {
    return Object.prototype.hasOwnProperty.call(FEATURE_DEFAULTS, featureName);
}

function withFeatureDefaults(featureRows = []) {
    const featureMap = { ...FEATURE_DEFAULTS };
    featureRows.forEach((row) => {
        if (!row?.name || !Object.prototype.hasOwnProperty.call(FEATURE_DEFAULTS, row.name)) {
            return;
        }
        featureMap[row.name] = row.status === 'ENABLED';
    });
    return featureMap;
}

export function createAppFeatureCache({ loadRows, now }) {
    let featuresCache = null;
    let cacheExpiry = null;
    let featureCachePromise = null;
    let featureCacheGeneration = 0;

    const clear = () => {
        featureCacheGeneration += 1;
        featuresCache = null;
        cacheExpiry = null;
        featureCachePromise = null;
    };

    const load = async () => {
        if (featuresCache && cacheExpiry && now() < cacheExpiry) {
            return featuresCache;
        }
        if (featureCachePromise) {
            return featureCachePromise;
        }

        const refreshGeneration = featureCacheGeneration;
        let refreshPromise;
        refreshPromise = (async () => {
            try {
                const nextCache = withFeatureDefaults(await loadRows());
                if (featureCacheGeneration !== refreshGeneration) {
                    return load();
                }
                featuresCache = nextCache;
                cacheExpiry = now() + CACHE_DURATION;
                return nextCache;
            } finally {
                if (featureCachePromise === refreshPromise) {
                    featureCachePromise = null;
                }
            }
        })();
        featureCachePromise = refreshPromise;
        return refreshPromise;
    };

    return Object.freeze({ clear, load });
}

const appFeatureCache = createAppFeatureCache({
    loadRows: () => db().selectFrom('app_features').select(['name', 'status']).execute(),
    now: () => Date.now()
});

async function loadFeatureCache() {
    return appFeatureCache.load();
}

export async function getAppFeature(featureName) {
    const featureMap = await loadFeatureCache();
    return featureMap[featureName] === true;
}

/**
 * Write app feature rows inside a caller-owned transaction.
 * `app_features.name` is the primary key on both dialects, so a single
 * INSERT ... ON CONFLICT DO UPDATE is the whole upsert on Postgres and SQLite —
 * there is no check-then-insert window for a concurrent writer to slip through.
 * The caller owns the transaction and the feature-cache invalidation.
 * @param {import('kysely').Transaction<any>} trx
 * @param {Object<string, boolean>} features - feature name -> enabled
 * @returns {Promise<void>}
 */
export async function writeAppFeaturesWithinTransaction(trx, features) {
    const updatedAt = new Date();

    for (const [featureName, enabled] of Object.entries(features)) {
        const status = enabled ? 'ENABLED' : 'DISABLED';

        await trx
            .insertInto('app_features')
            .values({
                name: featureName,
                status,
                updated_at: updatedAt
            })
            .onConflict((oc) => oc.column('name').doUpdateSet({
                status,
                updated_at: updatedAt
            }))
            .execute();
    }
}

export async function setAppFeature(featureName, enabled) {
    try {
        await db().transaction().execute(async (trx) => {
            await writeAppFeaturesWithinTransaction(trx, { [featureName]: enabled });
        });

        // Clear cache
        appFeatureCache.clear();

        return true;
    } catch (error) {
        console.error('Error setting app feature:', error);
        return false;
    }
}

// Clear cache on demand
export function clearFeatureCache() {
    appFeatureCache.clear();
}

export async function getAllFeatures() {
    try {
        const features = await db()
            .selectFrom('app_features')
            .select(['name', 'status'])
            .orderBy('name', 'asc')
            .execute();

        const featureMap = withFeatureDefaults(features);
        return Object.fromEntries(
            Object.entries(featureMap)
                .sort(([a], [b]) => a.localeCompare(b))
        );
    } catch (error) {
        console.error('Error fetching all app features:', error);
        throw error;
    }
}

/**
 * Batch update multiple features
 * @param {Object} features - Object mapping feature names to enabled status
 * @returns {Promise<boolean>} Success status
 */
export async function setAppFeatures(features) {
    try {
        await db().transaction().execute(async (trx) => {
            await writeAppFeaturesWithinTransaction(trx, features);
        });

        // Clear cache after batch update
        appFeatureCache.clear();

        return true;
    } catch (error) {
        console.error('Error batch setting app features:', error);
        return false;
    }
}

/**
 * Delete a feature
 * @param {string} featureName - Feature name to delete
 * @returns {Promise<boolean>} Success status
 */
export async function deleteAppFeature(featureName) {
    try {
        const result = await db()
            .deleteFrom('app_features')
            .where('name', '=', featureName)
            .executeTakeFirst();
            
        // Clear cache after delete
        appFeatureCache.clear();
        
        return result.numDeletedRows > 0;
    } catch (error) {
        console.error('Error deleting app feature:', error);
        return false;
    }
}
