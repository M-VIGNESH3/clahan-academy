"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const dotenv = __importStar(require("dotenv"));
dotenv.config();
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const pg_1 = require("pg");
pg_1.types.setTypeParser(1114, (str) => new Date(str.replace(' ', 'T') + 'Z'));
const jwt = __importStar(require("jsonwebtoken"));
const bcrypt = __importStar(require("bcryptjs"));
const redis_1 = require("redis");
const bullmq_1 = require("bullmq");
const app = (0, express_1.default)();
app.set('trust proxy', true);
const PORT = process.env.PORT || 4002;
const JWT_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || 'super_secret_access_token_key';
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception in admin-service:', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection in admin-service at:', promise, 'reason:', reason);
});
// Database Pool
const pool = new pg_1.Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@postgres:5432/clahan?sslmode=disable',
    max: 50,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
});
pool.on('error', (err) => {
    console.error('Unexpected error on idle pg client in admin-service:', err);
});
const query = (text, params) => pool.query(text, params);
// Migrate database on startup
(async () => {
    try {
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS raw_password VARCHAR(255)');
        console.log('Successfully ran database migrations in admin-service');
    }
    catch (err) {
        console.error('Error running migrations in admin-service:', err.message);
    }
})();
// Redis client for sending notification events
const redisClient = (0, redis_1.createClient)({
    url: process.env.REDIS_URL || 'redis://redis:6379',
});
redisClient.on('error', (err) => console.error('Redis Client Error', err));
(async () => {
    try {
        await redisClient.connect();
    }
    catch (err) {
        console.warn('Redis offline in Admin Service, notifications will log to console.');
    }
})();
// BullMQ Queue setup
const redisUrl = process.env.REDIS_URL || 'redis://redis:6379';
let redisHost = 'redis';
let redisPort = 6379;
try {
    const parsed = new URL(redisUrl);
    redisHost = parsed.hostname;
    redisPort = parseInt(parsed.port) || 6379;
}
catch (e) {
    // fallback
}
const notificationQueue = new bullmq_1.Queue('notification_queue', {
    connection: {
        host: redisHost,
        port: redisPort,
    }
});
async function queueNotification(event, payload) {
    try {
        await notificationQueue.add(event, payload, {
            attempts: 5,
            backoff: {
                type: 'exponential',
                delay: 2000,
            },
            removeOnComplete: true,
            removeOnFail: false,
        });
        console.log(`[Queue] Successfully added ${event} job for ${payload.email} to BullMQ`);
    }
    catch (err) {
        console.error('Queue notification error in BullMQ:', err.message);
        console.log(`[Notification Fallback] Event: ${event}, Payload:`, payload);
    }
}
async function queueNotificationsBulk(event, payloads) {
    try {
        if (payloads.length > 0) {
            await notificationQueue.addBulk(payloads.map(payload => ({
                name: event,
                data: payload,
                opts: {
                    attempts: 5,
                    backoff: {
                        type: 'exponential',
                        delay: 2000,
                    },
                    removeOnComplete: true,
                    removeOnFail: false,
                }
            })));
            console.log(`[Queue] Successfully added bulk ${event} jobs (Count: ${payloads.length}) to BullMQ`);
        }
    }
    catch (err) {
        console.error('Queue bulk notification error in BullMQ:', err.message);
        console.log(`[Notification Fallback] Bulk Event: ${event}, Count: ${payloads.length}`);
    }
}
// Security Middlewares
app.use((0, helmet_1.default)());
app.use((0, cors_1.default)());
app.use(express_1.default.json({ limit: '10mb' }));
// Disable caching for all API responses
app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    next();
});
const limiter = (0, express_rate_limit_1.default)({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.RATE_LIMIT_MAX || '10000'),
    validate: { trustProxy: false },
});
app.use(limiter);
// Roles allowed into admin-service at all. Individual routes narrow this
// further with requireOrgAdmin (excludes faculty) or requireFacultyOrAbove.
const adminRoles = ['admin', 'org_admin', 'super_admin', 'faculty'];
function authenticateAdmin(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token)
        return res.status(401).json({ error: 'Auth token required' });
    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err || !adminRoles.includes(decoded.role)) {
            return res.status(403).json({ error: 'Requires admin privileges' });
        }
        req.user = {
            userId: decoded.userId || decoded.id,
            role: decoded.role,
            email: decoded.email,
            orgId: decoded.orgId || null,
            dashboardRoute: decoded.dashboardRoute,
        };
        next();
    });
}
// Get the org ID for the current user.
// Super admin can pass ?orgId= query param to view any org's data (or none,
// for platform-wide totals). org_admin and faculty are always scoped to
// their own org — the query param is intentionally ignored for them so a
// non-super-admin can never widen or redirect their own scope.
// NOTE: for students/departments/batches/trainers (legacy tables), the org's
// "college_id" IS the organization id — see [[project context: college_id =
// org_id for students]] from Sprint 1 planning. This only resolves real data
// for organizations created via super-admin-service; legacy colleges/students
// predating multi-tenancy have no owning organization and won't match.
const getOrgId = (req) => {
    if (req.user?.role === 'super_admin') {
        return req.query.orgId || null;
    }
    return req.user?.orgId || null;
};
// Middleware: require org_admin or above (excludes faculty)
const requireOrgAdmin = (req, res, next) => {
    const allowed = ['admin', 'org_admin', 'super_admin'];
    if (!allowed.includes(req.user?.role || '')) {
        return res.status(403).json({ error: 'Admin access required' });
    }
    next();
};
// Middleware: require faculty or above
const requireFacultyOrAbove = (req, res, next) => {
    const allowed = ['admin', 'org_admin', 'super_admin', 'faculty'];
    if (!allowed.includes(req.user?.role || '')) {
        return res.status(403).json({ error: 'Faculty access required' });
    }
    next();
};
// Health Check
app.get('/health', (req, res) => {
    res.json({ status: 'healthy', service: 'admin-service' });
});
// --- Colleges ---
// NOTE: `colleges` is the legacy pre-multi-tenant table and has no owning
// organization column, so it cannot be org-scoped without a schema change
// (out of scope for admin-service-only changes). Left platform-wide.
app.get('/api/admin/colleges', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const result = await query(`
      SELECT c.*, COUNT(DISTINCT u.id) as student_count
      FROM colleges c
      LEFT JOIN users u ON u.college_id = c.id AND u.role = 'student'
      ${orgId ? 'WHERE c.id = $1' : ''}
      GROUP BY c.id
      ORDER BY c.name ASC
    `, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/colleges', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const { name } = req.body;
        if (!name)
            return res.status(400).json({ error: 'College name is required' });
        const result = await query('INSERT INTO colleges (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING *', [name]);
        res.status(201).json(result.rows[0]);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/colleges/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { id } = req.params;
        // Delete exams associated with college
        await client.query('DELETE FROM exams WHERE college_id = $1', [id]);
        // Delete batches associated with college
        await client.query('DELETE FROM batches WHERE college_id = $1', [id]);
        // Delete trainers associated with college
        await client.query('DELETE FROM trainers WHERE college_id = $1', [id]);
        // Delete departments associated with college
        await client.query('DELETE FROM departments WHERE college_id = $1', [id]);
        // Set college_id, department_id, batch_id to NULL for students of this college
        await client.query('UPDATE users SET college_id = NULL, department_id = NULL, batch_id = NULL WHERE college_id = $1', [id]);
        // Finally delete the college itself
        await client.query('DELETE FROM colleges WHERE id = $1', [id]);
        await client.query('COMMIT');
        res.json({ message: 'College and all associated data deleted successfully' });
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    }
    finally {
        client.release();
    }
});
// --- Departments ---
app.get('/api/admin/departments', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const result = await query(`
      SELECT d.*, c.name as college_name, COUNT(u.id) as student_count
      FROM departments d
      LEFT JOIN colleges c ON d.college_id = c.id
      LEFT JOIN users u ON u.department_id = d.id AND u.role = 'student' AND u.status = 'active'
      ${orgId ? 'WHERE d.college_id = $1' : ''}
      GROUP BY d.id, c.name
      ORDER BY c.name ASC, d.name ASC
    `, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/departments', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { name } = req.body;
        // org_admin/faculty are forced onto their own org; only an unscoped
        // super_admin request may target an arbitrary college via body.collegeId.
        const collegeId = orgId || req.body.collegeId;
        if (!collegeId || !name)
            return res.status(400).json({ error: 'College ID and department name are required' });
        const result = await query('INSERT INTO departments (college_id, name) VALUES ($1, $2) ON CONFLICT (college_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING *', [collegeId, name]);
        res.status(201).json(result.rows[0]);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/departments/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        const orgId = getOrgId(req);
        await client.query('BEGIN');
        const { id } = req.params;
        if (orgId) {
            const owns = await client.query('SELECT id FROM departments WHERE id = $1 AND college_id = $2', [id, orgId]);
            if (owns.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Department not found' });
            }
        }
        await client.query('DELETE FROM exams WHERE department_id = $1', [id]);
        await client.query('UPDATE users SET department_id = NULL WHERE department_id = $1', [id]);
        await client.query('DELETE FROM departments WHERE id = $1', [id]);
        await client.query('COMMIT');
        res.json({ message: 'Department and associated data deleted successfully' });
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    }
    finally {
        client.release();
    }
});
// --- Batches ---
app.get('/api/admin/batches', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        // student_count unions batch_students (CRT/training enrollment) with the
        // legacy users.batch_id FK (academic batches) - same pattern as
        // faculty-service's MY_STUDENT_IDS_SUBQUERY - so CRT/training batch cards
        // reflect members added via the batch_students junction table too.
        const result = await query(`
      SELECT b.*, c.name as college_name,
        (
          SELECT COUNT(DISTINCT student_id) FROM (
            SELECT student_id FROM batch_students WHERE batch_id = b.id
            UNION
            SELECT id as student_id FROM users WHERE batch_id = b.id AND role = 'student' AND status = 'active'
          ) combined
        ) as student_count
      FROM batches b
      LEFT JOIN colleges c ON b.college_id = c.id
      ${orgId ? 'WHERE b.college_id = $1' : ''}
      ORDER BY b.batch_type ASC, b.name ASC
    `, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.get('/api/admin/colleges/:collegeId/batches', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { collegeId } = req.params;
        if (orgId && collegeId !== orgId) {
            return res.status(403).json({ error: 'Cannot view another organization\'s batches' });
        }
        const result = await query('SELECT * FROM batches WHERE college_id = $1 ORDER BY name ASC', [collegeId]);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/colleges/:collegeId/batches', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { collegeId } = req.params;
        const { name, batchType, description } = req.body;
        if (orgId && collegeId !== orgId) {
            return res.status(403).json({ error: 'Cannot create a batch for another organization' });
        }
        if (!name)
            return res.status(400).json({ error: 'Batch name is required' });
        const result = await query(`INSERT INTO batches (college_id, name, batch_type, description)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (college_id, name) DO UPDATE SET
         name = EXCLUDED.name,
         batch_type = EXCLUDED.batch_type,
         description = EXCLUDED.description
       RETURNING *`, [collegeId, name, batchType || 'academic', description || null]);
        res.status(201).json(result.rows[0]);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/batches/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        const orgId = getOrgId(req);
        await client.query('BEGIN');
        const { id } = req.params;
        if (orgId) {
            const owns = await client.query('SELECT id FROM batches WHERE id = $1 AND college_id = $2', [id, orgId]);
            if (owns.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Batch not found' });
            }
        }
        await client.query('UPDATE exams SET batch_id = NULL WHERE batch_id = $1', [id]);
        await client.query('UPDATE users SET batch_id = NULL WHERE batch_id = $1', [id]);
        await client.query('UPDATE trainers SET batch_id = NULL WHERE batch_id = $1', [id]);
        await client.query('DELETE FROM batches WHERE id = $1', [id]);
        await client.query('COMMIT');
        res.json({ message: 'Batch and references deleted successfully' });
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    }
    finally {
        client.release();
    }
});
// --- Batch Students (CRT/training batch membership) ---
// The batch_students junction table is a separate overlay from users.batch_id
// (a student's single primary academic batch) - it lets CRT/training batches
// pull students from any department/primary-batch. See faculty-service's
// MY_STUDENT_IDS_SUBQUERY comment for the same modeling rationale.
app.get('/api/admin/batches/:id/students', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        if (orgId) {
            const owns = await query('SELECT id FROM batches WHERE id = $1 AND college_id = $2', [id, orgId]);
            if (owns.rows.length === 0)
                return res.status(404).json({ error: 'Batch not found' });
        }
        const result = await query(`
      SELECT u.id, u.full_name, u.email, u.roll_number, u.year,
             d.name as department_name, combined.added_at
      FROM (
        SELECT student_id, added_at FROM batch_students WHERE batch_id = $1
        UNION
        SELECT id as student_id, NULL::timestamptz as added_at FROM users WHERE batch_id = $1 AND role = 'student'
      ) combined
      JOIN users u ON u.id = combined.student_id
      LEFT JOIN departments d ON d.id = u.department_id
      ORDER BY u.full_name ASC
    `, [id]);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/batches/:id/students', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        const { studentId } = req.body;
        if (!studentId)
            return res.status(400).json({ error: 'studentId is required' });
        const batchCheck = await query(`SELECT id FROM batches WHERE id = $1 ${orgId ? 'AND college_id = $2' : ''}`, orgId ? [id, orgId] : [id]);
        if (batchCheck.rows.length === 0)
            return res.status(404).json({ error: 'Batch not found' });
        const studentCheck = await query(`SELECT id FROM users WHERE id = $1 AND role = 'student' ${orgId ? 'AND college_id = $2' : ''}`, orgId ? [studentId, orgId] : [studentId]);
        if (studentCheck.rows.length === 0)
            return res.status(404).json({ error: 'Student not found' });
        const result = await query(`INSERT INTO batch_students (batch_id, student_id, added_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (batch_id, student_id) DO NOTHING
       RETURNING *`, [id, studentId, req.user.userId]);
        res.status(201).json(result.rows[0] || { batch_id: id, student_id: studentId, already_member: true });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/batches/:id/students/:studentId', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id, studentId } = req.params;
        if (orgId) {
            const owns = await query('SELECT id FROM batches WHERE id = $1 AND college_id = $2', [id, orgId]);
            if (owns.rows.length === 0)
                return res.status(404).json({ error: 'Batch not found' });
        }
        await query('DELETE FROM batch_students WHERE batch_id = $1 AND student_id = $2', [id, studentId]);
        res.json({ message: 'Student removed from batch' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Students ---
app.get('/api/admin/students', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const result = await query(`
      SELECT u.id, u.email, u.full_name, u.phone, u.roll_number, u.year, u.status, u.email_verified, u.created_at,
             c.name as college_name, d.name as department_name, b.name as batch_name, u.college_id, u.department_id, u.batch_id,
             u.trainer_id, t.name as trainer_name, u.raw_password
      FROM users u
      LEFT JOIN colleges c ON u.college_id = c.id
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN batches b ON u.batch_id = b.id
      LEFT JOIN trainers t ON u.trainer_id = t.id
      WHERE u.role = 'student'
      ${orgId ? 'AND u.college_id = $1' : ''}
      ORDER BY u.created_at DESC
    `, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Manual Student Creation
app.post('/api/admin/students', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { email, fullName, phone, rollNumber, departmentId, batchId, year } = req.body;
        // org_admin/faculty are forced onto their own org; only an unscoped
        // super_admin request may target an arbitrary college via body.collegeId.
        const collegeId = orgId || req.body.collegeId;
        if (!email || !fullName || !rollNumber || !collegeId || !departmentId || !year) {
            return res.status(400).json({ error: 'Required fields missing' });
        }
        const exists = await query('SELECT id FROM users WHERE email = $1 OR roll_number = $2', [email, rollNumber]);
        if (exists.rows.length > 0) {
            return res.status(400).json({ error: 'Email or Roll number already registered' });
        }
        // Auto-generate safe password
        const plainPassword = 'Clahan@' + Math.floor(1000 + Math.random() * 9000).toString();
        const hashedPassword = await bcrypt.hash(plainPassword, 10);
        const result = await query(`INSERT INTO users (
        email, password_hash, role, full_name, phone, roll_number,
        college_id, department_id, batch_id, year, status, email_verified, raw_password
      ) VALUES ($1, $2, 'student', $3, $4, $5, $6, $7, $8, $9, 'active', TRUE, $10) RETURNING *`, [email, hashedPassword, fullName, phone || null, rollNumber, collegeId, departmentId, batchId || null, year, plainPassword]);
        // Queue notification email
        queueNotification('CREDENTIAL_EMAIL', {
            email,
            fullName,
            password: plainPassword
        });
        res.status(201).json({
            student: result.rows[0],
            generatedPassword: plainPassword
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Template Download (CSV format)
app.get('/api/admin/students/template', (req, res) => {
    const csvTemplate = 'Full Name,Email,Phone,Roll Number,College,Department,Year\nJohn Doe,john@example.com,9876543210,CSE101,ABC Engineering College,CSE,3rd Year\nJane Smith,jane@example.com,9876543211,ECE101,ABC Engineering College,ECE,4th Year';
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=students_template.csv');
    res.status(200).send(csvTemplate);
});
function parseCsvRecords(csvText, delimiter = ',') {
    const normalized = (csvText || '').replace(/^\ufeff/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const rows = [];
    let row = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < normalized.length; i++) {
        const char = normalized[i];
        if (char === '"') {
            if (inQuotes && normalized[i + 1] === '"') {
                current += '"';
                i++;
            }
            else {
                inQuotes = !inQuotes;
            }
        }
        else if (char === delimiter && !inQuotes) {
            row.push(current.trim());
            current = '';
        }
        else if (char === '\n' && !inQuotes) {
            row.push(current.trim());
            if (row.some(cell => cell.length > 0)) {
                rows.push(row);
            }
            row = [];
            current = '';
        }
        else {
            current += char;
        }
    }
    row.push(current.trim());
    if (row.some(cell => cell.length > 0)) {
        rows.push(row);
    }
    return rows;
}
// CSV/Excel Student Bulk Import
app.post('/api/admin/students/import', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { csvContent } = req.body;
        if (!csvContent) {
            return res.status(400).json({ error: 'CSV data is required' });
        }
        let sanitizedContent = csvContent;
        if (sanitizedContent.startsWith('\ufeff')) {
            sanitizedContent = sanitizedContent.slice(1);
        }
        const firstLine = sanitizedContent.split(/\r?\n/)[0] || '';
        const delimiter = firstLine.includes(';') ? ';' : ',';
        const records = parseCsvRecords(sanitizedContent, delimiter);
        if (records.length <= 1) {
            return res.status(400).json({ error: 'No student data rows found' });
        }
        const dataRows = records.slice(1);
        const importSummary = {
            success: 0,
            failed: 0,
            errors: [],
        };
        // Cache colleges & departments to avoid constant DB calls
        const colMap = {};
        const deptMap = {}; // key: "collegeId:deptName"
        const cols = await query('SELECT * FROM colleges');
        for (const c of cols.rows) {
            colMap[c.name.toLowerCase()] = c.id;
        }
        const depts = await query('SELECT * FROM departments');
        for (const d of depts.rows) {
            deptMap[`${d.college_id}:${d.name.toLowerCase()}`] = d.id;
        }
        const notificationPayloads = [];
        for (const parts of dataRows) {
            const row = parts.join(delimiter);
            if (parts.length < 7) {
                importSummary.failed++;
                importSummary.errors.push(`Row has missing fields: ${row}`);
                continue;
            }
            const fullName = parts[0];
            const email = parts[1];
            const phone = parts[2];
            const rollNumber = parts[3];
            const colName = parts[4];
            const deptName = parts[5];
            const year = parts[6];
            if (!fullName || !email || !rollNumber || !colName || !deptName || !year) {
                importSummary.failed++;
                importSummary.errors.push(`Required columns empty in row: ${row}`);
                continue;
            }
            try {
                // Resolve College ID. org_admin/faculty are forced onto their own
                // org regardless of the CSV's college column, so a crafted CSV can't
                // be used to bulk-import students into another organization.
                let collegeId = orgId || colMap[colName.toLowerCase()];
                if (!collegeId) {
                    const newCol = await query('INSERT INTO colleges (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id', [colName]);
                    collegeId = newCol.rows[0].id;
                    colMap[colName.toLowerCase()] = collegeId;
                }
                // Resolve Department ID
                let departmentId = deptMap[`${collegeId}:${deptName.toLowerCase()}`];
                if (!departmentId) {
                    const newDept = await query('INSERT INTO departments (college_id, name) VALUES ($1, $2) ON CONFLICT (college_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id', [collegeId, deptName]);
                    departmentId = newDept.rows[0].id;
                    deptMap[`${collegeId}:${deptName.toLowerCase()}`] = departmentId;
                }
                // Check if student exists
                const check = await query('SELECT id FROM users WHERE email = $1 OR roll_number = $2', [email, rollNumber]);
                if (check.rows.length > 0) {
                    importSummary.failed++;
                    importSummary.errors.push(`User already exists (email: ${email} or roll: ${rollNumber})`);
                    continue;
                }
                // Auto-generate credentials
                const plainPassword = 'Clahan@' + Math.floor(1000 + Math.random() * 9000).toString();
                const hashedPassword = await bcrypt.hash(plainPassword, 10);
                await query(`INSERT INTO users (
            email, password_hash, role, full_name, phone, roll_number,
            college_id, department_id, year, status, email_verified, raw_password
          ) VALUES ($1, $2, 'student', $3, $4, $5, $6, $7, $8, 'active', TRUE, $9)`, [email, hashedPassword, fullName, phone || null, rollNumber, collegeId, departmentId, year, plainPassword]);
                // Queue credentials email
                notificationPayloads.push({
                    email,
                    fullName,
                    password: plainPassword
                });
                importSummary.success++;
            }
            catch (err) {
                importSummary.failed++;
                importSummary.errors.push(`Database error for row [${row}]: ${err.message}`);
            }
        }
        if (notificationPayloads.length > 0) {
            queueNotificationsBulk('CREDENTIAL_EMAIL', notificationPayloads);
        }
        res.json({ message: 'Import completed', summary: importSummary });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Reset Password / View Password / Resend credentials
app.post('/api/admin/students/:id/reset-password', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        const { newPassword } = req.body;
        const plainPassword = newPassword || ('Clahan@' + Math.floor(1000 + Math.random() * 9000).toString());
        const hashedPassword = await bcrypt.hash(plainPassword, 10);
        const check = await query(orgId
            ? 'UPDATE users SET password_hash = $1, raw_password = $2 WHERE id = $3 AND college_id = $4 RETURNING email, full_name'
            : 'UPDATE users SET password_hash = $1, raw_password = $2 WHERE id = $3 RETURNING email, full_name', orgId ? [hashedPassword, plainPassword, id, orgId] : [hashedPassword, plainPassword, id]);
        if (check.rows.length === 0) {
            return res.status(404).json({ error: 'Student not found' });
        }
        const student = check.rows[0];
        // Notify student
        queueNotification('CREDENTIAL_EMAIL', {
            email: student.email,
            fullName: student.full_name,
            password: plainPassword
        });
        res.json({ message: 'Password reset successful', generatedPassword: plainPassword });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/students/:id/resend-credentials', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        const plainPassword = 'Clahan@' + Math.floor(1000 + Math.random() * 9000).toString();
        const hashedPassword = await bcrypt.hash(plainPassword, 10);
        const check = await query(orgId
            ? 'UPDATE users SET password_hash = $1, raw_password = $2 WHERE id = $3 AND college_id = $4 RETURNING email, full_name'
            : 'UPDATE users SET password_hash = $1, raw_password = $2 WHERE id = $3 RETURNING email, full_name', orgId ? [hashedPassword, plainPassword, id, orgId] : [hashedPassword, plainPassword, id]);
        if (check.rows.length === 0) {
            return res.status(404).json({ error: 'Student not found' });
        }
        const student = check.rows[0];
        queueNotification('CREDENTIAL_EMAIL', {
            email: student.email,
            fullName: student.full_name,
            password: plainPassword
        });
        res.json({ message: 'Credentials resend successful. New credentials generated.', generatedPassword: plainPassword });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Set password for all students
app.post('/api/admin/students/set-password-all', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { password } = req.body;
        if (!password) {
            return res.status(400).json({ error: 'Password is required' });
        }
        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await query(orgId
            ? `UPDATE users SET password_hash = $1, raw_password = $2 WHERE role = 'student' AND college_id = $3 RETURNING id, email, full_name`
            : `UPDATE users SET password_hash = $1, raw_password = $2 WHERE role = 'student' RETURNING id, email, full_name`, orgId ? [hashedPassword, password, orgId] : [hashedPassword, password]);
        res.json({
            message: `Successfully set password for all ${result.rows.length} students.`,
            updatedCount: result.rows.length
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/students/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        await query(orgId
            ? 'DELETE FROM users WHERE id = $1 AND role = \'student\' AND college_id = $2'
            : 'DELETE FROM users WHERE id = $1 AND role = \'student\'', orgId ? [id, orgId] : [id]);
        res.json({ message: 'Student deleted successfully' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.put('/api/admin/students/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        const { fullName, email, phone, rollNumber, departmentId, batchId, year, status, trainerId } = req.body;
        // org_admin/faculty can never reassign a student to another organization
        const collegeId = orgId || req.body.collegeId;
        const check = await query(orgId
            ? 'SELECT id, batch_id, trainer_id FROM users WHERE id = $1 AND role = \'student\' AND college_id = $2'
            : 'SELECT id, batch_id, trainer_id FROM users WHERE id = $1 AND role = \'student\'', orgId ? [id, orgId] : [id]);
        if (check.rows.length === 0) {
            return res.status(404).json({ error: 'Student not found' });
        }
        const hasBatchId = 'batchId' in req.body;
        const hasTrainerId = 'trainerId' in req.body;
        const result = await query(`UPDATE users
       SET full_name = COALESCE($1, full_name),
           email = COALESCE($2, email),
           phone = COALESCE($3, phone),
           roll_number = COALESCE($4, roll_number),
           college_id = COALESCE($5, college_id),
           department_id = COALESCE($6, department_id),
           batch_id = $7,
           year = COALESCE($8, year),
           status = COALESCE($9, status),
           trainer_id = $10
       WHERE id = $11 RETURNING *`, [
            fullName,
            email,
            phone,
            rollNumber,
            collegeId,
            departmentId,
            hasBatchId ? (batchId || null) : check.rows[0].batch_id,
            year,
            status,
            hasTrainerId ? (trainerId || null) : check.rows[0].trainer_id,
            id
        ]);
        res.json({ message: 'Student updated successfully', student: result.rows[0] });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Metrics & Analytics ---
// Response shape is unchanged from before multi-tenancy so the existing
// frontend admin dashboard keeps working; only added org-scoping per query.
app.get('/api/admin/dashboard/metrics', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const totalStudents = await query(orgId
            ? "SELECT count(*) FROM users WHERE role = 'student' AND college_id = $1"
            : "SELECT count(*) FROM users WHERE role = 'student'", orgId ? [orgId] : []);
        const totalExams = await query(orgId ? "SELECT count(*) FROM exams WHERE college_id = $1" : "SELECT count(*) FROM exams", orgId ? [orgId] : []);
        const liveExams = await query(orgId
            ? "SELECT count(*) FROM exams WHERE is_published = TRUE AND schedule_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND college_id = $1"
            : "SELECT count(*) FROM exams WHERE is_published = TRUE AND schedule_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')", orgId ? [orgId] : []);
        const completedExams = await query(orgId
            ? `SELECT count(distinct ea.exam_id) FROM exam_attempts ea JOIN exams e ON e.id = ea.exam_id WHERE ea.status = 'completed' AND e.college_id = $1`
            : `SELECT count(distinct exam_id) FROM exam_attempts WHERE status = 'completed'`, orgId ? [orgId] : []);
        const scores = await query(orgId
            ? `SELECT ea.score, ea.percentage, ea.passed FROM exam_attempts ea JOIN exams e ON e.id = ea.exam_id WHERE ea.status = 'completed' AND e.college_id = $1`
            : "SELECT score, percentage, passed FROM exam_attempts WHERE status = 'completed'", orgId ? [orgId] : []);
        let averageScore = 0;
        let passCount = 0;
        let failCount = 0;
        if (scores.rows.length > 0) {
            const sum = scores.rows.reduce((acc, row) => acc + parseFloat(row.percentage), 0);
            averageScore = sum / scores.rows.length;
            passCount = scores.rows.filter(r => r.passed).length;
            failCount = scores.rows.length - passCount;
        }
        const totalAttempts = scores.rows.length;
        const passPercentage = totalAttempts > 0 ? (passCount / totalAttempts) * 100 : 0;
        const failPercentage = totalAttempts > 0 ? (failCount / totalAttempts) * 100 : 0;
        res.json({
            totalStudents: parseInt(totalStudents.rows[0].count),
            totalExams: parseInt(totalExams.rows[0].count),
            liveExams: parseInt(liveExams.rows[0].count),
            completedExams: parseInt(completedExams.rows[0].count),
            averageScore: parseFloat(averageScore.toFixed(2)),
            passPercentage: parseFloat(passPercentage.toFixed(2)),
            failPercentage: parseFloat(failPercentage.toFixed(2))
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Response shape consumed by the frontend's Recharts dashboard (Sprint 2 Day 2):
// topScorers: { student_name, roll_number, department, avg_score }
// departmentPerformance: { department, avgScore, studentCount }
// examPerformance: { exam_name, avg_percentage, attempt_count }
app.get('/api/admin/analytics', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        // Top scorers - per-student average, not per-attempt
        const topScorers = await query(orgId
            ? `SELECT u.full_name as student_name, u.roll_number, d.name as department,
                  ROUND(AVG(ea.percentage)::numeric, 1) as avg_score
           FROM exam_attempts ea
           JOIN users u ON u.id = ea.student_id
           JOIN exams e ON e.id = ea.exam_id
           LEFT JOIN departments d ON d.id = u.department_id
           WHERE e.college_id = $1 AND ea.status = 'completed'
           GROUP BY u.id, u.full_name, u.roll_number, d.name
           ORDER BY avg_score DESC
           LIMIT 10`
            : `SELECT u.full_name as student_name, u.roll_number, d.name as department,
                  ROUND(AVG(ea.percentage)::numeric, 1) as avg_score
           FROM exam_attempts ea
           JOIN users u ON u.id = ea.student_id
           JOIN exams e ON e.id = ea.exam_id
           LEFT JOIN departments d ON d.id = u.department_id
           WHERE ea.status = 'completed'
           GROUP BY u.id, u.full_name, u.roll_number, d.name
           ORDER BY avg_score DESC
           LIMIT 10`, orgId ? [orgId] : []);
        // Department performance
        const deptPerformance = await query(orgId
            ? `SELECT d.name as department,
                  ROUND(AVG(ea.percentage)::numeric, 1) as "avgScore",
                  COUNT(DISTINCT u.id) as "studentCount"
           FROM exam_attempts ea
           JOIN users u ON u.id = ea.student_id
           JOIN exams e ON e.id = ea.exam_id
           LEFT JOIN departments d ON d.id = u.department_id
           WHERE e.college_id = $1 AND ea.status = 'completed' AND d.name IS NOT NULL
           GROUP BY d.id, d.name
           ORDER BY "avgScore" DESC`
            : `SELECT d.name as department,
                  ROUND(AVG(ea.percentage)::numeric, 1) as "avgScore",
                  COUNT(DISTINCT u.id) as "studentCount"
           FROM exam_attempts ea
           JOIN users u ON u.id = ea.student_id
           JOIN exams e ON e.id = ea.exam_id
           LEFT JOIN departments d ON d.id = u.department_id
           WHERE ea.status = 'completed' AND d.name IS NOT NULL
           GROUP BY d.id, d.name
           ORDER BY "avgScore" DESC`, orgId ? [orgId] : []);
        // Exam performance
        const examPerformance = await query(orgId
            ? `SELECT e.name as exam_name,
                  ROUND(AVG(ea.percentage)::numeric, 1) as avg_percentage,
                  COUNT(ea.id) as attempt_count
           FROM exam_attempts ea
           JOIN exams e ON e.id = ea.exam_id
           WHERE e.college_id = $1 AND ea.status = 'completed'
           GROUP BY e.id, e.name
           ORDER BY MAX(ea.created_at) DESC
           LIMIT 10`
            : `SELECT e.name as exam_name,
                  ROUND(AVG(ea.percentage)::numeric, 1) as avg_percentage,
                  COUNT(ea.id) as attempt_count
           FROM exam_attempts ea
           JOIN exams e ON e.id = ea.exam_id
           WHERE ea.status = 'completed'
           GROUP BY e.id, e.name
           ORDER BY MAX(ea.created_at) DESC
           LIMIT 10`, orgId ? [orgId] : []);
        res.json({
            topScorers: topScorers.rows,
            departmentPerformance: deptPerformance.rows,
            examPerformance: examPerformance.rows
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Settings ---
// NOTE: `settings` is a global platform key-value store (company branding,
// SMTP config, etc.) with no org column, so it isn't org-scoped. Per-org
// settings live on organizations.settings — see /api/admin/org-settings below.
app.get('/api/admin/settings', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const result = await query('SELECT * FROM settings');
        const settingsMap = {};
        for (const row of result.rows) {
            settingsMap[row.key] = row.value;
        }
        res.json(settingsMap);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/settings', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const settings = req.body; // Map of key-value pairs
        for (const key of Object.keys(settings)) {
            await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(settings[key])]);
        }
        res.json({ message: 'Settings saved successfully' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Trainers CRUD ---
app.get('/api/admin/trainers', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const result = await query(`
      SELECT t.*, c.name as college_name, b.name as batch_name
      FROM trainers t
      LEFT JOIN colleges c ON t.college_id = c.id
      LEFT JOIN batches b ON t.batch_id = b.id
      ${orgId ? 'WHERE t.college_id = $1' : ''}
      ORDER BY t.created_at DESC
    `, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/trainers', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { name, email, phone, specialization, batchId } = req.body;
        const collegeId = orgId || req.body.collegeId;
        if (!name || !email) {
            return res.status(400).json({ error: 'Name and email are required' });
        }
        const result = await query(`INSERT INTO trainers (name, email, phone, specialization, college_id, batch_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`, [name, email, phone || null, specialization || null, collegeId || null, batchId || null]);
        res.status(201).json(result.rows[0]);
    }
    catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'A trainer with this email already exists' });
        }
        res.status(500).json({ error: err.message });
    }
});
app.put('/api/admin/trainers/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        const { name, email, phone, specialization, batchId } = req.body;
        const collegeId = orgId || req.body.collegeId;
        if (!name || !email) {
            return res.status(400).json({ error: 'Name and email are required' });
        }
        const result = await query(orgId
            ? `UPDATE trainers
           SET name = $1, email = $2, phone = $3, specialization = $4, college_id = $5, batch_id = $6
           WHERE id = $7 AND college_id = $8
           RETURNING *`
            : `UPDATE trainers
           SET name = $1, email = $2, phone = $3, specialization = $4, college_id = $5, batch_id = $6
           WHERE id = $7
           RETURNING *`, orgId
            ? [name, email, phone || null, specialization || null, collegeId || null, batchId || null, id, orgId]
            : [name, email, phone || null, specialization || null, collegeId || null, batchId || null, id]);
        if (result.rows.length === 0)
            return res.status(404).json({ error: 'Trainer not found' });
        res.json(result.rows[0]);
    }
    catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'A trainer with this email already exists' });
        }
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/trainers/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const orgId = getOrgId(req);
        const { id } = req.params;
        const result = await query(orgId
            ? 'DELETE FROM trainers WHERE id = $1 AND college_id = $2 RETURNING *'
            : 'DELETE FROM trainers WHERE id = $1 RETURNING *', orgId ? [id, orgId] : [id]);
        if (result.rows.length === 0)
            return res.status(404).json({ error: 'Trainer not found' });
        res.json({ message: 'Trainer deleted successfully' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Faculty Management ---
// GET /api/admin/faculty
// List all faculty in this org
app.get('/api/admin/faculty', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    try {
        const result = await query(`SELECT
         u.id, u.full_name, u.email,
         u.phone, u.status, u.created_at,
         fp.can_upload_questions,
         fp.can_create_drafts,
         fp.can_publish_exams,
         fp.can_manage_students,
         fp.can_view_all_results,
         fp.can_bulk_import,
         fp.can_view_all_questions,
         COUNT(DISTINCT fb.batch_id) as assigned_batches,
         COUNT(DISTINCT qb.id) as question_batches
       FROM users u
       LEFT JOIN faculty_permissions fp ON fp.faculty_id = u.id
       LEFT JOIN faculty_batches fb ON fb.faculty_id = u.id
       LEFT JOIN question_batches qb ON qb.created_by = u.id
       WHERE u.role = 'faculty'
         ${orgId ? 'AND u.org_id = $1' : ''}
       GROUP BY u.id, u.full_name, u.email, u.phone, u.status,
         u.created_at, fp.can_upload_questions,
         fp.can_create_drafts, fp.can_publish_exams,
         fp.can_manage_students, fp.can_view_all_results,
         fp.can_bulk_import, fp.can_view_all_questions
       ORDER BY u.created_at DESC`, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// POST /api/admin/faculty
// Create a faculty account
app.post('/api/admin/faculty', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    const { fullName, email, phone, password } = req.body;
    // org_admin is forced onto their own org; only an unscoped super_admin
    // request may target an arbitrary org via body.orgId.
    const targetOrgId = orgId || req.body.orgId;
    if (!fullName || !email || !targetOrgId) {
        return res.status(400).json({
            error: 'fullName, email and orgId are required'
        });
    }
    try {
        // Check email not taken
        const existing = await query(`SELECT id FROM users WHERE email = $1`, [email.toLowerCase()]);
        if (existing.rows.length > 0) {
            return res.status(409).json({
                error: 'Email already in use'
            });
        }
        const rawPassword = password || (Math.random().toString(36).slice(-8) + 'Aa1!');
        const passwordHash = await bcrypt.hash(rawPassword, 10);
        // Create faculty user
        const userResult = await query(`INSERT INTO users
       (email, password_hash, raw_password,
        full_name, phone, role, org_id,
        email_verified, status)
       VALUES ($1,$2,$3,$4,$5,'faculty',$6,true,'active')
       RETURNING id, email, full_name, role, org_id`, [email.toLowerCase(), passwordHash, rawPassword, fullName, phone || null, targetOrgId]);
        const faculty = userResult.rows[0];
        // Create default permissions
        await query(`INSERT INTO faculty_permissions
       (faculty_id, org_id,
        can_upload_questions, can_create_drafts,
        can_publish_exams, can_manage_students,
        can_view_all_results, can_bulk_import,
        can_view_all_questions)
       VALUES ($1,$2,true,true,false,false,false,false,false)`, [faculty.id, targetOrgId]);
        res.status(201).json({
            faculty,
            credentials: {
                email: email.toLowerCase(),
                password: rawPassword
            },
            message: 'Faculty account created'
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// PUT /api/admin/faculty/:id/permissions
// Update faculty permissions
app.put('/api/admin/faculty/:id/permissions', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const { id } = req.params;
    const orgId = getOrgId(req);
    const { canUploadQuestions, canCreateDrafts, canPublishExams, canManageStudents, canViewAllResults, canBulkImport, canViewAllQuestions } = req.body;
    try {
        if (orgId) {
            const owns = await query(`SELECT id FROM users WHERE id = $1 AND org_id = $2 AND role = 'faculty'`, [id, orgId]);
            if (owns.rows.length === 0) {
                return res.status(404).json({ error: 'Faculty not found' });
            }
        }
        await query(`UPDATE faculty_permissions SET
         can_upload_questions = $1,
         can_create_drafts = $2,
         can_publish_exams = $3,
         can_manage_students = $4,
         can_view_all_results = $5,
         can_bulk_import = $6,
         can_view_all_questions = $7,
         updated_at = NOW()
       WHERE faculty_id = $8`, [canUploadQuestions, canCreateDrafts,
            canPublishExams, canManageStudents,
            canViewAllResults, canBulkImport,
            canViewAllQuestions, id]);
        res.json({ message: 'Permissions updated' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// DELETE /api/admin/faculty/:id
app.delete('/api/admin/faculty/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const { id } = req.params;
    const orgId = getOrgId(req);
    try {
        // Verify faculty belongs to this org
        const check = await query(orgId
            ? `SELECT id FROM users WHERE id = $1 AND org_id = $2 AND role = 'faculty'`
            : `SELECT id FROM users WHERE id = $1 AND role = 'faculty'`, orgId ? [id, orgId] : [id]);
        if (check.rows.length === 0) {
            return res.status(404).json({ error: 'Faculty not found' });
        }
        // Soft delete
        await query(`UPDATE users SET status = 'inactive' WHERE id = $1`, [id]);
        res.json({ message: 'Faculty deactivated' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// POST /api/admin/faculty/:id/reset-password
app.post('/api/admin/faculty/:id/reset-password', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const { id } = req.params;
    const orgId = getOrgId(req);
    try {
        if (orgId) {
            const owns = await query(`SELECT id FROM users WHERE id = $1 AND org_id = $2 AND role = 'faculty'`, [id, orgId]);
            if (owns.rows.length === 0) {
                return res.status(404).json({ error: 'Faculty not found' });
            }
        }
        const { newPassword } = req.body;
        const rawPassword = newPassword || (Math.random().toString(36).slice(-8) + 'Aa1!');
        const passwordHash = await bcrypt.hash(rawPassword, 10);
        await query(`UPDATE users SET password_hash = $1, raw_password = $2 WHERE id = $3`, [passwordHash, rawPassword, id]);
        res.json({
            message: 'Password reset',
            newPassword: rawPassword
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Faculty Batch Assignment ---
// faculty_batches is the join table that scopes which batches a faculty
// member can see students/results for (see faculty-service's
// MY_STUDENT_IDS_SUBQUERY, which reads from this same table).
app.get('/api/admin/faculty/:id/batches', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const orgId = getOrgId(req);
        if (orgId) {
            const owns = await query(`SELECT id FROM users WHERE id = $1 AND org_id = $2 AND role = 'faculty'`, [id, orgId]);
            if (owns.rows.length === 0) {
                return res.status(404).json({ error: 'Faculty not found' });
            }
        }
        const result = await query(`SELECT
         fb.id as assignment_id,
         b.id, b.name, b.batch_type,
         COUNT(u.id) as student_count
       FROM faculty_batches fb
       JOIN batches b ON b.id = fb.batch_id
       LEFT JOIN users u ON u.batch_id = b.id AND u.role = 'student'
       WHERE fb.faculty_id = $1
       GROUP BY fb.id, b.id, b.name, b.batch_type
       ORDER BY b.name`, [id]);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.post('/api/admin/faculty/:id/batches', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const { id: facultyId } = req.params;
        const { batchId } = req.body;
        const orgId = getOrgId(req);
        if (!batchId) {
            return res.status(400).json({ error: 'batchId required' });
        }
        if (orgId) {
            const owns = await query(`SELECT id FROM users WHERE id = $1 AND org_id = $2 AND role = 'faculty'`, [facultyId, orgId]);
            if (owns.rows.length === 0) {
                return res.status(404).json({ error: 'Faculty not found' });
            }
        }
        const assignOrgId = orgId || req.body.orgId;
        await query(`INSERT INTO faculty_batches (faculty_id, batch_id, org_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (faculty_id, batch_id) DO NOTHING`, [facultyId, batchId, assignOrgId]);
        res.json({ message: 'Batch assigned to faculty' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/faculty/:id/batches/:batchId', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const { id: facultyId, batchId } = req.params;
        const orgId = getOrgId(req);
        if (orgId) {
            const owns = await query(`SELECT id FROM users WHERE id = $1 AND org_id = $2 AND role = 'faculty'`, [facultyId, orgId]);
            if (owns.rows.length === 0) {
                return res.status(404).json({ error: 'Faculty not found' });
            }
        }
        await query(`DELETE FROM faculty_batches WHERE faculty_id = $1 AND batch_id = $2`, [facultyId, batchId]);
        res.json({ message: 'Batch assignment removed' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Org Settings ---
// GET /api/admin/org-settings
app.get('/api/admin/org-settings', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    if (!orgId) {
        return res.status(400).json({ error: 'orgId is required (super admin must pass ?orgId=)' });
    }
    try {
        const result = await query(`SELECT id, name, slug, org_type,
              address, contact_email,
              contact_phone, is_active,
              settings, created_at
       FROM organizations
       WHERE id = $1`, [orgId]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Organization not found' });
        }
        res.json(result.rows[0]);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// PUT /api/admin/org-settings
app.put('/api/admin/org-settings', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    if (!orgId) {
        return res.status(400).json({ error: 'orgId is required (super admin must pass ?orgId=)' });
    }
    const { name, address, contactEmail, contactPhone, settings } = req.body;
    try {
        const result = await query(`UPDATE organizations SET
         name = COALESCE($1, name),
         address = COALESCE($2, address),
         contact_email = COALESCE($3, contact_email),
         contact_phone = COALESCE($4, contact_phone),
         settings = CASE
           WHEN $5::jsonb IS NOT NULL THEN $5::jsonb
           ELSE settings
         END,
         updated_at = NOW()
       WHERE id = $6
       RETURNING *`, [name, address, contactEmail, contactPhone,
            settings ? JSON.stringify(settings) : null,
            orgId]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Organization not found' });
        }
        res.json(result.rows[0]);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// --- Question Bank Oversight (org_admin browsing faculty-uploaded content) ---
// GET /api/admin/question-batches
// All approved question batches in this org
app.get('/api/admin/question-batches', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    try {
        const result = await query(orgId
            ? `SELECT qb.*, u.full_name as creator_name, COUNT(q.id) as actual_count
           FROM question_batches qb
           LEFT JOIN users u ON u.id = qb.created_by
           LEFT JOIN question_bank q ON q.batch_id = qb.id
           WHERE qb.org_id = $1 AND qb.status = 'approved'
           GROUP BY qb.id, u.full_name
           ORDER BY qb.created_at DESC`
            : `SELECT qb.*, u.full_name as creator_name, COUNT(q.id) as actual_count
           FROM question_batches qb
           LEFT JOIN users u ON u.id = qb.created_by
           LEFT JOIN question_bank q ON q.batch_id = qb.id
           WHERE qb.status = 'approved'
           GROUP BY qb.id, u.full_name
           ORDER BY qb.created_at DESC`, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// GET /api/admin/question-batches/pending
// Batches waiting for approval
app.get('/api/admin/question-batches/pending', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    try {
        const result = await query(orgId
            ? `SELECT qb.*, u.full_name as creator_name, COUNT(q.id) as actual_count
           FROM question_batches qb
           LEFT JOIN users u ON u.id = qb.created_by
           LEFT JOIN question_bank q ON q.batch_id = qb.id
           WHERE qb.org_id = $1 AND qb.status = 'pending'
           GROUP BY qb.id, u.full_name
           ORDER BY qb.created_at DESC`
            : `SELECT qb.*, u.full_name as creator_name, COUNT(q.id) as actual_count
           FROM question_batches qb
           LEFT JOIN users u ON u.id = qb.created_by
           LEFT JOIN question_bank q ON q.batch_id = qb.id
           WHERE qb.status = 'pending'
           GROUP BY qb.id, u.full_name
           ORDER BY qb.created_at DESC`, orgId ? [orgId] : []);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// GET /api/admin/question-batches/:id/questions
// All questions in a specific batch
app.get('/api/admin/question-batches/:id/questions', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    try {
        const result = await query(orgId
            ? `SELECT q.*, u.full_name as creator_name
           FROM question_bank q
           LEFT JOIN users u ON u.id = q.created_by
           WHERE q.batch_id = $1 AND q.org_id = $2
           ORDER BY q.created_at ASC`
            : `SELECT q.*, u.full_name as creator_name
           FROM question_bank q
           LEFT JOIN users u ON u.id = q.created_by
           WHERE q.batch_id = $1
           ORDER BY q.created_at ASC`, orgId ? [req.params.id, orgId] : [req.params.id]);
        res.json(result.rows);
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// POST /api/admin/question-batches/preview
// Preview questions from multiple batches — used in exam creation picker
app.post('/api/admin/question-batches/preview', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const orgId = getOrgId(req);
    const { batchIds } = req.body;
    if (!batchIds || !Array.isArray(batchIds) || batchIds.length === 0) {
        return res.status(400).json({ error: 'batchIds array is required' });
    }
    try {
        const idPlaceholders = orgId
            ? batchIds.map((_, i) => `$${i + 2}`).join(',')
            : batchIds.map((_, i) => `$${i + 1}`).join(',');
        const result = await query(orgId
            ? `SELECT q.*, qb.name as batch_name, u.full_name as creator_name
           FROM question_bank q
           JOIN question_batches qb ON qb.id = q.batch_id
           LEFT JOIN users u ON u.id = q.created_by
           WHERE q.org_id = $1 AND q.batch_id IN (${idPlaceholders}) AND qb.status = 'approved'
           ORDER BY qb.name, q.created_at`
            : `SELECT q.*, qb.name as batch_name, u.full_name as creator_name
           FROM question_bank q
           JOIN question_batches qb ON qb.id = q.batch_id
           LEFT JOIN users u ON u.id = q.created_by
           WHERE q.batch_id IN (${idPlaceholders}) AND qb.status = 'approved'
           ORDER BY qb.name, q.created_at`, orgId ? [orgId, ...batchIds] : batchIds);
        res.json({
            questions: result.rows,
            total: result.rows.length,
            byBatch: batchIds.map((id) => ({
                batchId: id,
                count: result.rows.filter((q) => q.batch_id === id).length
            }))
        });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// PUT /api/admin/question-batches/:id/approve
app.put('/api/admin/question-batches/:id/approve', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        await query(`UPDATE question_batches SET
         status = 'approved',
         reviewed_by = $1,
         review_note = NULL,
         updated_at = NOW()
       WHERE id = $2`, [req.user.userId, req.params.id]);
        // Notify faculty. Uses the batch's own org_id (not the reviewer's) so a
        // super_admin approving on another org's behalf still notifies correctly.
        const batch = await query(`SELECT created_by, name, org_id FROM question_batches WHERE id = $1`, [req.params.id]);
        if (batch.rows[0]) {
            await query(`INSERT INTO in_app_notifications (org_id, user_id, title, message, type)
         VALUES ($1, $2, $3, $4, $5)`, [
                batch.rows[0].org_id,
                batch.rows[0].created_by,
                'Question Batch Approved ✅',
                `Your batch "${batch.rows[0].name}" has been approved and is now available for exams.`,
                'question_approved'
            ]);
        }
        res.json({ message: 'Batch approved' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// PUT /api/admin/question-batches/:id/reject
app.put('/api/admin/question-batches/:id/reject', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    const { reviewNote } = req.body;
    try {
        await query(`UPDATE question_batches SET
         status = 'rejected',
         reviewed_by = $1,
         review_note = $2,
         updated_at = NOW()
       WHERE id = $3`, [req.user.userId, reviewNote || 'No reason given', req.params.id]);
        const batch = await query(`SELECT created_by, name, org_id FROM question_batches WHERE id = $1`, [req.params.id]);
        if (batch.rows[0]) {
            await query(`INSERT INTO in_app_notifications (org_id, user_id, title, message, type)
         VALUES ($1, $2, $3, $4, $5)`, [
                batch.rows[0].org_id,
                batch.rows[0].created_by,
                'Question Batch Needs Revision',
                `Your batch "${batch.rows[0].name}" was returned: ${reviewNote || 'Please review and resubmit.'}`,
                'question_rejected'
            ]);
        }
        res.json({ message: 'Batch rejected' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/api/admin/question-batches/:id', authenticateAdmin, requireOrgAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const orgId = getOrgId(req);
        const batch = await query(`SELECT id FROM question_batches WHERE id = $1 ${orgId ? 'AND org_id = $2' : ''}`, orgId ? [id, orgId] : [id]);
        if (batch.rows.length === 0) {
            return res.status(404).json({ error: 'Batch not found' });
        }
        const inUse = await query(`SELECT COUNT(*) as count FROM question_bank WHERE batch_id = $1 AND usage_count > 0`, [id]);
        const usageCount = parseInt(inUse.rows[0].count);
        if (usageCount > 0) {
            return res.status(409).json({
                error: `Cannot delete: ${usageCount} questions from this batch are used in exams`
            });
        }
        // question_bank_test_cases -> question_bank -> question_batches are all
        // ON DELETE CASCADE (see auth-service/db.ts migrations 7-9), so deleting
        // the batch row alone cleans up its questions and test cases.
        await query(`DELETE FROM question_batches WHERE id = $1`, [id]);
        res.json({ message: 'Question batch deleted' });
    }
    catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Health check endpoints for Kubernetes liveness and readiness probes
app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'admin-service' });
});
app.get('/ready', (_req, res) => {
    res.status(200).json({ status: 'ready', service: 'admin-service' });
});
app.listen(PORT, () => {
    console.log(`Admin Service listening on port ${PORT}`);
});
