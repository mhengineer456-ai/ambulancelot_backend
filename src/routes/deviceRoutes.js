const crypto = require('node:crypto');
const express = require('express');
const { getPool } = require('../config/db');

const router = express.Router();

router.post('/register', async (req, res, next) => {
  try {
    const platform = ['web', 'android', 'ios'].includes(req.body?.platform)
      ? req.body.platform
      : 'web';
    const deviceType = String(req.body?.deviceType || 'browser').slice(0, 80);
    const pushToken = req.body?.pushToken ? String(req.body.pushToken).trim() : null;
    const voipToken = req.body?.voipToken ? String(req.body.voipToken).trim() : null;

    if (!pushToken && !voipToken) {
      return res
        .status(400)
        .json({ error: 'BadRequest', message: 'pushToken or voipToken is required.' });
    }

    const pool = getPool();
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO user_devices (id, user_id, platform, device_type, push_token, voip_token, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         device_type = VALUES(device_type),
         voip_token = COALESCE(VALUES(voip_token), voip_token),
         is_active = 1,
         last_seen = NOW()`,
      [id, req.user.id, platform, deviceType, pushToken, voipToken]
    );

    const [rows] = await pool.query(
      `SELECT id, user_id, platform, device_type, is_active, last_seen
       FROM user_devices
       WHERE user_id = ? AND platform = ? AND (push_token = ? OR voip_token = ?)
       ORDER BY last_seen DESC LIMIT 1`,
      [req.user.id, platform, pushToken, voipToken]
    );

    res.status(201).json({ device: rows[0] || { id, platform, deviceType } });
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const deviceId = String(req.params.id || '').trim();
    if (!deviceId) {
      return res.status(400).json({ error: 'BadRequest', message: 'Device ID is required.' });
    }

    const pool = getPool();
    await pool.query('UPDATE user_devices SET is_active = 0 WHERE id = ? AND user_id = ?', [
      deviceId,
      req.user.id,
    ]);
    res.json({ deleted: true, id: deviceId });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
