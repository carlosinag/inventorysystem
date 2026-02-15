import { Router } from 'express';
import { body, validationResult, query } from 'express-validator';
import { db } from '../db.js';
import { logAudit } from '../lib/audit.js';
import { authenticate, requireMainOfficeOrSuper } from '../middleware/auth.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.isAbsolute(config.uploadDir) ? config.uploadDir : path.join(__dirname, '..', '..', config.uploadDir);
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const safe = Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, `${Date.now()}-${safe}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB

const router = Router();

router.use(authenticate);

function canAccessReport(user, report) {
  if (user.roleName === 'super_admin' || user.roleName === 'main_office') return true;
  return user.branchId === report.branch_id;
}

function canEditReport(user, report) {
  if (user.roleName === 'super_admin') return true;
  if (user.roleName === 'main_office') return report.status !== 'approved';
  return user.branchId === report.branch_id && report.submitted_by === user.id && report.status === 'draft';
}

router.get('/', (req, res) => {
  const { branch_id, status, limit = 50, offset = 0 } = req.query;
  let sql = `
    SELECT r.id, r.branch_id, r.report_period_start, r.report_period_end, r.status, r.notes, r.created_at, r.submitted_at, r.approved_at,
           b.code as branch_code, b.name as branch_name,
           u.full_name as submitted_by_name
    FROM inventory_reports r
    JOIN branches b ON b.id = r.branch_id
    JOIN users u ON u.id = r.submitted_by
    WHERE 1=1
  `;
  const params = [];
  if (req.user.roleName === 'branch_user') {
    sql += ' AND r.branch_id = ?';
    params.push(req.user.branchId);
  }
  if (branch_id) {
    sql += ' AND r.branch_id = ?';
    params.push(branch_id);
  }
  if (status) {
    sql += ' AND r.status = ?';
    params.push(status);
  }
  sql += ' ORDER BY r.updated_at DESC LIMIT ? OFFSET ?';
  params.push(parseInt(limit, 10), parseInt(offset, 10));
  const reports = db.prepare(sql).all(...params);
  res.json({ reports });
});

router.get('/dashboard', (req, res) => {
  let branchFilter = '';
  const params = [];
  if (req.user.roleName === 'branch_user') {
    branchFilter = ' AND branch_id = ?';
    params.push(req.user.branchId);
  }
  const byStatus = db.prepare(`
    SELECT status, COUNT(*) as count FROM inventory_reports WHERE 1=1 ${branchFilter}
    GROUP BY status
  `).all(...params);
  const recent = db.prepare(`
    SELECT r.id, r.branch_id, r.status, r.report_period_start, r.report_period_end, r.submitted_at, b.name as branch_name
    FROM inventory_reports r
    JOIN branches b ON b.id = r.branch_id
    WHERE 1=1 ${branchFilter}
    ORDER BY r.updated_at DESC LIMIT 10
  `).all(...params);
  const totalReports = db.prepare(`SELECT COUNT(*) as c FROM inventory_reports WHERE 1=1 ${branchFilter}`).get(...params);
  res.json({ byStatus, recent, totalReports: totalReports?.c ?? 0 });
});

router.post('/',
  [
    body('report_period_start').notEmpty().isDate(),
    body('report_period_end').notEmpty().isDate(),
    body('notes').optional().trim().isLength({ max: 2000 }),
  ],
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
    const { report_period_start, report_period_end, notes } = req.body;
    const branchId = req.user.roleName === 'branch_user' ? req.user.branchId : req.body.branch_id;
    if (!branchId) return res.status(400).json({ error: 'Branch is required' });
    if (req.user.roleName === 'branch_user' && branchId !== req.user.branchId) {
      return res.status(403).json({ error: 'Can only create reports for your branch' });
    }
    const result = db.prepare(`
      INSERT INTO inventory_reports (branch_id, submitted_by, report_period_start, report_period_end, notes, status)
      VALUES (?, ?, ?, ?, ?, 'draft')
    `).run(branchId, req.user.id, report_period_start, report_period_end, notes || null);
    logAudit({ userId: req.user.id, action: 'report_create', resourceType: 'inventory_report', resourceId: result.lastInsertRowid, details: { branchId }, req });
    res.status(201).json({ id: result.lastInsertRowid, message: 'Report created' });
  }
);

router.get('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const report = db.prepare(`
    SELECT r.*, b.code as branch_code, b.name as branch_name,
           u.full_name as submitted_by_name,
           approver.full_name as approved_by_name
    FROM inventory_reports r
    JOIN branches b ON b.id = r.branch_id
    JOIN users u ON u.id = r.submitted_by
    LEFT JOIN users approver ON approver.id = r.approved_by
    WHERE r.id = ?
  `).get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!canAccessReport(req.user, report)) return res.status(403).json({ error: 'Access denied' });
  const items = db.prepare('SELECT id, item_name, category, quantity, unit, notes FROM inventory_items WHERE report_id = ? ORDER BY id').all(id);
  const attachments = db.prepare('SELECT id, file_name, file_size, created_at FROM report_attachments WHERE report_id = ?').all(id);
  res.json({ report: { ...report, items, attachments } });
});

router.patch('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!canEditReport(req.user, report)) return res.status(403).json({ error: 'Cannot edit this report' });
  const { report_period_start, report_period_end, notes, status } = req.body;
  const updates = {};
  if (report_period_start !== undefined) updates.report_period_start = report_period_start;
  if (report_period_end !== undefined) updates.report_period_end = report_period_end;
  if (notes !== undefined) updates.notes = notes;
  if (status !== undefined && ['draft', 'submitted', 'approved', 'rejected'].includes(status)) updates.status = status;
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields' });
  if (updates.status === 'submitted') {
    updates.submitted_at = new Date().toISOString();
    db.prepare("UPDATE inventory_reports SET status = ?, submitted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run('submitted', id);
    db.prepare('UPDATE inventory_reports SET report_period_start = ?, report_period_end = ?, notes = ? WHERE id = ?').run(
      updates.report_period_start ?? report.report_period_start,
      updates.report_period_end ?? report.report_period_end,
      updates.notes ?? report.notes,
      id
    );
    logAudit({ userId: req.user.id, action: 'report_submit', resourceType: 'inventory_report', resourceId: id, req });
    const mainOfficeUsers = db.prepare('SELECT id FROM users WHERE role_id = 2 AND is_active = 1').all();
    for (const u of mainOfficeUsers) {
      db.prepare(`
        INSERT INTO notifications (user_id, title, message, type, related_type, related_id)
        VALUES (?, 'New report submitted', ?, 'info', 'inventory_report', ?)
      `).run(u.id, `Branch ${report.branch_id} submitted an inventory report.`, id);
    }
  } else {
    const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE inventory_reports SET ${setClause}, updated_at = datetime('now') WHERE id = ?`).run(...Object.values(updates), id);
  }
  logAudit({ userId: req.user.id, action: 'report_update', resourceType: 'inventory_report', resourceId: id, details: updates, req });
  res.json({ message: 'Updated' });
});

router.post('/:id/approve', requireMainOfficeOrSuper, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (report.status !== 'submitted') return res.status(400).json({ error: 'Only submitted reports can be approved' });
  db.prepare("UPDATE inventory_reports SET status = ?, approved_by = ?, approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run('approved', req.user.id, id);
  logAudit({ userId: req.user.id, action: 'report_approve', resourceType: 'inventory_report', resourceId: id, req });
  res.json({ message: 'Report approved' });
});

router.post('/:id/reject', requireMainOfficeOrSuper, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { reason } = req.body || {};
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (report.status !== 'submitted') return res.status(400).json({ error: 'Only submitted reports can be rejected' });
  db.prepare("UPDATE inventory_reports SET status = ?, rejection_reason = ?, approved_by = ?, approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run('rejected', reason || null, req.user.id, id);
  logAudit({ userId: req.user.id, action: 'report_reject', resourceType: 'inventory_report', resourceId: id, details: { reason }, req });
  res.json({ message: 'Report rejected' });
});

router.delete('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (req.user.roleName !== 'super_admin' && !(req.user.branchId === report.branch_id && report.submitted_by === req.user.id && report.status === 'draft')) {
    return res.status(403).json({ error: 'Only draft reports you submitted can be deleted' });
  }
  db.prepare('DELETE FROM inventory_reports WHERE id = ?').run(id);
  logAudit({ userId: req.user.id, action: 'report_delete', resourceType: 'inventory_report', resourceId: id, req });
  res.json({ message: 'Report deleted' });
});

router.post('/:id/items', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!canEditReport(req.user, report)) return res.status(403).json({ error: 'Cannot edit this report' });
  const { item_name, category, quantity, unit, notes } = req.body;
  if (!item_name || quantity == null) return res.status(400).json({ error: 'item_name and quantity required' });
  const result = db.prepare(`
    INSERT INTO inventory_items (report_id, item_name, category, quantity, unit, notes)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, String(item_name).trim(), category?.trim() || null, parseInt(quantity, 10) || 0, unit?.trim() || 'pcs', notes?.trim() || null);
  logAudit({ userId: req.user.id, action: 'item_create', resourceType: 'inventory_item', resourceId: result.lastInsertRowid, details: { reportId: id }, req });
  res.status(201).json({ id: result.lastInsertRowid });
});

router.patch('/:reportId/items/:itemId', (req, res) => {
  const reportId = parseInt(req.params.reportId, 10);
  const itemId = parseInt(req.params.itemId, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!canEditReport(req.user, report)) return res.status(403).json({ error: 'Cannot edit this report' });
  const { item_name, category, quantity, unit, notes } = req.body;
  const updates = {};
  if (item_name !== undefined) updates.item_name = String(item_name).trim();
  if (category !== undefined) updates.category = category?.trim() || null;
  if (quantity !== undefined) updates.quantity = parseInt(quantity, 10) || 0;
  if (unit !== undefined) updates.unit = unit?.trim() || 'pcs';
  if (notes !== undefined) updates.notes = notes?.trim() || null;
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No fields to update' });
  const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
  db.prepare(`UPDATE inventory_items SET ${setClause}, updated_at = datetime('now') WHERE id = ? AND report_id = ?`).run(...Object.values(updates), itemId, reportId);
  logAudit({ userId: req.user.id, action: 'item_update', resourceType: 'inventory_item', resourceId: itemId, req });
  res.json({ message: 'Updated' });
});

router.delete('/:reportId/items/:itemId', (req, res) => {
  const reportId = parseInt(req.params.reportId, 10);
  const itemId = parseInt(req.params.itemId, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(reportId);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!canEditReport(req.user, report)) return res.status(403).json({ error: 'Cannot edit this report' });
  db.prepare('DELETE FROM inventory_items WHERE id = ? AND report_id = ?').run(itemId, reportId);
  logAudit({ userId: req.user.id, action: 'item_delete', resourceType: 'inventory_item', resourceId: itemId, req });
  res.json({ message: 'Deleted' });
});

router.post('/:id/attachments', upload.single('file'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const report = db.prepare('SELECT * FROM inventory_reports WHERE id = ?').get(id);
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!canEditReport(req.user, report)) return res.status(403).json({ error: 'Cannot edit this report' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const result = db.prepare(`
    INSERT INTO report_attachments (report_id, file_name, file_path, file_size, uploaded_by)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, req.file.originalname, req.file.filename, req.file.size, req.user.id);
  logAudit({ userId: req.user.id, action: 'attachment_upload', resourceType: 'report_attachment', resourceId: result.lastInsertRowid, req });
  res.status(201).json({ id: result.lastInsertRowid, file_name: req.file.originalname });
});

export default router;
