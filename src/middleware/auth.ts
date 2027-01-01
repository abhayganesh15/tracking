import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '../lib/firebase-admin.ts';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { users } from '../db/schema.ts';

export interface AppUser {
  id: number;
  uid: string;
  email: string;
  name: string;
  role: 'admin' | 'inspector' | 'conductor';
  badgeId: string | null;
  active: boolean;
}

export interface AuthRequest extends Request {
  decodedToken?: DecodedIdToken;
  appUser?: AppUser;
}

async function syncUserFromToken(token: DecodedIdToken): Promise<AppUser> {
  const email = (token.email ?? '').toLowerCase();
  const name = token.name ?? (email ? email.split('@')[0] : 'Operator');

  const existing = await db.select().from(users).where(eq(users.uid, token.uid));
  if (existing[0]) {
    const updated = await db
      .update(users)
      .set({ email: email || existing[0].email, name: name || existing[0].name })
      .where(eq(users.uid, token.uid))
      .returning();
    const u = updated[0];
    return {
      id: u.id,
      uid: u.uid,
      email: u.email,
      name: u.name,
      role: u.role as AppUser['role'],
      badgeId: u.badgeId,
      active: u.active,
    };
  }

  // First user or designated project owner becomes admin
  const countRes = await db.select({ cnt: sql<number>`count(*)::int` }).from(users);
  const isFirst = (countRes[0]?.cnt ?? 0) === 0;
  const initialRole: AppUser['role'] =
    isFirst || email === 'abhayganesh15@gmail.com' ? 'admin' : 'inspector';

  const inserted = await db
    .insert(users)
    .values({
      uid: token.uid,
      email,
      name,
      role: initialRole,
      badgeId: isFirst ? 'ADM-001' : `OP-${String(Math.floor(100 + Math.random() * 899))}`,
      active: true,
    })
    .onConflictDoUpdate({
      target: users.uid,
      set: { email },
    })
    .returning();

  const u = inserted[0];
  return {
    id: u.id,
    uid: u.uid,
    email: u.email,
    name: u.name,
    role: u.role as AppUser['role'],
    badgeId: u.badgeId,
    active: u.active,
  };
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Missing token' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: Empty token' });
    return;
  }

  try {
    const decoded = await adminAuth.verifyIdToken(token);
    req.decodedToken = decoded;
    req.appUser = await syncUserFromToken(decoded);
    if (!req.appUser.active) {
      res.status(403).json({ error: 'Account is disabled. Contact administrator.' });
      return;
    }
    next();
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
};

export const requireRole = (...allowed: Array<AppUser['role']>) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    const role = req.appUser?.role;
    if (!role || !allowed.includes(role)) {
      res.status(403).json({ error: `Forbidden: Requires role ${allowed.join(' or ')}` });
      return;
    }
    next();
  };
};
