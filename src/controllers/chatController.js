const { getPool } = require('../config/db');
const { getMyTimelineGroups } = require('../config/timelineDb');
const { realtimeHub } = require('../utils/realtimeHub');
const { emitToConversation } = require('../services/callSocketService');

async function formatLotSummary(pool) {
  const [units] = await pool.query(
    'SELECT unit_code, bay_code, unit_type, status, location_note FROM ambulance_units ORDER BY bay_code ASC'
  );

  const counts = { available: 0, dispatched: 0, returning: 0, maintenance: 0 };
  for (const u of units) {
    counts[u.status] = (counts[u.status] || 0) + 1;
  }

  const lines = units.map((u) => {
    const icon =
      u.status === 'available'
        ? '🟢'
        : u.status === 'dispatched'
          ? '🔴'
          : u.status === 'returning'
            ? '🟡'
            : '🔧';
    return `${icon} *${u.unit_code}* (${u.unit_type}) — ${u.bay_code} [${u.status.toUpperCase()}] (${u.location_note})`;
  });

  return [
    `🚑 *Emergency Lot Overview*`,
    `Available: ${counts.available} | Dispatched: ${counts.dispatched} | Returning: ${counts.returning} | Maintenance: ${counts.maintenance}`,
    '',
    ...lines,
  ].join('\n');
}

async function generateBotReply(pool, user, userText) {
  const trimmed = userText.trim();
  const lower = trimmed.toLowerCase();

  if (
    lower === 'hi' ||
    lower === 'hello' ||
    lower === 'hey' ||
    lower.includes('help') ||
    lower.includes('commands')
  ) {
    return [
      `*Ambulance Lot* is online for *${user.fullName}*.`,
      '',
      `Available commands:`,
      `• "My lots" or "My tasks"`,
      `• "Lot 61006" (details for a specific lot)`,
      `• "Show lot status"`,
      `• "Available"`,
    ].join('\n');
  }

  // Check if user is asking about their allotted Railway timeline lots/tasks
  const lotNumberMatch = trimmed.match(/\b(\d{4,6})\b/);
  if (
    lower.includes('my lot') ||
    lower.includes('my task') ||
    lower.includes('timeline') ||
    lower.includes('urgent') ||
    lotNumberMatch
  ) {
    try {
      const groups = await getMyTimelineGroups(user);
      if (lotNumberMatch) {
        const lotNo = lotNumberMatch[1];
        const found = groups.find((g) => g.lotNumber === lotNo);
        if (!found) {
          return `No tasks allotted to *${user.fullName}* in Lot *${lotNo}*.`;
        }
        const taskLines = found.myTasks
          .map(
            (t) =>
              `• *${t.department}* [${t.status}] (${t.startDate || '-'} to ${t.targetDate || '-'})`
          )
          .join('\n');
        return [
          `*${found.groupTitle}*`,
          `Brand: ${found.brand} | Party: ${found.partyName} | ${found.garmentType}`,
          `Approval: ${found.approvalStatus}`,
          '',
          `*Your Allotted Tasks (${found.totalTasks}):*`,
          taskLines || '• Follow-up / Supervision',
        ].join('\n');
      }

      if (groups.length === 0) {
        return `*${user.fullName}*, you currently have no allotted timeline lots.`;
      }

      const summaryLines = groups.map(
        (g) =>
          `*${g.groupTitle}* (${g.brand} • ${g.garmentType})\n   Tasks: ${g.totalTasks} (${g.pendingCount} pending) — ${g.jobOrderNo}`
      );
      return [`*Combined Lot Groups for ${user.fullName}:*`, '', ...summaryLines].join('\n');
    } catch (err) {
      return `Could not fetch timeline right now: ${err.message}`;
    }
  }

  const unitMatch = trimmed.match(/\b(AMB-\d+)\b/i);
  const unitCode = unitMatch ? unitMatch[1].toUpperCase() : null;

  if (lower.includes('dispatch')) {
    let target = null;
    if (unitCode) {
      const [rows] = await pool.query('SELECT * FROM ambulance_units WHERE unit_code = ?', [
        unitCode,
      ]);
      target = rows[0];
      if (!target) {
        return `⚠️ Unit *${unitCode}* was not found in the emergency lot.`;
      }
      if (target.status !== 'available') {
        return `⚠️ *${target.unit_code}* (${target.bay_code}) is currently *${target.status.toUpperCase()}* and cannot be dispatched.`;
      }
    } else {
      const [rows] = await pool.query(
        "SELECT * FROM ambulance_units WHERE status = 'available' ORDER BY id ASC LIMIT 1"
      );
      target = rows[0];
      if (!target) {
        return `🚨 No available ambulances in the lot right now!`;
      }
    }

    const toMatch = trimmed.match(/\bto\s+(.+)$/i);
    const destination = toMatch ? toMatch[1].trim() : 'Emergency Call';

    await pool.query(
      "UPDATE ambulance_units SET status = 'dispatched', location_note = ?, updated_at = NOW() WHERE id = ?",
      [destination, target.id]
    );

    return `🚨 *Dispatched ${target.unit_code}* (${target.unit_type}) from *${target.bay_code}*\n📍 Destination: ${destination}`;
  }

  if (lower.includes('return') || lower.includes('park') || lower.includes('available')) {
    if (unitCode && (lower.includes('return') || lower.includes('park'))) {
      const [rows] = await pool.query('SELECT * FROM ambulance_units WHERE unit_code = ?', [
        unitCode,
      ]);
      const target = rows[0];
      if (!target) {
        return `⚠️ Unit *${unitCode}* was not found.`;
      }
      await pool.query(
        "UPDATE ambulance_units SET status = 'available', location_note = 'Main Emergency Lot', updated_at = NOW() WHERE id = ?",
        [target.id]
      );

      return `🟢 *${target.unit_code}* has returned and is now *AVAILABLE* at *${target.bay_code}*.`;
    }

    if (lower.includes('available') || lower.includes('free') || lower.includes('ready')) {
      const [available] = await pool.query(
        "SELECT unit_code, bay_code, unit_type FROM ambulance_units WHERE status = 'available' ORDER BY bay_code ASC"
      );

      if (available.length === 0) {
        return `🚨 All units are currently out or in maintenance.`;
      }

      const list = available
        .map((u) => `🟢 *${u.unit_code}* (${u.unit_type}) — ${u.bay_code}`)
        .join('\n');
      return `✅ *Available Units (${available.length}):*\n\n${list}`;
    }
  }

  if (lower.includes('maintenance') || lower.includes('repair')) {
    if (!unitCode) {
      return `Please specify a unit code, e.g. "Maintenance AMB-102".`;
    }
    const [rows] = await pool.query('SELECT * FROM ambulance_units WHERE unit_code = ?', [
      unitCode,
    ]);
    const target = rows[0];
    if (!target) {
      return `⚠️ Unit *${unitCode}* was not found.`;
    }
    await pool.query(
      "UPDATE ambulance_units SET status = 'maintenance', location_note = 'Service Bay', updated_at = NOW() WHERE id = ?",
      [target.id]
    );

    return `🔧 *${target.unit_code}* (${target.bay_code}) marked as *MAINTENANCE*.`;
  }

  return `I noted: "${trimmed}"\n\nSend *"My lots"* to view your assigned lot groups, or *"Lot <number>"* for specific lot details.`;
}

async function listConversations(req, res, next) {
  try {
    const pool = getPool();
    const [conversations] = await pool.query(
      `SELECT c.id, c.title, c.lot_number, c.group_type, c.created_at, c.updated_at,
              (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_message
       FROM conversations c
       WHERE c.user_id = ?
       ORDER BY c.updated_at DESC, c.id DESC`,
      [req.user.id]
    );

    res.json({ conversations });
  } catch (error) {
    next(error);
  }
}

async function createConversation(req, res, next) {
  try {
    const pool = getPool();
    const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const title = rawTitle || 'Lot Updates';

    const [result] = await pool.query(
      'INSERT INTO conversations (user_id, title) VALUES (?, ?)',
      [req.user.id, title]
    );
    const [rows] = await pool.query(
      'SELECT id, title, lot_number, group_type, created_at, updated_at FROM conversations WHERE id = ?',
      [result.insertId]
    );

    res.status(201).json({ conversation: rows[0] });
  } catch (error) {
    next(error);
  }
}

async function getConversationMessages(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid conversation ID' });
    }

    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isInteger(rawLimit) && rawLimit >= 10 && rawLimit <= 200 ? rawLimit : 50;
    const rawBeforeId = Number(req.query.beforeId);
    const beforeId = Number.isInteger(rawBeforeId) && rawBeforeId > 0 ? rawBeforeId : null;

    const pool = getPool();
    const msgQuerySql = beforeId
      ? `SELECT id, conversation_id, sender_user_id, sender_name, role, content,
                deleted_for_everyone, deleted_for_user_ids, reply_to_message_id,
                is_pinned, pinned_by, created_at
         FROM messages
         WHERE conversation_id = ? AND id < ?
         ORDER BY id DESC
         LIMIT ?`
      : `SELECT id, conversation_id, sender_user_id, sender_name, role, content,
                deleted_for_everyone, deleted_for_user_ids, reply_to_message_id,
                is_pinned, pinned_by, created_at
         FROM messages
         WHERE conversation_id = ?
         ORDER BY id DESC
         LIMIT ?`;
    const msgQueryParams = beforeId ? [id, beforeId, limit + 1] : [id, limit + 1];

    const [[convRows], [descMessages]] = await Promise.all([
      pool.query(
        `SELECT id, title, lot_number, group_type, created_at, updated_at
         FROM conversations
         WHERE id = ? AND (user_id = ? OR group_type = 'lot_group')`,
        [id, req.user.id]
      ),
      pool.query(msgQuerySql, msgQueryParams),
    ]);
    const conversation = convRows[0];

    if (!conversation) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found' });
    }

    const hasMore = descMessages.length > limit;
    const messages = (hasMore ? descMessages.slice(0, limit) : descMessages).reverse();

    const msgById = new Map();
    for (const m of messages) {
      msgById.set(m.id, {
        id: m.id,
        sender_name: m.sender_name || (m.role === 'user' ? 'Member' : 'System'),
        content: m.deleted_for_everyone ? 'This message was deleted' : String(m.content || '').slice(0, 140),
      });
    }

    const msgIds = messages.map((m) => m.id);
    const latestMsgId = messages.length > 0 ? messages[messages.length - 1].id : 0;
    const isLotGroup = conversation.group_type === 'lot_group';

    const reactionsPromise =
      msgIds.length > 0
        ? pool.query(
            `SELECT message_id, user_id, user_name, emoji
             FROM message_reactions
             WHERE message_id IN (${msgIds.map(() => '?').join(', ')})
             ORDER BY created_at ASC`,
            msgIds
          )
        : Promise.resolve([[]]);

    const readUpsertPromise =
      !beforeId && latestMsgId > 0
        ? pool.query(
            `INSERT INTO conversation_reads (user_id, conversation_id, last_read_message_id)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE last_read_message_id = GREATEST(last_read_message_id, VALUES(last_read_message_id))`,
            [req.user.id, id, latestMsgId]
          )
        : Promise.resolve();

    const readerNamePromise =
      !beforeId && isLotGroup && latestMsgId > 0
        ? pool.query('SELECT full_name FROM users WHERE id = ?', [req.user.id])
        : Promise.resolve([[]]);

    const seenByPromise =
      !beforeId && isLotGroup
        ? pool.query(
            `SELECT cr.user_id AS userId, u.full_name AS fullName, cr.last_read_message_id AS lastReadMessageId, cr.updated_at AS seenAt
             FROM conversation_reads cr
             JOIN users u ON u.id = cr.user_id
             WHERE cr.conversation_id = ? AND cr.user_id != ?
             ORDER BY cr.last_read_message_id DESC`,
            [id, req.user.id]
          )
        : Promise.resolve([[]]);

    const [[reactRows], , [readerRows], [readRows]] = await Promise.all([
      reactionsPromise,
      readUpsertPromise,
      readerNamePromise,
      seenByPromise,
    ]);

    const reactionsMap = new Map();
    for (const rr of reactRows) {
      if (!reactionsMap.has(rr.message_id)) reactionsMap.set(rr.message_id, new Map());
      const byEmoji = reactionsMap.get(rr.message_id);
      if (!byEmoji.has(rr.emoji)) {
        byEmoji.set(rr.emoji, { emoji: rr.emoji, count: 0, users: [], reactedByMe: false });
      }
      const entry = byEmoji.get(rr.emoji);
      entry.count += 1;
      entry.users.push(rr.user_name);
      if (Number(rr.user_id) === Number(req.user.id)) entry.reactedByMe = true;
    }

    const visibleMessages = messages
      .filter((m) => {
        if (!m.deleted_for_user_ids) return true;
        try {
          const hiddenFor = JSON.parse(m.deleted_for_user_ids);
          return !Array.isArray(hiddenFor) || !hiddenFor.includes(req.user.id);
        } catch {
          return true;
        }
      })
      .map(({ deleted_for_user_ids, ...rest }) => ({
        ...rest,
        replyTo: rest.reply_to_message_id ? msgById.get(rest.reply_to_message_id) || null : null,
        reactions: reactionsMap.has(rest.id)
          ? Array.from(reactionsMap.get(rest.id).values())
          : [],
      }));

    const seenBy = !beforeId && isLotGroup ? readRows : [];
    if (!beforeId && isLotGroup && latestMsgId > 0) {
      emitToConversation(id, 'chat:read', {
        conversationId: id,
        userId: req.user.id,
        fullName: readerRows[0]?.full_name || 'Member',
        lastReadMessageId: latestMsgId,
        seenAt: new Date().toISOString(),
      });
    }

    res.json({
      conversation,
      messages: visibleMessages,
      seenBy,
      hasMore,
      oldestMessageId: visibleMessages.length > 0 ? visibleMessages[0].id : null,
    });
  } catch (error) {
    next(error);
  }
}

async function deleteConversation(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid conversation ID' });
    }

    const pool = getPool();
    const [result] = await pool.query('DELETE FROM conversations WHERE id = ? AND user_id = ?', [
      id,
      req.user.id,
    ]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found' });
    }

    res.json({ deleted: true, id });
  } catch (error) {
    next(error);
  }
}

async function sendMessage(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid conversation ID' });
    }

    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    const replyToMessageId =
      Number.isInteger(Number(req.body?.replyToMessageId)) && Number(req.body.replyToMessageId) > 0
        ? Number(req.body.replyToMessageId)
        : null;
    if (!content) {
      return res.status(400).json({ error: 'BadRequest', message: 'Message content is required' });
    }

    const pool = getPool();
    const [convRows] = await pool.query(
      `SELECT id, title, group_type
       FROM conversations
       WHERE id = ? AND (user_id = ? OR group_type = 'lot_group')`,
      [id, req.user.id]
    );
    const conversation = convRows[0];

    if (!conversation) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found' });
    }

    const [userInfoRows] = await pool.query(
      'SELECT id, emp_id, username, full_name, department, shift, position, role FROM users WHERE id = ?',
      [req.user.id]
    );
    const currentUser = userInfoRows[0]
      ? {
          id: userInfoRows[0].id,
          empId: userInfoRows[0].emp_id,
          username: userInfoRows[0].username,
          fullName: userInfoRows[0].full_name,
          department: userInfoRows[0].department,
          shift: userInfoRows[0].shift,
          position: userInfoRows[0].position,
          role: userInfoRows[0].role,
        }
      : { id: req.user.id, fullName: 'Staff', username: '' };

    const [userResult] = await pool.query(
      `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content, reply_to_message_id)
       VALUES (?, ?, ?, 'user', ?, ?)`,
      [id, req.user.id, currentUser.fullName, content, replyToMessageId]
    );

    await pool.query(
      `INSERT INTO conversation_reads (user_id, conversation_id, last_read_message_id)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE last_read_message_id = GREATEST(last_read_message_id, VALUES(last_read_message_id))`,
      [req.user.id, id, userResult.insertId]
    );

    let assistantMessage = null;
    if (conversation.group_type !== 'lot_group') {
      const replyText = await generateBotReply(pool, currentUser, content);
      const [botResult] = await pool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'Lot Command Desk', 'assistant', ?)`,
        [id, replyText]
      );
      const [botRows] = await pool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [botResult.insertId]
      );
      assistantMessage = botRows[0];
    }

    if (
      conversation.title === 'Ambulance Lot AI' ||
      conversation.title === 'Lot Updates' ||
      conversation.title === 'New Chat'
    ) {
      const autoTitle = content.length > 32 ? `${content.slice(0, 32)}...` : content;
      await pool.query('UPDATE conversations SET title = ?, updated_at = NOW() WHERE id = ?', [
        autoTitle,
        id,
      ]);
    } else {
      await pool.query('UPDATE conversations SET updated_at = NOW() WHERE id = ?', [id]);
    }

    const [userRows] = await pool.query(
      `SELECT id, conversation_id, sender_user_id, sender_name, role, content,
              reply_to_message_id, is_pinned, pinned_by, created_at
       FROM messages WHERE id = ?`,
      [userResult.insertId]
    );
    if (userRows[0] && userRows[0].reply_to_message_id) {
      const [repRows] = await pool.query(
        'SELECT id, sender_name, content FROM messages WHERE id = ?',
        [userRows[0].reply_to_message_id]
      );
      if (repRows[0]) {
        userRows[0].replyTo = {
          id: repRows[0].id,
          sender_name: repRows[0].sender_name || 'Member',
          content: String(repRows[0].content || '').slice(0, 140),
        };
      }
    }
    const [updatedConvRows] = await pool.query(
      'SELECT id, title, lot_number, group_type, created_at, updated_at FROM conversations WHERE id = ?',
      [id]
    );

    // Push instant real-time event to all connected clients in this group.
    if (conversation.group_type === 'lot_group' && userRows[0]) {
      realtimeHub.emitNewMessage(id, userRows[0]);
    }

    res.status(201).json({
      conversation: updatedConvRows[0],
      userMessage: userRows[0],
      assistantMessage,
    });
  } catch (error) {
    next(error);
  }
}

async function clearChatMessages(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid conversation ID' });
    }

    const pool = getPool();
    const [convRows] = await pool.query(
      `SELECT id, group_type FROM conversations WHERE id = ? AND (user_id = ? OR group_type = 'lot_group')`,
      [id, req.user.id]
    );
    const conversation = convRows[0];
    if (!conversation) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found' });
    }

    if (conversation.group_type === 'lot_group') {
      // For shared Lot Groups, hide human chat messages ONLY for the requesting user.
      const [humanMsgs] = await pool.query(
        `SELECT id, deleted_for_user_ids
         FROM messages
         WHERE conversation_id = ?
           AND (role = 'user' OR sender_user_id IS NOT NULL)`,
        [id]
      );

      for (const m of humanMsgs) {
        let hiddenFor = [];
        if (m.deleted_for_user_ids) {
          try {
            const parsed = JSON.parse(m.deleted_for_user_ids);
            if (Array.isArray(parsed)) hiddenFor = parsed;
          } catch {
            hiddenFor = [];
          }
        }
        if (!hiddenFor.includes(req.user.id)) {
          hiddenFor.push(req.user.id);
          await pool.query('UPDATE messages SET deleted_for_user_ids = ? WHERE id = ?', [
            JSON.stringify(hiddenFor),
            m.id,
          ]);
        }
      }
    } else {
      // Private chat: safe to delete user messages directly.
      await pool.query(
        `DELETE FROM messages
         WHERE conversation_id = ?
           AND (role = 'user' OR sender_user_id IS NOT NULL)`,
        [id]
      );
    }

    const [allMsgs] = await pool.query(
      `SELECT id, conversation_id, sender_user_id, sender_name, role, content,
              deleted_for_everyone, deleted_for_user_ids, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY id ASC`,
      [id]
    );

    const visibleMessages = allMsgs
      .filter((m) => {
        if (!m.deleted_for_user_ids) return true;
        try {
          const hiddenFor = JSON.parse(m.deleted_for_user_ids);
          return !Array.isArray(hiddenFor) || !hiddenFor.includes(req.user.id);
        } catch {
          return true;
        }
      })
      .map(({ deleted_for_user_ids, ...rest }) => rest);

    res.json({ cleared: true, messages: visibleMessages });
  } catch (error) {
    next(error);
  }
}

async function deleteSingleMessage(req, res, next) {
  try {
    const id = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    const scope = req.query?.scope === 'everyone' ? 'everyone' : 'me';

    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(messageId) || messageId <= 0) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid ID' });
    }

    const pool = getPool();
    const [convRows] = await pool.query(
      `SELECT id FROM conversations WHERE id = ? AND (user_id = ? OR group_type = 'lot_group')`,
      [id, req.user.id]
    );
    if (convRows.length === 0) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found' });
    }

    const [msgRows] = await pool.query(
      `SELECT id, sender_user_id, role, deleted_for_user_ids
       FROM messages
       WHERE id = ? AND conversation_id = ?`,
      [messageId, id]
    );
    const msg = msgRows[0];
    if (!msg) {
      return res.status(404).json({ error: 'NotFound', message: 'Message not found' });
    }

    if (msg.role === 'assistant' && msg.sender_user_id == null) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Auto-generated lot records cannot be deleted.',
      });
    }

    if (scope === 'everyone') {
      if (msg.sender_user_id != null && Number(msg.sender_user_id) !== Number(req.user.id)) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'You can only delete your own messages for everyone.',
        });
      }
      await pool.query(
        `UPDATE messages
         SET deleted_for_everyone = 1, content = 'This message was deleted'
         WHERE id = ?`,
        [messageId]
      );
      realtimeHub.emitMessageDeleted(id, messageId);
      return res.json({ deleted: true, scope: 'everyone', messageId });
    }

    // Delete for me
    let hiddenFor = [];
    if (msg.deleted_for_user_ids) {
      try {
        const parsed = JSON.parse(msg.deleted_for_user_ids);
        if (Array.isArray(parsed)) hiddenFor = parsed;
      } catch {
        hiddenFor = [];
      }
    }
    if (!hiddenFor.includes(req.user.id)) {
      hiddenFor.push(req.user.id);
    }
    await pool.query('UPDATE messages SET deleted_for_user_ids = ? WHERE id = ?', [
      JSON.stringify(hiddenFor),
      messageId,
    ]);

    return res.json({ deleted: true, scope: 'me', messageId });
  } catch (error) {
    next(error);
  }
}

async function togglePinMessage(req, res, next) {
  try {
    const id = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(messageId) || messageId <= 0) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid ID' });
    }

    const pool = getPool();
    const [convRows] = await pool.query(
      `SELECT id, group_type FROM conversations WHERE id = ? AND (user_id = ? OR group_type = 'lot_group')`,
      [id, req.user.id]
    );
    if (convRows.length === 0) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found' });
    }

    const [msgRows] = await pool.query(
      `SELECT id, is_pinned FROM messages WHERE id = ? AND conversation_id = ?`,
      [messageId, id]
    );
    if (msgRows.length === 0) {
      return res.status(404).json({ error: 'NotFound', message: 'Message not found' });
    }

    const [userRows] = await pool.query('SELECT full_name FROM users WHERE id = ?', [req.user.id]);
    const pinnedBy = userRows[0]?.full_name || 'Member';
    const nextPinned = msgRows[0].is_pinned ? 0 : 1;

    await pool.query(
      'UPDATE messages SET is_pinned = ?, pinned_by = ? WHERE id = ?',
      [nextPinned, nextPinned ? pinnedBy : null, messageId]
    );

    const [updatedRows] = await pool.query(
      `SELECT id, conversation_id, sender_user_id, sender_name, role, content,
              deleted_for_everyone, reply_to_message_id, is_pinned, pinned_by, created_at
       FROM messages WHERE id = ?`,
      [messageId]
    );

    if (convRows[0].group_type === 'lot_group' && updatedRows[0]) {
      realtimeHub.emitMessageUpdated(id, updatedRows[0]);
    }

    return res.json({ message: updatedRows[0] });
  } catch (error) {
    next(error);
  }
}

async function toggleReaction(req, res, next) {
  try {
    const id = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    const emoji = String(req.body?.emoji || '').trim().slice(0, 16);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(messageId) || messageId <= 0 || !emoji) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid reaction request.' });
    }

    const pool = getPool();
    const [convRows] = await pool.query(
      `SELECT id FROM conversations WHERE id = ? AND (user_id = ? OR group_type = 'lot_group')`,
      [id, req.user.id]
    );
    if (convRows.length === 0) {
      return res.status(404).json({ error: 'NotFound', message: 'Conversation not found.' });
    }

    const [userRows] = await pool.query('SELECT full_name FROM users WHERE id = ?', [req.user.id]);
    const userName = userRows[0]?.full_name || 'Member';

    const [existing] = await pool.query(
      'SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
      [messageId, req.user.id, emoji]
    );

    if (existing.length > 0) {
      await pool.query(
        'DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
        [messageId, req.user.id, emoji]
      );
    } else {
      await pool.query(
        'INSERT INTO message_reactions (message_id, user_id, user_name, emoji) VALUES (?, ?, ?, ?)',
        [messageId, req.user.id, userName, emoji]
      );
    }

    const [reactRows] = await pool.query(
      'SELECT user_id, user_name, emoji FROM message_reactions WHERE message_id = ? ORDER BY created_at ASC',
      [messageId]
    );
    const byEmoji = new Map();
    for (const rr of reactRows) {
      if (!byEmoji.has(rr.emoji)) {
        byEmoji.set(rr.emoji, { emoji: rr.emoji, count: 0, users: [] });
      }
      const entry = byEmoji.get(rr.emoji);
      entry.count += 1;
      entry.users.push(rr.user_name);
    }
    const reactions = Array.from(byEmoji.values());

    emitToConversation(id, 'chat:reaction', { conversationId: id, messageId, reactions });

    return res.json({ messageId, reactions });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  listConversations,
  createConversation,
  getConversationMessages,
  deleteConversation,
  clearChatMessages,
  deleteSingleMessage,
  togglePinMessage,
  toggleReaction,
  sendMessage,
};
