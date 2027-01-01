import { db } from '../db/index.ts';
import { auditLogs } from '../db/schema.ts';
import type { AppUser } from '../middleware/auth.ts';

export async function logAudit(
  actor: Pick<AppUser, 'id' | 'email' | 'role'> | null,
  action: string,
  entityType: string,
  entityId: string | number,
  details: string,
): Promise<void> {
  try {
    await db.insert(auditLogs).values({
      userId: actor?.id ?? null,
      userEmail: actor?.email ?? 'system',
      role: actor?.role ?? 'system',
      action,
      entityType,
      entityId: String(entityId),
      details,
    });
  } catch (err) {
    console.error('Failed to record audit log:', err);
  }
}
