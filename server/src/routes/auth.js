import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { body, validationResult } from 'express-validator';
import { db } from '../db.js';
import { config } from '../config.js';
import { validatePasswordStrength } from '../lib/password.js';
import { logAudit } from '../lib/audit.js';
import { authenticate } from '../middleware/auth.js';

const router = Router();

router.post('/login',
  body('username').trim().notEmpty().withMessage('Username is required'),
  body('password').notEmpty().withMessage('Password is required'),
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const msg = errors.array().map((e) => e.msg).join('; ');
        return res.status(400).json({ error: msg, errors: errors.array() });
      }
      const { username, password } = req.body;
      const user = db.prepare(`
        SELECT u.id, u.username, u.password_hash, u.full_name, u.role_id, u.branch_id, u.is_active, r.name as role_name
        FROM users u
        JOIN roles r ON r.id = u.role_id
        WHERE u.username = ? COLLATE NOCASE
      `).get(username);
      if (!user || !user.is_active) {
        console.log('[auth] Login failed: user not found or inactive:', username);
        logAudit({ userId: null, action: 'login_failed', resourceType: 'auth', details: { username }, req });
        return res.status(401).json({ error: 'Invalid username or password' });
      }
      const match = await bcrypt.compare(password, user.password_hash);
      if (!match) {
        console.log('[auth] Login failed: wrong password for user:', user.username);
        logAudit({ userId: user.id, action: 'login_failed', resourceType: 'auth', details: { reason: 'bad_password' }, req });
        return res.status(401).json({ error: 'Invalid username or password' });
      }
      db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
      const token = jwt.sign(
        { userId: user.id },
        config.jwtSecret,
        { expiresIn: config.jwtExpiresIn }
      );
      console.log('[auth] Login success:', user.username);
      logAudit({ userId: user.id, action: 'login', resourceType: 'auth', req });
      const branch = user.branch_id ? db.prepare('SELECT id, code, name FROM branches WHERE id = ?').get(user.branch_id) : null;
      return res.json({
        token,
        user: {
          id: user.id,
          username: user.username,
          fullName: user.full_name,
          roleName: user.role_name,
          roleId: user.role_id,
          branchId: user.branch_id,
          branch: branch ? { id: branch.id, code: branch.code, name: branch.name } : null,
        },
      });
    } catch (err) {
      console.error('[auth] Login error:', err);
      const isDbError = err?.message?.includes('SQLITE') || err?.code === 'SQLITE_ERROR';
      return res.status(500).json({
        error: isDbError
          ? 'Database not set up. Run from project root: npm run db:init && npm run db:seed'
          : 'Server error',
      });
    }
  }
);

router.get('/me', authenticate, (req, res) => {
  const branch = req.user.branchId ? db.prepare('SELECT id, code, name FROM branches WHERE id = ?').get(req.user.branchId) : null;
  res.json({
    user: {
      id: req.user.id,
      username: req.user.username,
      email: req.user.email,
      fullName: req.user.fullName,
      roleName: req.user.roleName,
      roleId: req.user.roleId,
      branchId: req.user.branchId,
      branch: branch ? { id: branch.id, code: branch.code, name: branch.name } : null,
    },
  });
});

router.post('/change-password', authenticate,
  body('currentPassword').notEmpty().withMessage('Current password is required'),
  body('newPassword').notEmpty().withMessage('New password is required'),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const { currentPassword, newPassword } = req.body;
    const { valid, errors: strengthErrors } = validatePasswordStrength(newPassword);
    if (!valid) return res.status(400).json({ error: 'Weak password', details: strengthErrors });
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    const match = await bcrypt.compare(currentPassword, row.password_hash);
    if (!match) return res.status(400).json({ error: 'Current password is incorrect' });
    const hash = await bcrypt.hash(newPassword, 12);
    db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?").run(hash, req.user.id);
    logAudit({ userId: req.user.id, action: 'password_change', resourceType: 'user', resourceId: req.user.id, req });
    res.json({ message: 'Password updated' });
  }
);

export default router;
