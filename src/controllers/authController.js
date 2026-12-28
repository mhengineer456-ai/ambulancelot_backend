const { getPool } = require('../config/db');
const {
  hashPassword,
  verifyPassword,
  verifySignupSecret,
  signAuthToken,
} = require('../utils/auth');

function sanitizeUser(row) {
  return {
    id: row.id,
    empId: row.emp_id,
    username: row.username,
    fullName: row.full_name,
    department: row.department,
    shift: row.shift,
    position: row.position,
    role: row.role,
    createdAt: row.created_at,
  };
}

async function signup(req, res, next) {
  try {
    const empId = typeof req.body?.empId === 'string' ? req.body.empId.trim() : '';
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : '';
    const department = typeof req.body?.department === 'string' ? req.body.department.trim() : '';
    const shift = typeof req.body?.shift === 'string' ? req.body.shift.trim() : '';
    const position = typeof req.body?.position === 'string' ? req.body.position.trim() : '';
    const secretKey = typeof req.body?.secretKey === 'string' ? req.body.secretKey : '';

    if (!empId || !username || !password || !fullName || !department || !shift || !position || !secretKey) {
      return res.status(400).json({
        error: 'BadRequest',
        message: 'All fields (ID, Username, Password, Name, Department, Shift, Position, and Secret Key) are required.',
      });
    }

    if (password.length < 4) {
      return res.status(400).json({
        error: 'BadRequest',
        message: 'Password must be at least 4 characters long.',
      });
    }

    if (!verifySignupSecret(secretKey)) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Invalid secret key. Unauthorized account creation is blocked.',
      });
    }

    const pool = getPool();
    const [existing] = await pool.query(
      'SELECT id FROM users WHERE username = ? OR emp_id = ?',
      [username, empId]
    );
    if (existing.length > 0) {
      return res.status(409).json({
        error: 'Conflict',
        message: 'An account with this ID or Username already exists.',
      });
    }

    const role = ['admin', 'manager', 'head'].includes(position.toLowerCase()) ? 'admin' : 'operator';
    const passwordHash = hashPassword(password);

    const [result] = await pool.query(
      `INSERT INTO users (emp_id, username, password_hash, full_name, department, shift, position, role)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [empId, username, passwordHash, fullName, department, shift, position, role]
    );

    const [rows] = await pool.query(
      'SELECT id, emp_id, username, full_name, department, shift, position, role, created_at FROM users WHERE id = ?',
      [result.insertId]
    );
    const user = sanitizeUser(rows[0]);
    const token = signAuthToken(user);

    res.status(201).json({ token, user });
  } catch (error) {
    next(error);
  }
}

async function login(req, res, next) {
  try {
    const identifier =
      typeof req.body?.username === 'string'
        ? req.body.username.trim().toLowerCase()
        : typeof req.body?.fullName === 'string'
          ? req.body.fullName.trim().toLowerCase()
          : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!identifier || !password) {
      return res.status(400).json({
        error: 'BadRequest',
        message: 'Full name (or username) and password are required.',
      });
    }

    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT id, emp_id, username, password_hash, full_name, department, shift, position, role, created_at
       FROM users
       WHERE LOWER(username) = ? OR LOWER(full_name) = ? OR LOWER(emp_id) = ?`,
      [identifier, identifier, identifier]
    );

    const userRow = rows.find((row) => verifyPassword(password, row.password_hash));

    if (!userRow) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid name/username or password.',
      });
    }

    const user = sanitizeUser(userRow);
    const token = signAuthToken(user);

    res.json({ token, user });
  } catch (error) {
    next(error);
  }
}

async function getCurrentUser(req, res, next) {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, emp_id, username, full_name, department, shift, position, role, created_at FROM users WHERE id = ?',
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Unauthorized', message: 'User not found.' });
    }
    res.json({ user: sanitizeUser(rows[0]) });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  signup,
  login,
  getCurrentUser,
};
