#!/usr/bin/env node

// Sanitize stored audit log entries. Use --dry-run to preview changes.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, initializeDatabase, isSqlite } from '../lib/kyselyDb.js';
import { sanitizeData } from '../lib/dataSanitizer.js';

export function decodeAuditLogData(value, sqlite) {
    if (!sqlite) return value;
    if (typeof value !== 'string') {
        throw new Error('SQLite audit log data must be serialized JSON text');
    }
    return JSON.parse(value);
}

export async function cleanAuditLogs({ dryRun, database, sqlite }) {
    if (typeof dryRun !== 'boolean') throw new Error('cleanAuditLogs requires dryRun');
    if (!database || typeof database.transaction !== 'function') throw new Error('cleanAuditLogs requires database');
    if (typeof sqlite !== 'boolean') throw new Error('cleanAuditLogs requires sqlite');
    console.log('🧹 Starting audit log cleanup process...');
    console.log(`Mode: ${dryRun ? 'DRY RUN (no changes will be made)' : 'LIVE (will update database)'}`);

    return database.transaction().execute(async (trx) => {
        const logs = await trx
            .selectFrom('audit_logs')
            .select(['id', 'actor_id', 'action', 'target_type', 'target_id', 'data', 'created_at'])
            .orderBy('created_at', 'desc')
            .execute();
        
        console.log(`📊 Found ${logs.length} audit log entries to process`);
        
        let cleanedCount = 0;
        let sensitiveCount = 0;
        const sensitiveActions = [];
        
        for (const log of logs) {
            try {
                // Parse the existing data
                const originalData = decodeAuditLogData(log.data, sqlite);
                
                // Sanitize the data
                const sanitizedData = sanitizeData(originalData, {
                    redactWith: '[REDACTED]',
                    maxDepth: 5
                });
                
                // Check if data was changed (contains sensitive info)
                const originalStr = JSON.stringify(originalData);
                const sanitizedStr = JSON.stringify(sanitizedData);
                
                if (originalStr !== sanitizedStr) {
                    sensitiveCount++;
                    sensitiveActions.push({
                        id: log.id,
                        action: log.action,
                        created_at: log.created_at,
                        actor_id: log.actor_id
                    });
                    
                    console.log(`⚠️  Found sensitive data in log ID ${log.id} (${log.action}) from ${log.created_at}`);
                    
                    // Check for obvious password fields
                    if (originalStr.toLowerCase().includes('password') && !originalStr.includes('[REDACTED]')) {
                        console.log(`🚨 CRITICAL: Log ID ${log.id} contains password data!`);
                    }
                    
                    if (!dryRun) {
                        // Update the database with sanitized data
                        await trx
                            .updateTable('audit_logs')
                            .set({ data: sanitizedStr })
                            .where('id', '=', log.id)
                            .execute();
                        cleanedCount++;
                    }
                }
            } catch (cause) {
                throw new Error(`Failed to sanitize audit log ${log.id}`, { cause });
            }
        }
        
        console.log('\n📈 Cleanup Summary:');
        console.log(`   Total logs processed: ${logs.length}`);
        console.log(`   Logs containing sensitive data: ${sensitiveCount}`);
        if (!dryRun) {
            console.log(`   Logs cleaned: ${cleanedCount}`);
        }
        
        if (sensitiveCount > 0) {
            console.log('\n🚨 Sensitive Data Found In These Actions:');
            const actionCounts = {};
            sensitiveActions.forEach(item => {
                actionCounts[item.action] = (actionCounts[item.action] || 0) + 1;
            });
            
            Object.entries(actionCounts).forEach(([action, count]) => {
                console.log(`   ${action}: ${count} logs`);
            });
            
            if (dryRun) {
                console.log('\n⚠️  This was a dry run. To actually clean the data, run:');
                console.log('   node scripts/cleanAuditLogs.js');
            } else {
                console.log('\n✅ Sensitive data has been cleaned from audit logs');
            }
        } else {
            console.log('\n✅ No sensitive data found in audit logs');
        }
        return { dryRun, totalLogs: logs.length, sensitiveCount, cleanedCount };
    });
}

async function main() {
    const args = process.argv.slice(2);
    if (args.some((arg) => arg !== '--dry-run')) {
        throw new Error('Usage: node scripts/cleanAuditLogs.js [--dry-run]');
    }
    let initialized = false;
    let operationError = null;
    try {
        await initializeDatabase();
        initialized = true;
        await cleanAuditLogs({
            dryRun: args.includes('--dry-run'),
            database: getDb(),
            sqlite: isSqlite()
        });
        console.log('🏁 Audit log cleanup completed');
    } catch (error) {
        operationError = error;
        console.error('💥 Cleanup failed:', error);
        process.exitCode = 1;
    } finally {
        if (initialized) {
            try {
                await getDb().destroy();
            } catch (destroyError) {
                if (operationError) {
                    console.error('💥 Cleanup and database teardown both failed:', new AggregateError([operationError, destroyError]));
                } else {
                    console.error('💥 Database teardown failed:', destroyError);
                }
                process.exitCode = 1;
            }
        }
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main();
}
