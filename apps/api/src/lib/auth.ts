import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyRequest } from 'fastify';
import { pool } from './db.js';
import { config } from './config.js';

export type Actor = { id: string; loginName: string; displayName: string; roles: string[]; permissions: Set<string>; sessionId: string; defaultLocationId: string | null };
export const sessionCookie = 'clarity_session';
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export async function passwordHash(password: string) { return bcrypt.hash(password, 12); }
export async function passwordVerify(password: string, passwordHashValue: string) { return bcrypt.compare(password, passwordHashValue); }
export function createToken() { return randomBytes(32).toString('base64url'); }
export function sessionCookieOptions() { return { path: '/', httpOnly: true, sameSite: 'strict' as const, secure: config.COOKIE_SECURE === 'true', maxAge: 60 * 60 * 12 }; }
export async function getActor(request: FastifyRequest): Promise<Actor | null> {
  const token = request.cookies[sessionCookie]; if (!token) return null;
  const { rows } = await pool.query(`SELECT s.id session_id,u.id,u.login_name,u.display_name,
    array_remove(array_agg(DISTINCT r.code),NULL) roles, array_remove(array_agg(DISTINCT p.code),NULL) permissions
    FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN user_roles ur ON ur.user_id=u.id LEFT JOIN roles r ON r.id=ur.role_id LEFT JOIN role_permissions rp ON rp.role_id=r.id LEFT JOIN permissions p ON p.id=rp.permission_id
    WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.is_active GROUP BY s.id,u.id`, [tokenHash(token)]);
  if (!rows[0]) return null;
  const row = rows[0];
  // Fetch default_location_id separately — column added by migration 005, may not exist yet
  let defaultLocationId: string | null = null;
  try {
    const loc = await pool.query('SELECT default_location_id FROM users WHERE id=$1', [row.id]);
    defaultLocationId = loc.rows[0]?.default_location_id ?? null;
  } catch { /* column not yet migrated — treat as null */ }
  return { id: row.id, loginName:row.login_name, displayName: row.display_name, roles: row.roles ?? [], permissions: new Set(row.permissions ?? []), sessionId: row.session_id, defaultLocationId };
}
export function clientIp(request: FastifyRequest): string | null {
  // x-forwarded-for is set by Vercel/Cloudflare with the real client IP
  const fwd = request.headers['x-forwarded-for'];
  if (fwd) {
    const first = (Array.isArray(fwd) ? fwd[0] : fwd).split(',')[0].trim();
    if (first) return first;
  }
  return request.ip || null;
}
