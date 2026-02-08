import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/db.js';
import { config } from '../config.js';
import { requireAuth, type AuthRequest, type JwtPayload } from '../middleware/auth.js';
import { writeAudit } from '../services/audit.js';
import type { Role } from '../middleware/auth.js';

export const authRouter = Router();

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    res.status(400).json({ error: 'Email and password required' });
    return;
  }
  const user = await prisma.user.findUnique({ where: { email: String(email).trim().toLowerCase() } });
  if (!user || !(await bcrypt.compare(String(password), user.password))) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }
  const payload: JwtPayload = { userId: user.id, email: user.email, role: user.role };
  const token = jwt.sign(payload, config.jwtSecret, { expiresIn: '7d' });
  await writeAudit({
    action: 'USER_LOGIN',
    actorId: user.id,
    entityType: 'user',
    entityId: user.id,
    details: { email: user.email },
    ip: req.ip ?? req.socket.remoteAddress,
  });
  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
  });
});

authRouter.post('/register', async (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !password || !name) {
    res.status(400).json({ error: 'Email, password, and name required' });
    return;
  }
  const emailNorm = String(email).trim().toLowerCase();
  if (password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters' });
    return;
  }
  const existing = await prisma.user.findUnique({ where: { email: emailNorm } });
  if (existing) {
    res.status(409).json({ error: 'Email already registered' });
    return;
  }
  const hashed = await bcrypt.hash(String(password), 12);
  const user = await prisma.user.create({
    data: {
      email: emailNorm,
      name: String(name).trim(),
      role: 'STUDENT',
      password: hashed,
    },
  });
  const payload: JwtPayload = { userId: user.id, email: user.email, role: user.role };
  const token = jwt.sign(payload, config.jwtSecret, { expiresIn: '7d' });
  res.status(201).json({
    token,
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
  });
});

authRouter.get('/me', requireAuth, async (req: AuthRequest, res) => {
  if (!req.user) return;
  const user = await prisma.user.findUnique({
    where: { id: req.user.userId },
    select: { id: true, email: true, name: true, role: true },
  });
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  res.json(user);
});

// ——— Change password (authenticated staff/admin). Rate-limited, validated, audited. ———
const CHANGE_PW_WINDOW_MS = 15 * 60 * 1000;
const CHANGE_PW_MAX_ATTEMPTS = 5;
const changePasswordAttempts = new Map<string, { count: number; firstAt: number }>();

function checkChangePasswordRateLimit(userId: string): boolean {
  const now = Date.now();
  const entry = changePasswordAttempts.get(userId);
  if (!entry) return true;
  if (now - entry.firstAt > CHANGE_PW_WINDOW_MS) {
    changePasswordAttempts.delete(userId);
    return true;
  }
  return entry.count < CHANGE_PW_MAX_ATTEMPTS;
}

function recordChangePasswordAttempt(userId: string): void {
  const now = Date.now();
  const entry = changePasswordAttempts.get(userId);
  if (!entry) {
    changePasswordAttempts.set(userId, { count: 1, firstAt: now });
    return;
  }
  if (now - entry.firstAt > CHANGE_PW_WINDOW_MS) {
    changePasswordAttempts.set(userId, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
}

function clearChangePasswordAttempts(userId: string): void {
  changePasswordAttempts.delete(userId);
}

function validateNewPassword(password: string): { valid: boolean; error?: string } {
  if (password.length < 8) return { valid: false, error: 'Password must be at least 8 characters' };
  if (!/[A-Z]/.test(password)) return { valid: false, error: 'Password must contain at least one uppercase letter' };
  if (!/[0-9]/.test(password)) return { valid: false, error: 'Password must contain at least one number' };
  if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password)) return { valid: false, error: 'Password must contain at least one symbol' };
  return { valid: true };
}

authRouter.post('/change-password', requireAuth, async (req: AuthRequest, res) => {
  const userId = req.user!.userId;
  if (!checkChangePasswordRateLimit(userId)) {
    res.status(429).json({
      error: 'Too many attempts. Please try again in 15 minutes.',
    });
    return;
  }
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || typeof currentPassword !== 'string' || !newPassword || typeof newPassword !== 'string') {
    res.status(400).json({ error: 'Current password and new password are required' });
    return;
  }
  const validation = validateNewPassword(newPassword);
  if (!validation.valid) {
    res.status(400).json({ error: validation.error });
    return;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, password: true },
  });
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  const currentMatch = await bcrypt.compare(String(currentPassword), user.password);
  if (!currentMatch) {
    recordChangePasswordAttempt(userId);
    res.status(401).json({ error: 'Current password is incorrect' });
    return;
  }
  const hashed = await bcrypt.hash(String(newPassword), 12);
  await prisma.user.update({
    where: { id: userId },
    data: { password: hashed },
  });
  clearChangePasswordAttempts(userId);
  await writeAudit({
    action: 'USER_PASSWORD_CHANGED',
    actorId: userId,
    entityType: 'user',
    entityId: userId,
    details: { message: 'Password changed successfully' },
    ip: req.ip ?? req.socket.remoteAddress,
  });
  res.json({ message: 'Password updated successfully' });
});

// Seed admin (optional, only if no users exist). Add resetAdminPassword: true to reset existing admin password.
authRouter.post('/seed', async (req, res) => {
  try {
    const { adminEmail, adminPassword, adminName, resetAdminPassword } = req.body;
    if (!adminEmail || !adminPassword || !adminName) {
      res.status(400).json({ error: 'adminEmail, adminPassword, adminName required' });
      return;
    }
    const emailNorm = String(adminEmail).trim().toLowerCase();
    const hashed = await bcrypt.hash(String(adminPassword), 12);

    if (resetAdminPassword) {
      const admin = await prisma.user.findFirst({
        where: { email: emailNorm, role: 'ADMIN' },
      });
      if (!admin) {
        res.status(404).json({ error: 'No admin user found with that email. Run seed without resetAdminPassword first.' });
        return;
      }
      await prisma.user.update({
        where: { id: admin.id },
        data: { password: hashed, name: String(adminName) },
      });
      res.json({ message: 'Admin password reset. Sign in with the new password.' });
      return;
    }

    const existing = await prisma.user.count();
    if (existing > 0) {
      res.status(400).json({
        error: 'Users already exist',
        hint: 'To reset the admin password, call seed again with body: { ..., "resetAdminPassword": true }',
      });
      return;
    }

    const admin = await prisma.user.create({
      data: {
        email: emailNorm,
        name: String(adminName),
        role: 'ADMIN',
        password: hashed,
      },
    });
    const fee = await prisma.feeSchedule.create({
      data: {
        amount: 0,
        currency: 'NGN',
        name: 'Initial',
        setByUserId: admin.id,
      },
    });
    res.json({
      message: 'Admin and initial fee created',
      adminId: admin.id,
      feeId: fee.id,
    });
  } catch (err) {
    console.error('Seed error:', err);
    const message = err instanceof Error ? err.message : 'Seed failed';
    res.status(500).json({ error: 'Seed failed', details: message });
  }
});
