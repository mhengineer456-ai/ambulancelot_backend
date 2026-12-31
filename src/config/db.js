const mysql = require('mysql2/promise');
const { seedUsers } = require('./seedUsers');

function resolveDbConfig() {
  const rawUrl =
    process.env.DB_URL ||
    process.env.MYSQL_PUBLIC_URL ||
    process.env.MYSQL_URL ||
    process.env.DATABASE_URL ||
    '';

  if (rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl.trim());
      return {
        host: parsed.hostname,
        port: Number(parsed.port) || 3306,
        user: decodeURIComponent(parsed.username || 'root'),
        password: decodeURIComponent(parsed.password || ''),
        database: decodeURIComponent(parsed.pathname.replace(/^\//, '') || 'railway'),
      };
    } catch {
      // Fall back to discrete DB_* env vars below
    }
  }

  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'AMBULANCE DETAIL',
  };
}

const dbConfig = resolveDbConfig();

let pool = null;

function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: dbConfig.host,
      port: dbConfig.port,
      user: dbConfig.user,
      password: dbConfig.password,
      database: dbConfig.database,
      allowPublicKeyRetrieval: true,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
    });
  }
  return pool;
}

async function initializeDatabase() {
  // Connect without database first so we can auto-create the schema if missing.
  try {
    const bootstrapConn = await mysql.createConnection({
      host: dbConfig.host,
      port: dbConfig.port,
      user: dbConfig.user,
      password: dbConfig.password,
      allowPublicKeyRetrieval: true,
    });

    try {
      const escapedDb = dbConfig.database.replace(/`/g, '``');
      await bootstrapConn.query(`CREATE DATABASE IF NOT EXISTS \`${escapedDb}\`;`);
    } finally {
      await bootstrapConn.end();
    }
  } catch (err) {
    // On managed hosts like Railway, the target database (e.g. "railway") already exists
    // and the user may not have global CREATE DATABASE privileges.
    console.warn('[DB] Bootstrap database check skipped:', err.message);
  }

  const dbPool = getPool();

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS app_meta (
      meta_key VARCHAR(100) PRIMARY KEY,
      meta_value TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      emp_id VARCHAR(32) NOT NULL UNIQUE,
      username VARCHAR(100) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      full_name VARCHAR(120) NOT NULL,
      department VARCHAR(100) NOT NULL,
      shift VARCHAR(60) NOT NULL,
      position VARCHAR(60) NOT NULL,
      role ENUM('admin', 'operator') NOT NULL DEFAULT 'operator',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    );
  `);

  // Migrate older users table if it was created with email instead of emp_id/username.
  const [empColRows] = await dbPool.query(
    `SELECT COUNT(*) AS count
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'emp_id'`,
    [dbConfig.database]
  );
  if (empColRows[0].count === 0) {
    await dbPool.query('SET FOREIGN_KEY_CHECKS = 0');
    await dbPool.query('DROP TABLE IF EXISTS users');
    await dbPool.query('SET FOREIGN_KEY_CHECKS = 1');
    await dbPool.query(`
      CREATE TABLE users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        emp_id VARCHAR(32) NOT NULL UNIQUE,
        username VARCHAR(100) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        full_name VARCHAR(120) NOT NULL,
        department VARCHAR(100) NOT NULL,
        shift VARCHAR(60) NOT NULL,
        position VARCHAR(60) NOT NULL,
        role ENUM('admin', 'operator') NOT NULL DEFAULT 'operator',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      );
    `);
  }

  await seedUsers(dbPool);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NULL,
      title VARCHAR(255) NOT NULL DEFAULT 'Ambulance Lot AI',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_conversations_user_id (user_id),
      CONSTRAINT fk_conversations_user
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Ensure user_id, lot_number, and group_type columns exist if conversations table was created earlier.
  const [colRows] = await dbPool.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'conversations'`,
    [dbConfig.database]
  );
  const existingCols = new Set(colRows.map((r) => r.COLUMN_NAME));
  if (!existingCols.has('user_id')) {
    await dbPool.query(
      'ALTER TABLE conversations ADD COLUMN user_id INT NULL AFTER id, ADD INDEX idx_conversations_user_id (user_id)'
    );
  }
  if (!existingCols.has('lot_number')) {
    await dbPool.query(
      "ALTER TABLE conversations ADD COLUMN lot_number VARCHAR(100) NULL AFTER title, ADD COLUMN group_type ENUM('ai', 'lot_group') NOT NULL DEFAULT 'ai' AFTER lot_number"
    );
  }
  if (!existingCols.has('group_approval_status')) {
    await dbPool.query(
      "ALTER TABLE conversations ADD COLUMN group_approval_status VARCHAR(24) NOT NULL DEFAULT 'approved' AFTER group_type, ADD COLUMN group_approved_by VARCHAR(120) NULL AFTER group_approval_status, ADD COLUMN group_approved_at DATETIME NULL AFTER group_approved_by"
    );
  }

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      conversation_id INT NOT NULL,
      sender_user_id INT NULL,
      sender_name VARCHAR(120) NULL,
      role ENUM('user', 'assistant') NOT NULL,
      content TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_messages_conversation_id (conversation_id, id),
      CONSTRAINT fk_messages_conversation
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
  `);

  // Ensure sender_user_id and sender_name exist on messages if table was created earlier.
  const [msgColRows] = await dbPool.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'messages'`,
    [dbConfig.database]
  );
  const existingMsgCols = new Set(msgColRows.map((r) => r.COLUMN_NAME));
  if (!existingMsgCols.has('sender_user_id')) {
    await dbPool.query(
      'ALTER TABLE messages ADD COLUMN sender_user_id INT NULL AFTER conversation_id, ADD COLUMN sender_name VARCHAR(120) NULL AFTER sender_user_id'
    );
  }
  if (!existingMsgCols.has('deleted_for_everyone')) {
    await dbPool.query(
      'ALTER TABLE messages ADD COLUMN deleted_for_everyone TINYINT(1) NOT NULL DEFAULT 0 AFTER content, ADD COLUMN deleted_for_user_ids TEXT NULL AFTER deleted_for_everyone'
    );
  }
  if (!existingMsgCols.has('reply_to_message_id')) {
    await dbPool.query(
      'ALTER TABLE messages ADD COLUMN reply_to_message_id INT NULL AFTER deleted_for_user_ids, ADD COLUMN is_pinned TINYINT(1) NOT NULL DEFAULT 0 AFTER reply_to_message_id, ADD COLUMN pinned_by VARCHAR(120) NULL AFTER is_pinned'
    );
  }
  await dbPool.query('ALTER TABLE messages MODIFY COLUMN content LONGTEXT NOT NULL');

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS lot_stage_updates (
      lot_number VARCHAR(64) NOT NULL,
      department VARCHAR(120) NOT NULL,
      status VARCHAR(60) NOT NULL DEFAULT 'Completed',
      delay_reason TEXT NULL,
      updated_by VARCHAR(120) NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (lot_number, department)
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS conversation_reads (
      user_id INT NOT NULL,
      conversation_id INT NOT NULL,
      last_read_message_id INT NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, conversation_id)
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS message_reactions (
      message_id INT NOT NULL,
      user_id INT NOT NULL,
      user_name VARCHAR(120) NOT NULL,
      emoji VARCHAR(16) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (message_id, user_id, emoji),
      CONSTRAINT fk_reactions_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
      CONSTRAINT fk_reactions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS user_devices (
      id CHAR(36) PRIMARY KEY,
      user_id INT NOT NULL,
      platform ENUM('web', 'android', 'ios') NOT NULL DEFAULT 'web',
      device_type VARCHAR(80) NOT NULL DEFAULT 'browser',
      push_token VARCHAR(512) NULL,
      voip_token VARCHAR(512) NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_devices_user_active (user_id, is_active),
      UNIQUE KEY uniq_user_platform_token (user_id, platform, push_token(191)),
      CONSTRAINT fk_user_devices_user
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS calls (
      id CHAR(36) PRIMARY KEY,
      caller_id INT NOT NULL,
      receiver_id INT NOT NULL,
      conversation_id INT NULL,
      call_type ENUM('audio', 'video') NOT NULL DEFAULT 'audio',
      status ENUM('ringing', 'accepted', 'rejected', 'ended', 'missed', 'cancelled') NOT NULL DEFAULT 'ringing',
      room_name VARCHAR(160) NOT NULL UNIQUE,
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      accepted_at DATETIME NULL,
      ended_at DATETIME NULL,
      duration INT NOT NULL DEFAULT 0,
      end_reason VARCHAR(80) NULL,
      INDEX idx_calls_caller_started (caller_id, started_at),
      INDEX idx_calls_receiver_status (receiver_id, status, started_at),
      CONSTRAINT fk_calls_caller FOREIGN KEY (caller_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_calls_receiver FOREIGN KEY (receiver_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS call_participants (
      id CHAR(36) PRIMARY KEY,
      call_id CHAR(36) NOT NULL,
      user_id INT NOT NULL,
      device_id CHAR(36) NULL,
      joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      left_at DATETIME NULL,
      INDEX idx_call_participants_call (call_id, user_id),
      CONSTRAINT fk_call_participants_call FOREIGN KEY (call_id) REFERENCES calls(id) ON DELETE CASCADE,
      CONSTRAINT fk_call_participants_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS ambulance_units (
      id INT AUTO_INCREMENT PRIMARY KEY,
      unit_code VARCHAR(32) NOT NULL UNIQUE,
      bay_code VARCHAR(32) NOT NULL,
      unit_type ENUM('ALS', 'BLS', 'ICU') NOT NULL,
      status ENUM('available', 'dispatched', 'maintenance', 'returning') NOT NULL,
      location_note VARCHAR(255) NOT NULL DEFAULT 'Main Emergency Lot',
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    );
  `);

  const [rows] = await dbPool.query('SELECT COUNT(*) AS count FROM ambulance_units');
  if (rows[0].count === 0) {
    const seedUnits = [
      ['AMB-101', 'Bay A1', 'ALS', 'available', 'Main Emergency Lot'],
      ['AMB-102', 'Bay A2', 'BLS', 'available', 'Main Emergency Lot'],
      ['AMB-103', 'Bay A3', 'ICU', 'dispatched', 'City General ER'],
      ['AMB-104', 'Bay B1', 'ALS', 'available', 'North Gate Lot'],
      ['AMB-105', 'Bay B2', 'BLS', 'returning', 'En route from Highway 9'],
      ['AMB-106', 'Bay B3', 'ICU', 'maintenance', 'Service Bay'],
    ];
    await dbPool.query(
      'INSERT INTO ambulance_units (unit_code, bay_code, unit_type, status, location_note) VALUES ?',
      [seedUnits]
    );
  }
}

module.exports = {
  dbConfig,
  getPool,
  initializeDatabase,
};
