const crypto = require('node:crypto');
const express = require('express');
const { getPool } = require('../config/db');
const { realtimeHub } = require('../utils/realtimeHub');
const { createCallToken, isLiveKitConfigured } = require('../services/livekitService');
const { emitToUser, isUserOnline } = require('../services/callSocketService');
const { sendIncomingCallPush, sendCallEndedPush } = require('../services/pushNotificationService');

const router = express.Router();
const RING_TIMEOUT_MS = 35000;
const ringTimers = new Map();

function clearRingTimer(callId) {
  const timer = ringTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(callId);
  }
}

async function getActiveDevicesForUser(pool, userId) {
  const [rows] = await pool.query(
    `SELECT id, user_id, platform, device_type, push_token, voip_token
     FROM user_devices
     WHERE user_id = ? AND is_active = 1`,
    [userId]
  );
  return rows;
}

function scheduleCallTimeout(callId, callerId, receiverId, callerName, callType) {
  clearRingTimer(callId);
  const timer = setTimeout(async () => {
    ringTimers.delete(callId);
    try {
      const pool = getPool();
      const [res] = await pool.query(
        `UPDATE calls
         SET status = 'missed', ended_at = NOW(), end_reason = 'no_answer'
         WHERE id = ? AND status = 'ringing'`,
        [callId]
      );
      if (res.affectedRows > 0) {
        emitToUser(callerId, 'call:missed', { callId, reason: 'no_answer' });
        emitToUser(receiverId, 'call:missed', { callId, reason: 'no_answer', callerName, callType });
        const devices = await getActiveDevicesForUser(pool, receiverId);
        await sendCallEndedPush(devices, { callId, reason: 'missed', callerName, callType });
      }
    } catch (err) {
      console.error('Call timeout handler error:', err.message);
    }
  }, RING_TIMEOUT_MS);
  ringTimers.set(callId, timer);
}

// List factory users available for 1-to-1 voice/video calling
router.get('/users', async (req, res, next) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT id, emp_id, username, full_name, department, shift, position, role
       FROM users
       WHERE id != ?
       ORDER BY full_name ASC`,
      [req.user.id]
    );
    const users = rows.map((u) => ({
      id: u.id,
      empId: u.emp_id,
      username: u.username,
      fullName: u.full_name,
      department: u.department,
      shift: u.shift,
      position: u.position,
      role: u.role,
      online: isUserOnline(u.id),
    }));
    res.json({ users });
  } catch (error) {
    next(error);
  }
});

// Call history for the logged-in user (incoming, outgoing, missed, rejected)
router.get('/history', async (req, res, next) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT c.id, c.caller_id, c.receiver_id, c.call_type, c.status,
              c.started_at, c.accepted_at, c.ended_at, c.duration, c.room_name, c.end_reason,
              cu.full_name AS caller_name, cu.department AS caller_department,
              ru.full_name AS receiver_name, ru.department AS receiver_department
       FROM calls c
       JOIN users cu ON cu.id = c.caller_id
       JOIN users ru ON ru.id = c.receiver_id
       WHERE c.caller_id = ? OR c.receiver_id = ?
       ORDER BY c.started_at DESC
       LIMIT 60`,
      [req.user.id, req.user.id]
    );

    const history = rows.map((r) => ({
      id: r.id,
      direction: Number(r.caller_id) === Number(req.user.id) ? 'outgoing' : 'incoming',
      peerId: Number(r.caller_id) === Number(req.user.id) ? r.receiver_id : r.caller_id,
      peerName: Number(r.caller_id) === Number(req.user.id) ? r.receiver_name : r.caller_name,
      peerDepartment:
        Number(r.caller_id) === Number(req.user.id) ? r.receiver_department : r.caller_department,
      callType: r.call_type,
      status: r.status,
      startedAt: r.started_at,
      acceptedAt: r.accepted_at,
      endedAt: r.ended_at,
      duration: r.duration,
      endReason: r.end_reason,
    }));

    res.json({ history });
  } catch (error) {
    next(error);
  }
});

// Initiate a 1-to-1 Voice or Video call
router.post('/initiate', async (req, res, next) => {
  const pool = getPool();
  const conn = await pool.getConnection();
  try {
    const receiverId = Number(req.body?.receiverId);
    const callType = req.body?.callType === 'video' ? 'video' : 'audio';
    const conversationId = req.body?.conversationId ? Number(req.body.conversationId) : null;

    if (!Number.isInteger(receiverId) || receiverId <= 0 || receiverId === req.user.id) {
      conn.release();
      return res.status(400).json({ error: 'BadRequest', message: 'Valid receiverId is required.' });
    }

    await conn.beginTransaction();

    const [receiverRows] = await conn.query(
      'SELECT id, full_name, department FROM users WHERE id = ?',
      [receiverId]
    );
    if (receiverRows.length === 0) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ error: 'NotFound', message: 'Recipient not found.' });
    }

    // Prevent simultaneous calls for either caller or receiver
    const [busyRows] = await conn.query(
      `SELECT id FROM calls
       WHERE (caller_id IN (?, ?) OR receiver_id IN (?, ?))
         AND status IN ('ringing', 'accepted')
         AND started_at > DATE_SUB(NOW(), INTERVAL 2 MINUTE)
       LIMIT 1
       FOR UPDATE`,
      [req.user.id, receiverId, req.user.id, receiverId]
    );
    if (busyRows.length > 0) {
      await conn.rollback();
      conn.release();
      return res.status(409).json({
        error: 'Busy',
        message: 'User is currently on another call.',
      });
    }

    const [callerRows] = await conn.query(
      'SELECT id, full_name, department FROM users WHERE id = ?',
      [req.user.id]
    );
    const callerName = callerRows[0]?.full_name || 'Colleague';

    const callId = crypto.randomUUID();
    const roomName = `call_${callId.replace(/-/g, '')}`;

    await conn.query(
      `INSERT INTO calls (id, caller_id, receiver_id, conversation_id, call_type, status, room_name)
       VALUES (?, ?, ?, ?, ?, 'ringing', ?)`,
      [callId, req.user.id, receiverId, conversationId, callType, roomName]
    );

    await conn.query(
      `INSERT INTO call_participants (id, call_id, user_id) VALUES (?, ?, ?)`,
      [crypto.randomUUID(), callId, req.user.id]
    );

    await conn.commit();
    conn.release();

    const callPayload = {
      callId,
      callerId: req.user.id,
      callerName,
      callerDepartment: callerRows[0]?.department || '',
      receiverId,
      receiverName: receiverRows[0].full_name,
      callType,
      roomName,
      status: 'ringing',
      livekitEnabled: isLiveKitConfigured(),
      startedAt: new Date().toISOString(),
    };

    // Real-time Socket.IO notification if recipient is online
    const recipientOnline = isUserOnline(receiverId);
    if (recipientOnline) {
      emitToUser(receiverId, 'call:incoming', callPayload);
    }

    // Push notification (FCM for Android, PushKit/APNs for iOS) for background/locked devices
    const devices = await getActiveDevicesForUser(pool, receiverId);
    if (devices.length > 0) {
      void sendIncomingCallPush(devices, callPayload).catch(() => {});
    }

    scheduleCallTimeout(callId, req.user.id, receiverId, callerName, callType);

    const tokenInfo = await createCallToken({
      roomName,
      userId: req.user.id,
      fullName: callerName,
    });

    res.status(201).json({
      call: callPayload,
      ...tokenInfo,
      recipientOnline,
    });
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      // Ignore rollback errors
    }
    conn.release();
    next(error);
  }
});

// Accept an incoming call (only the receiver can accept, atomic check prevents duplicate acceptance)
router.post('/:id/accept', async (req, res, next) => {
  const pool = getPool();
  const conn = await pool.getConnection();
  try {
    const callId = String(req.params.id || '').trim();
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT id, caller_id, receiver_id, call_type, status, room_name
       FROM calls WHERE id = ? FOR UPDATE`,
      [callId]
    );
    const call = rows[0];
    if (!call) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ error: 'NotFound', message: 'Call not found.' });
    }
    if (Number(call.receiver_id) !== Number(req.user.id)) {
      await conn.rollback();
      conn.release();
      return res.status(403).json({ error: 'Forbidden', message: 'Only the recipient can accept.' });
    }
    if (call.status !== 'ringing') {
      await conn.rollback();
      conn.release();
      return res.status(409).json({
        error: 'InvalidState',
        message: `Call is already ${call.status}.`,
      });
    }

    await conn.query(
      `UPDATE calls SET status = 'accepted', accepted_at = NOW() WHERE id = ?`,
      [callId]
    );
    await conn.query(
      `INSERT INTO call_participants (id, call_id, user_id, device_id) VALUES (?, ?, ?, ?)`,
      [crypto.randomUUID(), callId, req.user.id, req.body?.deviceId || null]
    );

    await conn.commit();
    conn.release();
    clearRingTimer(callId);

    const [userRows] = await pool.query('SELECT full_name FROM users WHERE id = ?', [req.user.id]);
    const receiverName = userRows[0]?.full_name || 'Recipient';

    const tokenInfo = await createCallToken({
      roomName: call.room_name,
      userId: req.user.id,
      fullName: receiverName,
    });

    emitToUser(call.caller_id, 'call:accepted', {
      callId,
      receiverId: req.user.id,
      receiverName,
      roomName: call.room_name,
    });

    res.json({
      call: {
        id: callId,
        status: 'accepted',
        callType: call.call_type,
        roomName: call.room_name,
      },
      ...tokenInfo,
    });
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      // Ignore rollback errors
    }
    conn.release();
    next(error);
  }
});

// Reject an incoming call
router.post('/:id/reject', async (req, res, next) => {
  try {
    const callId = String(req.params.id || '').trim();
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, caller_id, receiver_id, status FROM calls WHERE id = ?',
      [callId]
    );
    const call = rows[0];
    if (!call) {
      return res.status(404).json({ error: 'NotFound', message: 'Call not found.' });
    }
    if (Number(call.receiver_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'Forbidden', message: 'Only the recipient can reject.' });
    }
    if (call.status !== 'ringing') {
      return res.status(409).json({ error: 'InvalidState', message: `Call is already ${call.status}.` });
    }

    await pool.query(
      `UPDATE calls SET status = 'rejected', ended_at = NOW(), end_reason = 'declined' WHERE id = ?`,
      [callId]
    );
    clearRingTimer(callId);

    emitToUser(call.caller_id, 'call:rejected', { callId, byUserId: req.user.id });
    emitToUser(call.receiver_id, 'call:rejected', { callId, byUserId: req.user.id });

    res.json({ ok: true, status: 'rejected', callId });
  } catch (error) {
    next(error);
  }
});

// End or cancel a call (either caller or receiver)
router.post('/:id/end', async (req, res, next) => {
  try {
    const callId = String(req.params.id || '').trim();
    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT id, caller_id, receiver_id, call_type, status, accepted_at, TIMESTAMPDIFF(SECOND, accepted_at, NOW()) AS calc_duration
       FROM calls WHERE id = ?`,
      [callId]
    );
    const call = rows[0];
    if (!call) {
      return res.status(404).json({ error: 'NotFound', message: 'Call not found.' });
    }
    if (
      Number(call.caller_id) !== Number(req.user.id) &&
      Number(call.receiver_id) !== Number(req.user.id)
    ) {
      return res.status(403).json({ error: 'Forbidden', message: 'Not authorized for this call.' });
    }

    clearRingTimer(callId);

    if (call.status === 'ringing' || call.status === 'accepted') {
      const nextStatus = call.status === 'ringing' ? 'cancelled' : 'ended';
      const duration =
        nextStatus === 'ended' ? Math.max(0, Number(call.calc_duration) || 0) : 0;

      await pool.query(
        `UPDATE calls SET status = ?, ended_at = NOW(), duration = ?, end_reason = ? WHERE id = ?`,
        [nextStatus, duration, nextStatus === 'cancelled' ? 'caller_cancelled' : 'completed', callId]
      );
      await pool.query(
        `UPDATE call_participants SET left_at = NOW() WHERE call_id = ? AND left_at IS NULL`,
        [callId]
      );

      const peerId =
        Number(call.caller_id) === Number(req.user.id) ? call.receiver_id : call.caller_id;
      const eventName = nextStatus === 'cancelled' ? 'call:cancelled' : 'call:ended';

      emitToUser(peerId, eventName, { callId, duration, endedBy: req.user.id });
      emitToUser(req.user.id, eventName, { callId, duration, endedBy: req.user.id });

      if (nextStatus === 'cancelled') {
        const devices = await getActiveDevicesForUser(pool, call.receiver_id);
        void sendCallEndedPush(devices, { callId, reason: 'cancelled' }).catch(() => {});
      }

      return res.json({ ok: true, status: nextStatus, duration, callId });
    }

    res.json({ ok: true, status: call.status, callId });
  } catch (error) {
    next(error);
  }
});

// Generate/refresh a LiveKit token for an active call participant
router.post('/:id/token', async (req, res, next) => {
  try {
    const callId = String(req.params.id || '').trim();
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, caller_id, receiver_id, status, room_name FROM calls WHERE id = ?',
      [callId]
    );
    const call = rows[0];
    if (!call) {
      return res.status(404).json({ error: 'NotFound', message: 'Call not found.' });
    }
    if (
      Number(call.caller_id) !== Number(req.user.id) &&
      Number(call.receiver_id) !== Number(req.user.id)
    ) {
      return res.status(403).json({ error: 'Forbidden', message: 'Not a call participant.' });
    }
    if (call.status !== 'ringing' && call.status !== 'accepted') {
      return res.status(409).json({ error: 'InvalidState', message: 'Call has ended.' });
    }

    const [userRows] = await pool.query('SELECT full_name FROM users WHERE id = ?', [req.user.id]);
    const tokenInfo = await createCallToken({
      roomName: call.room_name,
      userId: req.user.id,
      fullName: userRows[0]?.full_name || 'Participant',
    });

    res.json({ callId, roomName: call.room_name, ...tokenInfo });
  } catch (error) {
    next(error);
  }
});

// Existing group-call signaling endpoints (preserved)
router.post('/signal', async (req, res, next) => {
  try {
    const conversationId = Number(req.body?.conversationId);
    const type = typeof req.body?.type === 'string' ? req.body.type : '';
    const callType = req.body?.callType === 'video' ? 'video' : 'audio';
    const targetUserId = req.body?.targetUserId ? Number(req.body.targetUserId) : null;

    if (!Number.isInteger(conversationId) || conversationId <= 0 || !type) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid call signal payload.' });
    }

    const pool = getPool();
    const [userRows] = await pool.query('SELECT full_name FROM users WHERE id = ?', [
      req.user.id,
    ]);
    const fromName = userRows[0]?.full_name || 'Group Member';

    if (type === 'call-end' || type === 'call-reject') {
      const wasConnected = Boolean(req.body?.wasConnected);
      const durationSec = Number(req.body?.durationSec) || 0;
      const callLabel = callType === 'video' ? 'Video Call' : 'Voice Call';

      let logStatus = 'missed';
      let logText = `Missed ${callLabel} from ${fromName}`;

      if (type === 'call-reject') {
        logStatus = 'declined';
        logText = `Declined ${callLabel} (${fromName})`;
      } else if (wasConnected) {
        const mins = String(Math.floor(durationSec / 60)).padStart(2, '0');
        const secs = String(durationSec % 60).padStart(2, '0');
        logStatus = 'completed';
        logText = `${callLabel} • ${mins}:${secs} (${fromName})`;
      }

      const content = `[CALL_LOG:${JSON.stringify({ status: logStatus, callType, text: logText })}]`;
      const [inserted] = await pool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, ?, ?, 'assistant', ?)`,
        [conversationId, req.user.id, fromName, content]
      );
      await pool.query('UPDATE conversations SET updated_at = NOW() WHERE id = ?', [
        conversationId,
      ]);
      const [msgRows] = await pool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (msgRows[0]) {
        realtimeHub.emitNewMessage(conversationId, msgRows[0]);
      }
    }

    realtimeHub.emitCallSignal({
      conversationId,
      fromUserId: req.user.id,
      fromName,
      targetUserId,
      type,
      callType,
      sdp: req.body?.sdp || null,
      candidate: req.body?.candidate || null,
      groupTitle: typeof req.body?.groupTitle === 'string' ? req.body.groupTitle : '',
      timestamp: Date.now(),
    });

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.get('/pending', async (req, res, next) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      "SELECT id FROM conversations WHERE group_type = 'lot_group'"
    );
    const allowedIds = new Set(rows.map((r) => r.id));
    const invites = realtimeHub.getPendingInvitesForUser(req.user.id, allowedIds);
    res.json({ invites });
  } catch (error) {
    next(error);
  }
});

// Get single call details (placed after static routes /users, /history, /pending)
router.get('/:id', async (req, res, next) => {
  try {
    const callId = String(req.params.id || '').trim();
    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT c.id, c.caller_id, c.receiver_id, c.call_type, c.status,
              c.started_at, c.accepted_at, c.ended_at, c.duration, c.room_name, c.end_reason,
              cu.full_name AS caller_name, ru.full_name AS receiver_name
       FROM calls c
       JOIN users cu ON cu.id = c.caller_id
       JOIN users ru ON ru.id = c.receiver_id
       WHERE c.id = ?`,
      [callId]
    );
    const call = rows[0];
    if (!call) {
      return res.status(404).json({ error: 'NotFound', message: 'Call not found.' });
    }
    if (
      Number(call.caller_id) !== Number(req.user.id) &&
      Number(call.receiver_id) !== Number(req.user.id)
    ) {
      return res.status(403).json({ error: 'Forbidden', message: 'Not authorized for this call.' });
    }
    res.json({ call });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
