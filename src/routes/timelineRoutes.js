const express = require('express');
const { getPool } = require('../config/db');
const {
  getAllTimelineGroups,
  getGroupMemberNames,
  isDefaultAdminGroupMember,
  getMyTimelineGroups,
  getPurchaseOrdersByLotNumbers,
  getCuttingHeadersByLotNumbers,
  getZipDoriIssuesByLotNumbers,
  getRgpByLotNumbers,
} = require('../config/timelineDb');
const {
  getCuttingMatrixByLotNumbers,
  getJobOrdersByLotNumbers,
  getOverlockKajButtonByLotNumbers,
} = require('../config/fabricDb');
const { verifyAuthToken } = require('../utils/auth');
const { realtimeHub } = require('../utils/realtimeHub');
const { emitToUser } = require('../services/callSocketService');
const { sendNewGroupPush, sendGroupMessagePush } = require('../services/pushNotificationService');

const router = express.Router();

function isMohitAdmin(user) {
  const name = String(user?.fullName || user?.full_name || '').trim().toLowerCase();
  const un = String(user?.username || '').trim().toLowerCase();
  return name.includes('mohit goyal') || un === 'supervisor27';
}

function formatReadableDate(dateStr) {
  const s = String(dateStr || '').trim();
  if (!s) return '';
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function formatCommittedPeriod(stage) {
  const start = formatReadableDate(stage.startDate);
  const target = formatReadableDate(stage.targetDate);
  const days = String(stage.days || '').trim();
  const daysLabel = days ? `${days} ${days === '1' ? 'Day' : 'Days'}` : '';
  const dept = String(stage.department || '').toLowerCase();
  const isHandoverDept = /stitch|overlock|ovelock|emb|print|kaj|pack|press/.test(dept);

  if (start && target) {
    if (isHandoverDept) {
      return `Handover: ${start} → Target: ${target}${daysLabel ? ` (${daysLabel})` : ''}`;
    }
    return `${start} to ${target}${daysLabel ? ` (${daysLabel})` : ''}`;
  }
  if (daysLabel) {
    return daysLabel;
  }
  return 'Not defined';
}

function buildTimelineMessage(group) {
  const isDirectStitching =
    String(group.jobOrder?.['Direct Stitching'] || '').trim().toLowerCase() === 'yes';
  const stageLines = (group.allStages || []).map((s, idx) => {
    const period = formatCommittedPeriod(s);
    const stageStatus =
      isDirectStitching && /emb|print/i.test(String(s.department || ''))
        ? 'N/A (Direct Stitching)'
        : s.status || 'Pending';
    return `${idx + 1}. *${s.department}* — ${s.responsiblePerson || 'TBD'}\n   Committed Time: ${period} | Status: ${stageStatus}`;
  });

  return [
    `*${group.groupTitle}*`,
    `Lot Type: ${group.lotType || 'Standard'}`,
    `Follow-up: ${[group.primaryFollowUp, group.supportFollowUp].filter(Boolean).join(' & ') || '-'}`,
    `Approval: ${group.approvalBy || '-'} (${group.approvalStatus || 'Pending'})`,
    '',
    `*DEFINED TIMELINE & COMMITTED PERIODS:*`,
    ...(stageLines.length > 0 ? stageLines : ['No stages defined']),
  ].join('\n');
}

function buildJobOrderMessage(group) {
  const assignedStageLines = (group.allStages || [])
    .filter((s) => s && s.department && String(s.responsiblePerson || '').trim())
    .map(
      (s) =>
        `• *${s.department}* (${s.responsiblePerson}) — Committed: ${formatCommittedPeriod(s)}`
    );

  const jo = group.jobOrder || {};
  const extraOrderLines = [];
  const skipKeys = new Set([
    'Job Order No',
    'Lot Number',
    'Party Name',
    'Brand',
    'Garment Type',
    'Fabric',
    'Remarks',
    'Image URL',
    '__dateISO',
    '__sheetRow',
  ]);

  if (jo && typeof jo === 'object') {
    if (jo['Priority']) extraOrderLines.push(`Priority: *${jo['Priority']}*`);
    if (jo['Date']) extraOrderLines.push(`Order Date: ${formatReadableDate(jo['Date'])}`);
    if (jo['Quantity']) {
      extraOrderLines.push(`Quantity: ${jo['Quantity']} ${jo['Unit'] || ''}`.trim());
    }
    if (jo['Style']) extraOrderLines.push(`Style: ${jo['Style']}`);
    if (jo['Shade']) {
      extraOrderLines.push(`Shade: ${String(jo['Shade']).replace(/\s*,\s*/g, ', ')}`);
    }
    if (jo['Size']) {
      extraOrderLines.push(`Size: ${String(jo['Size']).replace(/\s*,\s*/g, ', ')}`);
    }
    if (jo['Section'] || jo['Season']) {
      extraOrderLines.push(
        `Section / Season: ${[jo['Section'], jo['Season']].filter(Boolean).join(' / ')}`
      );
    }
    if (jo['Pattern']) extraOrderLines.push(`Pattern: ${jo['Pattern']}`);
    if (jo['Emb'] && String(jo['Emb']).toUpperCase() !== 'NA') {
      extraOrderLines.push(
        `Embroidery: ${jo['Emb']}${jo['Emb Details'] ? ` (${jo['Emb Details']})` : ''}`
      );
    }
    if (jo['Printing'] && String(jo['Printing']).toUpperCase() !== 'NA') {
      extraOrderLines.push(
        `Printing: ${jo['Printing']}${jo['Printing Details'] ? ` (${jo['Printing Details']})` : ''}`
      );
    }
    if (jo['Submitted By']) extraOrderLines.push(`Submitted By: ${jo['Submitted By']}`);

    for (const [k, v] of Object.entries(jo)) {
      if (
        skipKeys.has(k) ||
        [
          'Priority',
          'Date',
          'Quantity',
          'Unit',
          'Style',
          'Shade',
          'Size',
          'Section',
          'Season',
          'Pattern',
          'Emb',
          'Emb Details',
          'Printing',
          'Printing Details',
          'Submitted By',
          'Direct Stitching',
        ].includes(k)
      ) {
        continue;
      }
      const valStr = String(v ?? '').trim();
      if (valStr && valStr.toUpperCase() !== 'NA') {
        extraOrderLines.push(`${k}: ${valStr}`);
      }
    }
  }

  const accLines = (group.accessories || [])
    .filter((a) => a && String(a.name || '').trim() !== '')
    .map((a) => {
      const qty = a.qtySpec ? ` x${a.qtySpec}` : '';
      const note = a.notes ? ` (${a.notes.trim()})` : '';
      const sup = a.supervisor ? ` — ${a.supervisor}` : '';
      return `• ${a.name}${qty}${note}${sup}`;
    });

  const totalDaysFormatted = group.totalPlannedDays
    ? `${Number(group.totalPlannedDays)} ${Number(group.totalPlannedDays) === 1 ? 'Day' : 'Days'}`
    : '';

  return [
    ...(group.imageUrl ? [`[PHOTO:${group.imageUrl}]`] : []),
    `*JOB ORDER: ${group.jobOrderNo || 'N/A'}*`,
    `Lot Number: ${group.lotNumber}`,
    `Party: ${group.partyName || '-'}`,
    `Brand: ${group.brand || '-'}`,
    `Garment: ${group.garmentType || '-'}`,
    ...(group.fabric ? [`Fabric: ${group.fabric}`] : []),
    ...extraOrderLines,
    ...(totalDaysFormatted ? [`Total Planned Days: ${totalDaysFormatted}`] : []),
    ...(accLines.length > 0 ? ['', `*Accessories:*`, ...accLines] : []),
    '',
    `*Assigned Departments:*`,
    ...(assignedStageLines.length > 0 ? assignedStageLines : ['• Supervision / Follow-up']),
    ...(group.remarks ? ['', `Remarks: ${group.remarks}`] : []),
  ].join('\n');
}

function toDateOnly(val) {
  if (!val) return null;
  const d = val instanceof Date ? new Date(val.getTime()) : new Date(String(val));
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

function buildCuttingTimelineAnalysis(group, matrix) {
  const savedDateObj = toDateOnly(matrix.savedAt);
  const savedLabel = savedDateObj
    ? savedDateObj.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : 'N/A';

  const cuttingStage = (group.allStages || []).find((s) =>
    String(s.department || '').toLowerCase().includes('cutting')
  );
  const targetStr = cuttingStage ? String(cuttingStage.targetDate || '').trim() : '';
  const targetDateObj = targetStr ? toDateOnly(`${targetStr}T00:00:00Z`) : null;
  const targetLabel = targetDateObj
    ? targetDateObj.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : '';

  if (!savedDateObj) {
    return {
      status: 'unknown',
      savedLabel,
      targetLabel,
      message: 'Cutting matrix save ho gayi hai, lekin saved date available nahi hai.',
    };
  }

  if (!targetDateObj) {
    return {
      status: 'unknown',
      savedLabel,
      targetLabel,
      message: `Cutting ${savedLabel} ko complete ho gayi hai. Timeline mein expected target date set nahi hai.`,
    };
  }

  const diffDays = Math.round((savedDateObj.getTime() - targetDateObj.getTime()) / 86400000);
  if (diffDays < 0) {
    const earlyDays = Math.abs(diffDays);
    return {
      status: 'early',
      savedLabel,
      targetLabel,
      message: `Shabaash! Cutting expected time se ${earlyDays} ${earlyDays === 1 ? 'din' : 'din'} pehle complete ho gayi hai (Target: ${targetLabel}, Saved: ${savedLabel}).`,
    };
  }
  if (diffDays === 0) {
    return {
      status: 'on_time',
      savedLabel,
      targetLabel,
      message: `Cutting bilkul time par complete ho gayi hai (Target: ${targetLabel}, Saved: ${savedLabel}).`,
    };
  }
  return {
    status: 'late',
    savedLabel,
    targetLabel,
    message: `Attention: Cutting expected time (${targetLabel}) se ${diffDays} ${diffDays === 1 ? 'din' : 'din'} late complete hui hai (Saved: ${savedLabel}).`,
  };
}

function buildCuttingMatrixMessage(group, matrix) {
  const sizes =
    matrix.sizes.length > 0
      ? matrix.sizes
      : Array.from(
          new Set(
            matrix.breakdown.flatMap((row) =>
              row && row.sizes && typeof row.sizes === 'object' ? Object.keys(row.sizes) : []
            )
          )
        );

  const timelineAnalysis = buildCuttingTimelineAnalysis(group, matrix);

  const payload = {
    lotNumber: matrix.lotNumber,
    cuttingTable: matrix.cuttingTable,
    fabric: matrix.fabric,
    style: matrix.style,
    garmentType: matrix.garmentType,
    totalPcs: matrix.totalPcs,
    sizes,
    timelineAnalysis,
    rows: matrix.breakdown.map((r) => ({
      color: r.color || '-',
      cuttingTable: r.cuttingTable || matrix.cuttingTable || '-',
      sizes: r.sizes || {},
      totalPcs: Number(r.totalPcs) || 0,
    })),
  };

  return `*CUTTING COMPLETED — LOT ${matrix.lotNumber}*\n[CUTTING_MATRIX:${JSON.stringify(payload)}]`;
}

async function ensureCuttingMatrixMessage(dbPool, conversationId, group, matrix) {
  if (!matrix) return false;
  const marker = `CUTTING COMPLETED — LOT ${matrix.lotNumber}`;
  const msg = buildCuttingMatrixMessage(group, matrix);

  const [existing] = await dbPool.query(
    `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
    [conversationId, `%${marker}%`]
  );
  if (existing.length > 0) {
    if (existing[0].content !== msg) {
      await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
    }
    return false;
  }

  await dbPool.query(
    `INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', ?)`,
    [conversationId, msg]
  );
  await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [conversationId]);
  return true;
}

async function ensureGroupConversation(dbPool, user, group) {
  // One shared group conversation per lot_number so all members can chat together.
  const [existing] = await dbPool.query(
    `SELECT id, group_approval_status FROM conversations WHERE lot_number = ? AND group_type = 'lot_group' ORDER BY id ASC LIMIT 1`,
    [group.lotNumber]
  );

  if (existing.length > 0) {
    const conversationId = existing[0].id;
    const groupApprovalStatus = existing[0].group_approval_status || 'approved';
    const newTimelineMsg = buildTimelineMessage(group);
    const newJobOrderMsg = buildJobOrderMessage(group);
    let hasUpdate = false;

    const [msgs] = await dbPool.query(
      "SELECT id, content FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id ASC LIMIT 2",
      [conversationId]
    );
    if (msgs.length >= 2) {
      if (msgs[0].content !== newTimelineMsg) {
        await dbPool.query('UPDATE messages SET content = ? WHERE id = ?', [
          newTimelineMsg,
          msgs[0].id,
        ]);
        hasUpdate = true;
      }
      if (msgs[1].content !== newJobOrderMsg) {
        await dbPool.query('UPDATE messages SET content = ? WHERE id = ?', [
          newJobOrderMsg,
          msgs[1].id,
        ]);
        hasUpdate = true;
      }
    }
    if (hasUpdate) {
      await dbPool.query('UPDATE conversations SET updated_at = NOW() WHERE id = ?', [
        conversationId,
      ]);
    }
    return { conversationId, isNew: false, hasUpdate, groupApprovalStatus };
  }

  const [created] = await dbPool.query(
    `INSERT INTO conversations (user_id, title, lot_number, group_type, group_approval_status) VALUES (NULL, ?, ?, 'lot_group', 'pending_approval')`,
    [group.groupTitle, group.lotNumber]
  );
  const conversationId = created.insertId;

  const timelineMsg = buildTimelineMessage(group);
  const jobOrderMsg = buildJobOrderMessage(group);

  await dbPool.query(
    `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
     VALUES (?, NULL, 'Ambulance Lot Timeline', 'assistant', ?),
            (?, NULL, 'Ambulance Lot Timeline', 'assistant', ?)`,
    [conversationId, timelineMsg, conversationId, jobOrderMsg]
  );

  return { conversationId, isNew: true, hasUpdate: false, groupApprovalStatus: 'pending_approval' };
}

function buildPurchaseOrderMessage(lotNumber, po) {
  const payload = {
    lotNumber,
    poNumber: po.poNumber,
    vendorName: po.vendorName,
    date: po.date,
    deliveryDate: po.deliveryDate,
    status: po.status,
    cancellationReason: po.cancellationReason,
    preparedBy: po.preparedBy,
    approvedBy: po.approvedBy,
    remarks: po.remarks,
    gateScanned: po.gateScanned,
    gateScannedAt: po.gateScannedAt,
    materialScanned: po.materialScanned,
    materialScannedAt: po.materialScannedAt,
    storeScanned: po.storeScanned,
    storeScannedAt: po.storeScannedAt,
    supervisorScan: po.supervisorScan,
    supervisorScanAt: po.supervisorScanAt,
    scannerStage: po.scannerStage,
    scannerNote: po.scannerNote,
    items: po.items,
  };
  return `*PURCHASE ORDER — ${po.poNumber} (LOT ${lotNumber})*\n[PURCHASE_ORDER:${JSON.stringify(payload)}]`;
}

async function ensurePurchaseOrderMessages(dbPool, conversationId, lotNumber, poList) {
  if (!poList || poList.length === 0) return false;
  let changed = false;

  for (const po of poList) {
    const marker = `PURCHASE ORDER — ${po.poNumber} (LOT ${lotNumber})`;
    const msg = buildPurchaseOrderMessage(lotNumber, po);

    const [existing] = await dbPool.query(
      `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
      [conversationId, `%${marker}%`]
    );

    if (existing.length === 0) {
      const [inserted] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'Purchase & Store', 'assistant', ?)`,
        [conversationId, msg]
      );
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [rows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (rows[0]) {
        realtimeHub.emitNewMessage(conversationId, rows[0]);
      }
      changed = true;
    } else if (existing[0].content !== msg) {
      await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [updatedRows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [existing[0].id]
      );
      if (updatedRows[0]) {
        realtimeHub.emitMessageUpdated(conversationId, updatedRows[0]);
      }

      const isCancelled = /cancel/i.test(String(po.status || ''));
      if (isCancelled) {
        const cancelMarker = `PO CANCELLED — ${po.poNumber} (LOT ${lotNumber})`;
        const [alreadyCancelMsg] = await dbPool.query(
          `SELECT id FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
          [conversationId, `%${cancelMarker}%`]
        );
        if (alreadyCancelMsg.length === 0) {
          const cancelLines = [
            `❌ *${cancelMarker}*`,
            po.vendorName ? `Vendor: ${po.vendorName}` : '',
            `Status: *${po.status}*`,
            po.cancellationReason ? `Reason: ${po.cancellationReason}` : '',
          ].filter(Boolean);
          const [insCancel] = await dbPool.query(
            `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
             VALUES (?, NULL, 'Purchase & Store', 'assistant', ?)`,
            [conversationId, cancelLines.join('\n')]
          );
          const [cancelRows] = await dbPool.query(
            'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
            [insCancel.insertId]
          );
          if (cancelRows[0]) {
            realtimeHub.emitNewMessage(conversationId, cancelRows[0]);
          }
        }
      }

      realtimeHub.emitLotNotification(conversationId, {
        lotNumber,
        reason: isCancelled
          ? `PO Cancelled: ${po.poNumber}`
          : `PO Updated: ${po.poNumber} (${po.status || 'Updated'})`,
        eventType: 'po-updated',
      });
      changed = true;
    }
  }

  return changed;
}

function buildStitchingStatusMessage(lotNumber, header) {
  const payload = {
    lotNumber,
    dateOfIssue: header.dateOfIssue ? formatReadableDate(header.dateOfIssue) : '',
    supervisor: header.supervisor,
    wipStatus: header.wipStatus,
    completedStatus: header.completedStatus,
    cuttingQty: header.cuttingQty,
    stitchingIssueQty: header.stitchingIssueQty,
    directStitching: header.directStitching,
    manpower: header.manpower,
  };
  return `*STITCHING & WIP — LOT ${lotNumber}*\n[STITCHING_STATUS:${JSON.stringify(payload)}]`;
}

async function ensureStitchingStatusMessage(dbPool, conversationId, lotNumber, header) {
  if (!header) return false;
  const hasRelevantData = Boolean(
    header.dateOfIssue ||
      header.supervisor ||
      header.wipStatus ||
      header.completedStatus ||
      header.stitchingIssueQty > 0
  );
  if (!hasRelevantData) return false;

  const marker = `STITCHING & WIP — LOT ${lotNumber}`;
  const msg = buildStitchingStatusMessage(lotNumber, header);

  const [existing] = await dbPool.query(
    `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
    [conversationId, `%${marker}%`]
  );

  let changed = false;

  if (existing.length === 0) {
    const [inserted] = await dbPool.query(
      `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
       VALUES (?, NULL, 'Stitching & WIP', 'assistant', ?)`,
      [conversationId, msg]
    );
    await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
      conversationId,
    ]);
    const [rows] = await dbPool.query(
      'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
      [inserted.insertId]
    );
    if (rows[0]) {
      realtimeHub.emitNewMessage(conversationId, rows[0]);
    }
    changed = true;
  } else if (existing[0].content !== msg) {
    await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
    await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
      conversationId,
    ]);
    const [updatedRows] = await dbPool.query(
      'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
      [existing[0].id]
    );
    if (updatedRows[0]) {
      realtimeHub.emitMessageUpdated(conversationId, updatedRows[0]);
    }
    realtimeHub.emitLotNotification(conversationId, {
      lotNumber,
      reason: `Stitching WIP Updated${header.wipStatus ? `: ${header.wipStatus}` : ''}`,
      eventType: 'stitching-updated',
    });
    changed = true;
  }

  if (header.dateOfIssue && header.supervisor) {
    const handoverMarker = `STITCHING HANDOVER — LOT ${lotNumber}`;
    const [alreadyHandover] = await dbPool.query(
      `SELECT id FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
      [conversationId, `%${handoverMarker}%`]
    );
    if (alreadyHandover.length === 0) {
      const issueDateLabel = formatReadableDate(header.dateOfIssue) || header.dateOfIssue;
      const qtyVal = header.stitchingIssueQty > 0 ? header.stitchingIssueQty : header.cuttingQty;
      const handoverLines = [
        `🧵 *${handoverMarker}*`,
        `━━━━━━━━━━━━━━━━━━`,
        `• Handover To: *${header.supervisor}*`,
        `• Issue Date: *${issueDateLabel}*`,
        qtyVal > 0 ? `• Quantity: *${qtyVal} PCS*` : '',
        `• Status: *Issued to Stitching*`,
      ].filter(Boolean);

      const [insHandover] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'Stitching & WIP', 'assistant', ?)`,
        [conversationId, handoverLines.join('\n')]
      );
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [hRows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [insHandover.insertId]
      );
      if (hRows[0]) {
        realtimeHub.emitNewMessage(conversationId, hRows[0]);
      }
      realtimeHub.emitLotNotification(conversationId, {
        lotNumber,
        reason: `Lot Handover to ${header.supervisor} (${issueDateLabel})`,
        eventType: 'stitching-updated',
      });
      changed = true;
    }
  }

  return changed;
}

function buildGroupTimelineSummary(
  group,
  user,
  matrix,
  header,
  stageOverrides = new Map(),
  overlockByLot = new Map(),
  kajbuttonByLot = new Map()
) {
  const todayUtc = toDateOnly(new Date());
  const userFull = String(user.fullName || '').trim().toLowerCase();
  const userHandle = String(user.username || '').trim().toLowerCase();

  let hasLate = false;
  let hasOnTimeDone = false;
  let hasOverdue = false;

  const stages = (group.allStages || []).map((s) => {
    const dept = String(s.department || '').trim();
    const override = stageOverrides.get(`${group.lotNumber}::${dept.toLowerCase()}`);
    const person = String(s.responsiblePerson || '').trim();
    const status = override?.status || String(s.status || 'Pending').trim();
    const startLabel = formatReadableDate(s.startDate);
    const targetLabel = formatReadableDate(s.targetDate);
    const days = String(s.days || '').trim();
    const period = formatCommittedPeriod(s);
    const isMine =
      person !== '' && (person.toLowerCase() === userFull || person.toLowerCase() === userHandle);

    let timelineState = 'not_defined';
    let note = 'Target date not set';

    const targetObj = s.targetDate ? toDateOnly(`${String(s.targetDate).trim()}T00:00:00Z`) : null;

    if (override && String(override.status).toLowerCase() === 'completed') {
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = `Marked done by ${override.updatedBy}`;
    } else if (override && String(override.status).toLowerCase() === 'delayed') {
      timelineState = 'overdue';
      hasOverdue = true;
      note = override.delayReason
        ? `Delayed: ${override.delayReason}`
        : `Marked delayed by ${override.updatedBy}`;
    } else if (dept.toLowerCase().includes('cutting') && matrix) {
      const analysis = buildCuttingTimelineAnalysis(group, matrix);
      if (analysis.status === 'early' || analysis.status === 'on_time') {
        timelineState = 'done_on_time';
        hasOnTimeDone = true;
        note = `Done inside timeline (${analysis.savedLabel})`;
      } else if (analysis.status === 'late') {
        timelineState = 'done_late';
        hasLate = true;
        note = `Completed late (${analysis.savedLabel} vs ${analysis.targetLabel})`;
      } else {
        timelineState = 'done_on_time';
        hasOnTimeDone = true;
        note = `Cutting done (${analysis.savedLabel})`;
      }
    } else if (dept.toLowerCase().includes('stitching') && header && header.completedStatus) {
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = `Completed (${header.completedStatus})`;
    } else if (dept.toLowerCase().includes('stitching') && header && header.wipStatus) {
      timelineState = 'on_track';
      note = `WIP: ${header.wipStatus}`;
    } else if (
      String(header?.directStitching || '').trim().toLowerCase() === 'yes' &&
      /emb|print/i.test(dept)
    ) {
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = 'Direct Stitching (No Emb/Print)';
    } else if (
      /emb/i.test(dept) &&
      header?.challans?.some((c) => /emb/i.test(c.department) && (c.embCompleted || c.completed))
    ) {
      const embCh = header.challans.find(
        (c) => /emb/i.test(c.department) && (c.embCompleted || c.completed)
      );
      const doneDate = embCh?.embUpdatedAt || embCh?.receivedDate || '';
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = `Embroidery Completed${doneDate ? ` (${formatReadableDate(doneDate.slice(0, 10))})` : ''}`;
    } else if (
      /print/i.test(dept) &&
      header?.challans?.some((c) => /print/i.test(c.department) && (c.printCompleted || c.completed))
    ) {
      const prCh = header.challans.find(
        (c) => /print/i.test(c.department) && (c.printCompleted || c.completed)
      );
      const doneDate = prCh?.printUpdatedAt || prCh?.receivedDate || '';
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = `Printing Completed${doneDate ? ` (${formatReadableDate(doneDate.slice(0, 10))})` : ''}`;
    } else if (/overlock|ovelock/i.test(dept) && overlockByLot.get(group.lotNumber)?.isCompleted) {
      const ov = overlockByLot.get(group.lotNumber);
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = `Overlock Complete${ov.date ? ` (${formatReadableDate(ov.date)})` : ''}`;
    } else if (/overlock|ovelock/i.test(dept) && overlockByLot.get(group.lotNumber)?.isWip) {
      timelineState = 'on_track';
      note = 'Overlock WIP';
    } else if (/kaj/i.test(dept) && kajbuttonByLot.get(group.lotNumber)?.isCompleted) {
      const kb = kajbuttonByLot.get(group.lotNumber);
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = `KajButton Complete${kb.date ? ` (${formatReadableDate(kb.date)})` : ''}`;
    } else if (/kaj/i.test(dept) && kajbuttonByLot.get(group.lotNumber)?.isWip) {
      timelineState = 'on_track';
      note = 'KajButton WIP';
    } else if (status.toLowerCase().includes('complet')) {
      timelineState = 'done_on_time';
      hasOnTimeDone = true;
      note = 'Completed';
    } else if (targetObj && todayUtc) {
      const diffDays = Math.round((targetObj.getTime() - todayUtc.getTime()) / 86400000);
      if (diffDays < 0) {
        timelineState = 'overdue';
        hasOverdue = true;
        note = `Overdue by ${Math.abs(diffDays)}d`;
      } else if (diffDays === 0) {
        timelineState = 'on_track';
        note = 'Due today';
      } else {
        timelineState = 'on_track';
        note = `${diffDays}d left`;
      }
    }

    return {
      department: dept,
      responsiblePerson: person || 'TBD',
      status,
      startLabel,
      targetLabel,
      days,
      period,
      isMine,
      timelineState,
      note,
    };
  });

  const overallStatus =
    hasLate || hasOverdue
      ? 'delayed'
      : hasOnTimeDone
        ? 'inside_timeline'
        : stages.some((s) => s.timelineState === 'on_track')
          ? 'on_track'
          : 'not_defined';

  const myStage = stages.find((s) => s.isMine) || stages[0] || null;
  const headline = hasLate || hasOverdue
    ? 'Delay / Overdue in Timeline'
    : hasOnTimeDone
      ? 'Completed Inside Timeline'
      : myStage && myStage.targetLabel
        ? `On Track • Target ${myStage.targetLabel}`
        : 'Timeline Active';

  const isDispatched = stages.some(
    (s) =>
      (/packing|dispatch/i.test(s.department) &&
        (s.timelineState === 'done_on_time' || s.timelineState === 'done_late'))
  );

  return {
    overallStatus,
    headline,
    myStage,
    isDispatched,
    stages,
  };
}

const userGroupsCache = new Map();

async function getFastInitialUserGroups(dbPool, user) {
  const groups = await getMyTimelineGroups(user);
  const lotNumbers = groups.map((g) => g.lotNumber);
  const [cuttingByLot, headerByLot, fabricJobOrderByLot, okData, stageOverrides] = await Promise.all([
    getCuttingMatrixByLotNumbers(lotNumbers).catch(() => new Map()),
    getCuttingHeadersByLotNumbers(lotNumbers).catch(() => new Map()),
    getJobOrdersByLotNumbers(lotNumbers).catch(() => new Map()),
    getOverlockKajButtonByLotNumbers(lotNumbers).catch(() => ({
      overlock: new Map(),
      kajbutton: new Map(),
    })),
    getLotStageOverrides(dbPool, lotNumbers),
  ]);

  const enriched = await Promise.all(
    groups.map(async (group) => {
      const { conversationId, isNew, hasUpdate, groupApprovalStatus } = await ensureGroupConversation(
        dbPool,
        user,
        group
      );
      if (groupApprovalStatus === 'pending_approval' && !isMohitAdmin(user)) {
        return null;
      }
      const matrix = cuttingByLot.get(group.lotNumber);
      const header = headerByLot.get(group.lotNumber);
      const fabricJo = fabricJobOrderByLot.get(group.lotNumber);
      const effectiveDirectStitching =
        fabricJo?.directStitching || header?.directStitching || '';
      const effectiveHeader = header
        ? { ...header, directStitching: effectiveDirectStitching }
        : effectiveDirectStitching
          ? { directStitching: effectiveDirectStitching }
          : null;
      return {
        ...group,
        conversationId,
        isNew,
        hasUpdate,
        groupApprovalStatus,
        cuttingDone: Boolean(matrix),
        hasNewCutting: false,
        hasNewPo: false,
        hasNewStitching: false,
        timelineSummary: buildGroupTimelineSummary(
          group,
          user,
          matrix,
          effectiveHeader,
          stageOverrides,
          okData.overlock,
          okData.kajbutton
        ),
      };
    })
  );
  userGroupsCache.set(user.id, { groups: enriched, ts: Date.now() });
  return enriched.filter(Boolean);
}

function buildZipDoriIssueMessage(lotNumber, issue) {
  const payload = {
    lotNumber,
    slipNo: issue.slipNo,
    poType: issue.poType,
    poNumber: issue.poNumber,
    receiverName: issue.receiverName,
    department: issue.department,
    issuedBy: issue.issuedBy,
    issueDate: issue.issueDate ? formatReadableDate(issue.issueDate) : '',
    piecesIssued: issue.piecesIssued,
    totalPoPieces: issue.totalPoPieces,
    placementsSummary: issue.placementsSummary,
    garmentType: issue.garmentType,
    style: issue.style,
    fabric: issue.fabric,
    supplierName: issue.supplierName,
    remarks: issue.remarks,
  };
  return `*ZIP/DORI ISSUE — ${issue.slipNo} (LOT ${lotNumber})*\n[ZIP_DORI_ISSUE:${JSON.stringify(payload)}]`;
}

async function ensureZipDoriIssueMessages(dbPool, conversationId, lotNumber, issues) {
  if (!issues || issues.length === 0) return false;
  let changed = false;

  for (const issue of issues) {
    const marker = `ZIP/DORI ISSUE — ${issue.slipNo} (LOT ${lotNumber})`;
    const msg = buildZipDoriIssueMessage(lotNumber, issue);

    const [existing] = await dbPool.query(
      `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
      [conversationId, `%${marker}%`]
    );

    if (existing.length === 0) {
      const [inserted] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'Zip & Dori Issue', 'assistant', ?)`,
        [conversationId, msg]
      );
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [rows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (rows[0]) {
        realtimeHub.emitNewMessage(conversationId, rows[0]);
      }
      changed = true;
    } else if (existing[0].content !== msg) {
      await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [updatedRows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [existing[0].id]
      );
      if (updatedRows[0]) {
        realtimeHub.emitMessageUpdated(conversationId, updatedRows[0]);
      }
      realtimeHub.emitLotNotification(conversationId, {
        lotNumber,
        reason: `${issue.poType} Issued to ${issue.receiverName || 'Receiver'} (${issue.slipNo})`,
        eventType: 'zip-dori-issue',
      });
      changed = true;
    }
  }

  return changed;
}

function buildChallanMessage(lotNumber, challan) {
  const payload = {
    lotNumber,
    number: challan.number,
    department: challan.department,
    stageLabel: challan.stageLabel,
    date: challan.date,
    by: challan.by,
    completeLot: challan.completeLot,
    totalQty: challan.totalQty,
    items: challan.items,
  };
  return `*CHALLAN — ${challan.number} (LOT ${lotNumber})*\n[CHALLAN_INFO:${JSON.stringify(payload)}]`;
}

async function ensureChallanMessages(dbPool, conversationId, lotNumber, challans) {
  if (!challans || challans.length === 0) return false;
  let changed = false;

  for (const ch of challans) {
    const marker = `CHALLAN — ${ch.number} (LOT ${lotNumber})`;
    const msg = buildChallanMessage(lotNumber, ch);

    const [existing] = await dbPool.query(
      `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
      [conversationId, `%${marker}%`]
    );

    if (existing.length === 0) {
      const [inserted] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'Challan & Job Work', 'assistant', ?)`,
        [conversationId, msg]
      );
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [rows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (rows[0]) {
        realtimeHub.emitNewMessage(conversationId, rows[0]);
      }
      changed = true;
    } else if (existing[0].content !== msg) {
      await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [updatedRows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [existing[0].id]
      );
      if (updatedRows[0]) {
        realtimeHub.emitMessageUpdated(conversationId, updatedRows[0]);
      }
      realtimeHub.emitLotNotification(conversationId, {
        lotNumber,
        reason: `${ch.department} Challan Updated (${ch.number})`,
        eventType: 'challan-updated',
      });
      changed = true;
    }

    const isProcessDone = Boolean(
      ch.completed || ch.embCompleted || ch.printCompleted || ch.completeLot
    );
    if (isProcessDone) {
      const doneMarker = `${String(ch.department || 'PROCESS').toUpperCase()} DONE — ${ch.number} (LOT ${lotNumber})`;
      const [alreadyDone] = await dbPool.query(
        `SELECT id FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
        [conversationId, `%${doneMarker}%`]
      );
      if (alreadyDone.length === 0) {
        const rawDoneAt = ch.embUpdatedAt || ch.printUpdatedAt || ch.receivedDate || ch.date || '';
        const doneDateLabel = rawDoneAt
          ? formatReadableDate(String(rawDoneAt).slice(0, 10)) || String(rawDoneAt)
          : formatReadableDate(new Date().toISOString().slice(0, 10));
        const doneLines = [
          `✅ *${doneMarker}*`,
          `━━━━━━━━━━━━━━━━━━`,
          `• Process: *${ch.department}*`,
          `• Status: *Completed*`,
          ch.totalQty ? `• Quantity: *${ch.totalQty} PCS*` : '',
          ch.by ? `• Handled By: *${ch.by}*` : '',
          doneDateLabel ? `• Completed On: *${doneDateLabel}*` : '',
          `• Next Step: *Ready for Stitching Issue*`,
        ].filter(Boolean);

        const [insDone] = await dbPool.query(
          `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
           VALUES (?, NULL, 'Challan & Job Work', 'assistant', ?)`,
          [conversationId, doneLines.join('\n')]
        );
        await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
          conversationId,
        ]);
        const [doneRows] = await dbPool.query(
          'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
          [insDone.insertId]
        );
        if (doneRows[0]) {
          realtimeHub.emitNewMessage(conversationId, doneRows[0]);
        }
        realtimeHub.emitLotNotification(conversationId, {
          lotNumber,
          reason: `${ch.department} is Done (${ch.number})`,
          eventType: 'challan-updated',
        });
        changed = true;
      }
    }
  }

  return changed;
}

function buildRgpMessage(lotNumber, rgp) {
  const payload = {
    lotNumber,
    rgpNo: rgp.rgpNo,
    date: rgp.date ? formatReadableDate(rgp.date) : '',
    vendor: rgp.vendor,
    rgpType: rgp.rgpType,
    department: rgp.department,
    purpose: rgp.purpose,
    expectedReturnDate: rgp.expectedReturnDate ? formatReadableDate(rgp.expectedReturnDate) : '',
    vehicleNo: rgp.vehicleNo,
    preparedBy: rgp.preparedBy,
    authorizedBy: rgp.authorizedBy,
    remarks: rgp.remarks,
    status: rgp.status,
    cancellationReason: rgp.cancellationReason,
    supervisor: rgp.supervisor,
    materialOutScanned: rgp.materialOutScanned,
    materialOutScannedAt: rgp.materialOutScannedAt,
    materialReturnScanned: rgp.materialReturnScanned,
    materialReturnScannedAt: rgp.materialReturnScannedAt,
    gateEntryScanned: rgp.gateEntryScanned,
    gateEntryScannedAt: rgp.gateEntryScannedAt,
    entries: rgp.entries,
  };
  return `*RGP — ${rgp.rgpNo} (LOT ${lotNumber})*\n[RGP_INFO:${JSON.stringify(payload)}]`;
}

async function ensureRgpMessages(dbPool, conversationId, lotNumber, rgpList) {
  if (!rgpList || rgpList.length === 0) return false;
  let changed = false;

  for (const rgp of rgpList) {
    const marker = `RGP — ${rgp.rgpNo} (LOT ${lotNumber})`;
    const msg = buildRgpMessage(lotNumber, rgp);

    const [existing] = await dbPool.query(
      `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
      [conversationId, `%${marker}%`]
    );

    if (existing.length === 0) {
      const [inserted] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'RGP & Gate Pass', 'assistant', ?)`,
        [conversationId, msg]
      );
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [rows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (rows[0]) {
        realtimeHub.emitNewMessage(conversationId, rows[0]);
      }
      changed = true;
    } else if (existing[0].content !== msg) {
      await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [updatedRows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [existing[0].id]
      );
      if (updatedRows[0]) {
        realtimeHub.emitMessageUpdated(conversationId, updatedRows[0]);
      }

      const isCancelled = /cancel/i.test(String(rgp.status || ''));
      if (isCancelled) {
        const cancelMarker = `RGP CANCELLED — ${rgp.rgpNo} (LOT ${lotNumber})`;
        const [alreadyCancelMsg] = await dbPool.query(
          `SELECT id FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
          [conversationId, `%${cancelMarker}%`]
        );
        if (alreadyCancelMsg.length === 0) {
          const cancelLines = [
            `❌ *${cancelMarker}*`,
            rgp.vendor ? `Vendor: ${rgp.vendor}` : '',
            `Status: *${rgp.status}*`,
            rgp.cancellationReason ? `Reason: ${rgp.cancellationReason}` : '',
          ].filter(Boolean);
          const [insCancel] = await dbPool.query(
            `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
             VALUES (?, NULL, 'RGP & Gate Pass', 'assistant', ?)`,
            [conversationId, cancelLines.join('\n')]
          );
          const [cancelRows] = await dbPool.query(
            'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
            [insCancel.insertId]
          );
          if (cancelRows[0]) {
            realtimeHub.emitNewMessage(conversationId, cancelRows[0]);
          }
        }
      }

      realtimeHub.emitLotNotification(conversationId, {
        lotNumber,
        reason: isCancelled
          ? `RGP Cancelled: ${rgp.rgpNo}`
          : `RGP Updated: ${rgp.rgpNo} (${rgp.status || 'Updated'})`,
        eventType: 'rgp-updated',
      });
      changed = true;
    }
  }

  return changed;
}

async function getLotStageOverrides(dbPool, lotNumbers) {
  const map = new Map();
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  if (cleanLots.length === 0) return map;

  const placeholders = cleanLots.map(() => '?').join(', ');
  try {
    const [rows] = await dbPool.query(
      `SELECT lot_number, department, status, delay_reason, updated_by, updated_at
       FROM lot_stage_updates
       WHERE lot_number IN (${placeholders})`,
      cleanLots
    );
    for (const r of rows) {
      map.set(`${String(r.lot_number).trim()}::${String(r.department).trim().toLowerCase()}`, {
        status: r.status,
        delayReason: r.delay_reason || '',
        updatedBy: r.updated_by,
        updatedAt: r.updated_at,
      });
    }
  } catch {
    // Table may not exist on first boot before initializeDatabase
  }
  return map;
}

async function ensureOverdueAlerts(
  dbPool,
  conversationId,
  lotNumber,
  group,
  rgpList,
  stageOverrides,
  header
) {
  const todayUtc = toDateOnly(new Date());
  if (!todayUtc) return false;
  const todayKey = todayUtc.toISOString().slice(0, 10);
  const isDirectStitching = String(header?.directStitching || '').trim().toLowerCase() === 'yes';

  const overdueStages = [];
  for (const s of group.allStages || []) {
    const dept = String(s.department || '').trim();
    if (!dept || dept.toLowerCase().includes('ready to dispatch')) continue;
    if (isDirectStitching && /emb|print/i.test(dept)) continue;
    const override = stageOverrides.get(`${lotNumber}::${dept.toLowerCase()}`);
    const status = (override?.status || String(s.status || '')).toLowerCase();
    if (status.includes('complet') || status === 'n/a') continue;
    const targetObj = s.targetDate ? toDateOnly(`${String(s.targetDate).trim()}T00:00:00Z`) : null;
    if (targetObj) {
      const diffDays = Math.round((todayUtc.getTime() - targetObj.getTime()) / 86400000);
      if (diffDays > 0) {
        overdueStages.push({
          department: dept,
          person: s.responsiblePerson || 'TBD',
          targetDate: formatReadableDate(s.targetDate),
          daysOverdue: diffDays,
        });
      }
    }
  }

  const overdueRgps = [];
  for (const rgp of rgpList || []) {
    const st = String(rgp.status || '').toLowerCase();
    if (st.includes('cancel') || st.includes('return') || rgp.materialReturnScanned) continue;
    const expObj = rgp.expectedReturnDate
      ? toDateOnly(`${String(rgp.expectedReturnDate).trim()}T00:00:00Z`)
      : null;
    if (expObj) {
      const diffDays = Math.round((todayUtc.getTime() - expObj.getTime()) / 86400000);
      if (diffDays > 0) {
        overdueRgps.push({
          rgpNo: rgp.rgpNo,
          vendor: rgp.vendor,
          rgpType: rgp.rgpType,
          expectedReturnDate: formatReadableDate(rgp.expectedReturnDate),
          daysOverdue: diffDays,
        });
      }
    }
  }

  if (overdueStages.length === 0 && overdueRgps.length === 0) return false;

  const marker = `OVERDUE ALERT — ${todayKey} (LOT ${lotNumber})`;
  const payload = {
    lotNumber,
    date: formatReadableDate(todayKey),
    overdueStages,
    overdueRgps,
  };
  const msg = `*${marker}*\n[OVERDUE_ALERT:${JSON.stringify(payload)}]`;

  const [existing] = await dbPool.query(
    `SELECT id FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
    [conversationId, `%${marker}%`]
  );
  if (existing.length > 0) return false;

  const [inserted] = await dbPool.query(
    `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
     VALUES (?, NULL, 'Timeline Alert', 'assistant', ?)`,
    [conversationId, msg]
  );
  await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [conversationId]);
  const [rows] = await dbPool.query(
    'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
    [inserted.insertId]
  );
  if (rows[0]) {
    realtimeHub.emitNewMessage(conversationId, rows[0]);
  }

  // Escalate 2+ days overdue stages to Admin users via FCM
  const criticalStages = overdueStages.filter((s) => s.daysOverdue >= 2);
  if (criticalStages.length > 0) {
    try {
      const [adminDevices] = await dbPool.query(
        `SELECT d.id, d.platform, d.push_token
         FROM user_devices d
         JOIN users u ON u.id = d.user_id
         WHERE u.role = 'admin' AND d.is_active = 1 AND d.push_token IS NOT NULL`
      );
      if (adminDevices.length > 0) {
        const summary = criticalStages
          .map((s) => `${s.department} (+${s.daysOverdue}d)`)
          .join(', ');
        void sendGroupMessagePush(adminDevices, {
          conversationId,
          lotNumber,
          groupTitle: group.groupTitle || `LOT ${lotNumber}`,
          senderName: 'ADMIN ESCALATION',
          preview: `Delayed 2+ days without update: ${summary}`,
        }).catch(() => {});
      }
    } catch {
      // Ignore escalation push errors
    }
  }
  return true;
}

function parseFlexibleDateUtc(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return toDateOnly(`${s.slice(0, 10)}T00:00:00Z`);
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return toDateOnly(d);
}

async function ensureStitchingIssueDelayAlert(
  dbPool,
  conversationId,
  lotNumber,
  group,
  header,
  stageOverrides,
  matrix = null
) {
  if (!String(group?.lotType || '').toUpperCase().includes('URGENT')) return false;

  // Already issued to stitching -> no alert needed
  if (header?.dateOfIssue || (header?.stitchingIssueQty || 0) > 0) return false;

  const todayUtc = toDateOnly(new Date());
  if (!todayUtc) return false;

  const isDirectStitching =
    String(header?.directStitching || group?.jobOrder?.['Direct Stitching'] || '')
      .trim()
      .toLowerCase() === 'yes';

  let completedLabel = '';
  let latestDone = null;

  if (isDirectStitching) {
    // Direct Stitching: no Emb & Print, goes straight from Cutting -> Stitching
    const cuttingStage = (group.allStages || []).find((s) =>
      /cutting/i.test(String(s.department || ''))
    );
    const cutOverride = cuttingStage
      ? stageOverrides.get(`${lotNumber}::${String(cuttingStage.department).trim().toLowerCase()}`)
      : null;
    latestDone =
      parseFlexibleDateUtc(matrix?.savedAt) ||
      (cutOverride?.status?.toLowerCase().includes('complet')
        ? parseFlexibleDateUtc(cutOverride.updatedAt)
        : null);
    if (!latestDone) return false;
    completedLabel = 'Cutting (Direct Stitching — No Emb/Print)';
  } else {
    const stages = group.allStages || [];
    const embStage = stages.find((s) => /emb/i.test(String(s.department || '')));
    const printStage = stages.find((s) => /print/i.test(String(s.department || '')));
    if (!embStage && !printStage) return false;

    const checkStageDone = (stage, deptKeyword) => {
      if (!stage) return null;
      const dept = String(stage.department || '').trim().toLowerCase();
      const override = stageOverrides.get(`${lotNumber}::${dept}`);
      const st = String(override?.status || stage.status || '').toLowerCase();
      const challanDone = (header?.challans || []).find(
        (c) =>
          c.department.toLowerCase().includes(deptKeyword) &&
          (c.completeLot || c.completed || c.embCompleted || c.printCompleted)
      );
      const isDone = st.includes('complet') || Boolean(challanDone);
      if (!isDone) return null;
      return (
        parseFlexibleDateUtc(
          challanDone?.embUpdatedAt ||
            challanDone?.printUpdatedAt ||
            challanDone?.receivedDate ||
            challanDone?.date
        ) ||
        parseFlexibleDateUtc(override?.updatedAt) ||
        parseFlexibleDateUtc(stage.targetDate) ||
        null
      );
    };

    const embDoneDate = checkStageDone(embStage, 'emb');
    const printDoneDate = checkStageDone(printStage, 'print');
    if (!embDoneDate && !printDoneDate) return false;

    const doneDates = [embDoneDate, printDoneDate].filter(Boolean);
    latestDone = doneDates.reduce((a, b) => (a.getTime() >= b.getTime() ? a : b));
    completedLabel =
      embDoneDate && printDoneDate
        ? 'Embroidery & Printing'
        : embDoneDate
          ? 'Embroidery'
          : 'Printing';
  }

  const diffDays = Math.round((todayUtc.getTime() - latestDone.getTime()) / 86400000);
  if (diffDays <= 1) return false;

  const todayKey = todayUtc.toISOString().slice(0, 10);
  const marker = `STITCHING ISSUE DELAY — ${todayKey} (LOT ${lotNumber})`;
  const [existing] = await dbPool.query(
    `SELECT id FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
    [conversationId, `%${marker}%`]
  );
  if (existing.length > 0) return false;

  const doneLabel = latestDone.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const msg = `[CRITICAL] *${marker}*\n${completedLabel} complete ho chuka hai (${doneLabel}), lekin *${diffDays} days* se material Stitching par issue nahi hua hai. Please issue immediately.`;

  const [inserted] = await dbPool.query(
    `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
     VALUES (?, NULL, 'Timeline Alert', 'assistant', ?)`,
    [conversationId, msg]
  );
  await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [conversationId]);
  const [rows] = await dbPool.query(
    'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
    [inserted.insertId]
  );
  if (rows[0]) {
    realtimeHub.emitNewMessage(conversationId, rows[0]);
  }
  return true;
}

async function ensureOverlockKajButtonMessages(dbPool, conversationId, lotNumber, ov, kb) {
  let changed = false;
  const items = [
    ov ? { kind: 'OVERLOCK', label: 'Overlock', data: ov } : null,
    kb ? { kind: 'KAJBUTTON', label: 'KajButton', data: kb } : null,
  ].filter(Boolean);

  for (const item of items) {
    const d = item.data;
    const statusText = d.isCompleted ? 'Completed' : d.isWip ? 'In WIP' : 'Assigned';
    const marker = `${item.kind} STATUS — LOT ${lotNumber}`;
    const msg = [
      `*${marker}*`,
      `Status: *${statusText}*`,
      d.supervisor ? `Supervisor: ${d.supervisor}` : '',
      d.date ? `Date: ${formatReadableDate(d.date)}` : '',
      d.totalPcs ? `Total Pcs: ${d.totalPcs}` : '',
      d.processName ? `Process: ${d.processName}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const [existing] = await dbPool.query(
      `SELECT id, content FROM messages WHERE conversation_id = ? AND content LIKE ? LIMIT 1`,
      [conversationId, `%${marker}%`]
    );

    if (existing.length === 0) {
      const [inserted] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, ?, 'assistant', ?)`,
        [conversationId, item.label, msg]
      );
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [rows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (rows[0]) {
        realtimeHub.emitNewMessage(conversationId, rows[0]);
      }
      changed = true;
    } else if (existing[0].content !== msg) {
      await dbPool.query(`UPDATE messages SET content = ? WHERE id = ?`, [msg, existing[0].id]);
      await dbPool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = ?`, [
        conversationId,
      ]);
      const [updatedRows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [existing[0].id]
      );
      if (updatedRows[0]) {
        realtimeHub.emitMessageUpdated(conversationId, updatedRows[0]);
      }
      realtimeHub.emitLotNotification(conversationId, {
        lotNumber,
        reason: `${item.label}: ${statusText}`,
        eventType: 'process-updated',
      });
      changed = true;
    }
  }
  return changed;
}

async function syncUserLotGroups(dbPool, user) {
  const groups = await getMyTimelineGroups(user);

  let cuttingByLot = new Map();
  let fabricJobOrderByLot = new Map();
  let okData = { overlock: new Map(), kajbutton: new Map() };
  let poByLot = new Map();
  let headerByLot = new Map();
  let zipDoriByLot = new Map();
  let rgpByLot = new Map();
  const lotNumbers = groups.map((g) => g.lotNumber);

  try {
    [cuttingByLot, fabricJobOrderByLot, okData] = await Promise.all([
      getCuttingMatrixByLotNumbers(lotNumbers),
      getJobOrdersByLotNumbers(lotNumbers),
      getOverlockKajButtonByLotNumbers(lotNumbers),
    ]);
  } catch (fabricErr) {
    console.error('Fabric DB check failed:', fabricErr.message);
  }

  try {
    poByLot = await getPurchaseOrdersByLotNumbers(lotNumbers);
  } catch (poErr) {
    console.error('Purchase orders check failed:', poErr.message);
  }

  try {
    headerByLot = await getCuttingHeadersByLotNumbers(lotNumbers);
  } catch (headerErr) {
    console.error('Cutting header check failed:', headerErr.message);
  }

  try {
    zipDoriByLot = await getZipDoriIssuesByLotNumbers(lotNumbers);
  } catch (zdErr) {
    console.error('Zip/Dori issues check failed:', zdErr.message);
  }

  try {
    rgpByLot = await getRgpByLotNumbers(lotNumbers);
  } catch (rgpErr) {
    console.error('RGP check failed:', rgpErr.message);
  }

  const stageOverrides = await getLotStageOverrides(dbPool, lotNumbers);

  const enrichedGroups = await Promise.all(
    groups.map(async (group) => {
      const { conversationId, isNew, hasUpdate, groupApprovalStatus } = await ensureGroupConversation(
        dbPool,
        user,
        group
      );
      if (groupApprovalStatus === 'pending_approval' && !isMohitAdmin(user)) {
        return null;
      }
      const matrix = cuttingByLot.get(group.lotNumber);
      const hasNewCutting = await ensureCuttingMatrixMessage(dbPool, conversationId, group, matrix);
      const poList = poByLot.get(group.lotNumber) || [];
      const hasNewPo = await ensurePurchaseOrderMessages(
        dbPool,
        conversationId,
        group.lotNumber,
        poList
      );
      const header = headerByLot.get(group.lotNumber);
      const fabricJo = fabricJobOrderByLot.get(group.lotNumber);
      const effectiveDirectStitching =
        fabricJo?.directStitching || header?.directStitching || '';
      const effectiveHeader = header
        ? { ...header, directStitching: effectiveDirectStitching }
        : effectiveDirectStitching
          ? { directStitching: effectiveDirectStitching }
          : null;
      if (fabricJo) {
        group.jobOrder = {
          ...(group.jobOrder || {}),
          ...(fabricJo.season ? { Season: group.jobOrder?.Season || fabricJo.season } : {}),
          ...(fabricJo.section ? { Section: group.jobOrder?.Section || fabricJo.section } : {}),
          ...(fabricJo.pattern ? { Pattern: group.jobOrder?.Pattern || fabricJo.pattern } : {}),
          ...(fabricJo.style ? { Style: group.jobOrder?.Style || fabricJo.style } : {}),
          ...(fabricJo.shade ? { Shade: group.jobOrder?.Shade || fabricJo.shade } : {}),
          ...(fabricJo.size ? { Size: group.jobOrder?.Size || fabricJo.size } : {}),
          ...(fabricJo.quantity ? { Quantity: group.jobOrder?.Quantity || `${fabricJo.quantity} ${fabricJo.unit}` } : {}),
          ...(effectiveDirectStitching ? { 'Direct Stitching': effectiveDirectStitching } : {}),
        };
      }
      const hasNewStitching = await ensureStitchingStatusMessage(
        dbPool,
        conversationId,
        group.lotNumber,
        header
      );
      const issues = zipDoriByLot.get(group.lotNumber) || [];
      const hasNewZipDori = await ensureZipDoriIssueMessages(
        dbPool,
        conversationId,
        group.lotNumber,
        issues
      );
      const hasNewChallan = await ensureChallanMessages(
        dbPool,
        conversationId,
        group.lotNumber,
        header?.challans || []
      );
      const rgpList = rgpByLot.get(group.lotNumber) || [];
      const hasNewRgp = await ensureRgpMessages(
        dbPool,
        conversationId,
        group.lotNumber,
        rgpList
      );
      const hasOverdueAlert = await ensureOverdueAlerts(
        dbPool,
        conversationId,
        group.lotNumber,
        group,
        rgpList,
        stageOverrides,
        effectiveHeader
      );
      const hasStitchingIssueDelay = await ensureStitchingIssueDelayAlert(
        dbPool,
        conversationId,
        group.lotNumber,
        group,
        effectiveHeader,
        stageOverrides,
        matrix
      );
      const hasNewOverlockKaj = await ensureOverlockKajButtonMessages(
        dbPool,
        conversationId,
        group.lotNumber,
        okData.overlock.get(group.lotNumber),
        okData.kajbutton.get(group.lotNumber)
      );
      return {
        ...group,
        conversationId,
        isNew,
        groupApprovalStatus,
        hasUpdate:
          hasUpdate ||
          hasNewPo ||
          hasNewStitching ||
          hasNewZipDori ||
          hasNewChallan ||
          hasNewRgp ||
          hasOverdueAlert ||
          hasStitchingIssueDelay ||
          hasNewOverlockKaj,
        cuttingDone: Boolean(matrix),
        hasNewCutting,
        hasNewPo,
        hasNewStitching,
        hasNewZipDori,
        hasNewChallan,
        hasNewRgp,
        timelineSummary: buildGroupTimelineSummary(
          group,
          user,
          matrix,
          effectiveHeader,
          stageOverrides,
          okData.overlock,
          okData.kajbutton
        ),
      };
    })
  );

  const visibleGroups = enrichedGroups.filter(Boolean);
  userGroupsCache.set(user.id, { groups: visibleGroups, ts: Date.now() });
  return visibleGroups;
}

async function attachUnreadCounts(dbPool, userId, groups) {
  const convIds = Array.from(
    new Set((groups || []).map((g) => Number(g.conversationId)).filter((id) => id > 0))
  );
  if (convIds.length === 0) return groups;

  const placeholders = convIds.map(() => '?').join(', ');
  const [rows] = await dbPool.query(
    `SELECT m.conversation_id, COUNT(*) AS unread_count
     FROM messages m
     LEFT JOIN conversation_reads cr
       ON cr.conversation_id = m.conversation_id AND cr.user_id = ?
     WHERE m.conversation_id IN (${placeholders})
       AND m.id > COALESCE(cr.last_read_message_id, 0)
       AND (m.sender_user_id IS NULL OR m.sender_user_id != ?)
       AND COALESCE(m.deleted_for_everyone, 0) = 0
     GROUP BY m.conversation_id`,
    [userId, ...convIds, userId]
  );

  const countMap = new Map();
  for (const r of rows) {
    countMap.set(Number(r.conversation_id), Number(r.unread_count) || 0);
  }

  return groups.map((g) => ({
    ...g,
    unreadCount: countMap.get(Number(g.conversationId)) || 0,
  }));
}

router.get('/my-groups', async (req, res, next) => {
  try {
    const dbPool = getPool();
    const [userRows] = await dbPool.query(
      'SELECT id, emp_id, username, full_name, department, shift, position, role FROM users WHERE id = ?',
      [req.user.id]
    );
    if (userRows.length === 0) {
      return res.status(401).json({ error: 'Unauthorized', message: 'User not found.' });
    }

    const user = {
      id: userRows[0].id,
      empId: userRows[0].emp_id,
      username: userRows[0].username,
      fullName: userRows[0].full_name,
      department: userRows[0].department,
      shift: userRows[0].shift,
      position: userRows[0].position,
      role: userRows[0].role,
    };

    const cached = userGroupsCache.get(user.id);
    if (cached) {
      const withUnread = await attachUnreadCounts(dbPool, user.id, cached.groups);
      res.json({ groups: withUnread });
      if (Date.now() - cached.ts > 12000) {
        void syncUserLotGroups(dbPool, user).catch(() => {});
      }
      return;
    }

    const fastGroups = await getFastInitialUserGroups(dbPool, user);
    const withUnread = await attachUnreadCounts(dbPool, user.id, fastGroups);
    res.json({ groups: withUnread });
    void syncUserLotGroups(dbPool, user).catch(() => {});
  } catch (error) {
    next(error);
  }
});

// Approve a pending lot group (Mohit Goyal / Admin only) and notify all members
router.post('/lot/:lotNumber/approve-group', async (req, res, next) => {
  try {
    const lotNumber = String(req.params.lotNumber || '').trim();
    if (!lotNumber) {
      return res.status(400).json({ error: 'BadRequest', message: 'lotNumber is required' });
    }

    const dbPool = getPool();
    const [userRows] = await dbPool.query(
      'SELECT id, username, full_name, department, position, role FROM users WHERE id = ?',
      [req.user.id]
    );
    const currentUser = userRows[0];
    if (!currentUser || !isMohitAdmin(currentUser)) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Only Mohit Goyal (Admin) can approve new lot groups.',
      });
    }

    const [convRows] = await dbPool.query(
      "SELECT id, title, group_approval_status FROM conversations WHERE group_type = 'lot_group' AND lot_number = ? LIMIT 1",
      [lotNumber]
    );
    const conv = convRows[0];
    if (!conv) {
      return res.status(404).json({ error: 'NotFound', message: 'Lot group not found.' });
    }

    if (conv.group_approval_status === 'approved') {
      return res.json({ approved: true, alreadyApproved: true, conversationId: conv.id });
    }

    const approverName = currentUser.full_name || 'Mohit Goyal';
    await dbPool.query(
      `UPDATE conversations
       SET group_approval_status = 'approved',
           group_approved_by = ?,
           group_approved_at = NOW(),
           updated_at = NOW()
       WHERE id = ?`,
      [approverName, conv.id]
    );

    const approvalMsg = `✅ Group approved & finalized by *${approverName}*. All group members have been notified.`;
    const [inserted] = await dbPool.query(
      `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
       VALUES (?, NULL, 'Admin Approval', 'assistant', ?)`,
      [conv.id, approvalMsg]
    );
    const [msgRows] = await dbPool.query(
      'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
      [inserted.insertId]
    );
    if (msgRows[0]) {
      realtimeHub.emitNewMessage(conv.id, msgRows[0]);
    }

    userGroupsCache.clear();

    // Now broadcast New Group Created to all assigned members (excluding Mohit who already has it)
    const allGroups = await getAllTimelineGroups().catch(() => []);
    const targetGroup = allGroups.find((g) => g.lotNumber === lotNumber);
    if (targetGroup) {
      const [allUsers] = await dbPool.query(
        'SELECT id, full_name, username, department, position FROM users'
      );
      const memberNames = getGroupMemberNames(targetGroup);
      const matchedMembers = allUsers.filter((u) => {
        if (Number(u.id) === Number(currentUser.id)) return false;
        if (isDefaultAdminGroupMember(u)) return true;
        const fn = String(u.full_name || '').trim().toLowerCase();
        const un = String(u.username || '').trim().toLowerCase();
        return (fn && memberNames.has(fn)) || (un && memberNames.has(un));
      });

      for (const member of matchedMembers) {
        const payload = {
          conversationId: conv.id,
          lotNumber,
          groupTitle: targetGroup.groupTitle || conv.title,
          pendingApproval: false,
        };
        realtimeHub.emitNewGroupForUser(member.id, payload);
        emitToUser(member.id, 'lot:new-group', payload);

        const [devices] = await dbPool.query(
          'SELECT id, platform, push_token FROM user_devices WHERE user_id = ? AND is_active = 1',
          [member.id]
        );
        if (devices.length > 0) {
          void sendNewGroupPush(devices, payload).catch(() => {});
        }
      }
    }

    res.json({ approved: true, conversationId: conv.id, approvedBy: approverName });
  } catch (error) {
    next(error);
  }
});

// Mark a stage as Completed or Delayed in local MySQL and notify the group
router.post('/lot/:lotNumber/stage-update', async (req, res, next) => {
  try {
    const lotNumber = String(req.params.lotNumber || '').trim();
    const department = String(req.body?.department || '').trim();
    const status = String(req.body?.status || 'Completed').trim();
    const delayReason = String(req.body?.delayReason || '').trim();

    if (!lotNumber || !department) {
      return res.status(400).json({ error: 'BadRequest', message: 'lotNumber and department are required' });
    }

    const dbPool = getPool();
    const [userRows] = await dbPool.query(
      'SELECT id, full_name FROM users WHERE id = ?',
      [req.user.id]
    );
    const updatedBy = userRows[0]?.full_name || 'Member';

    await dbPool.query(
      `INSERT INTO lot_stage_updates (lot_number, department, status, delay_reason, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), delay_reason = VALUES(delay_reason), updated_by = VALUES(updated_by)`,
      [lotNumber, department, status, delayReason || null, updatedBy]
    );

    const [convRows] = await dbPool.query(
      "SELECT id FROM conversations WHERE group_type = 'lot_group' AND lot_number = ? LIMIT 1",
      [lotNumber]
    );
    if (convRows[0]) {
      const convId = convRows[0].id;
      const msg = `*STAGE UPDATE — ${department.toUpperCase()} (LOT ${lotNumber})*\nStatus: *${status}*\nUpdated By: ${updatedBy}${delayReason ? `\nReason: ${delayReason}` : ''}`;
      const [inserted] = await dbPool.query(
        `INSERT INTO messages (conversation_id, sender_user_id, sender_name, role, content)
         VALUES (?, NULL, 'Timeline Update', 'assistant', ?)`,
        [convId, msg]
      );
      await dbPool.query('UPDATE conversations SET updated_at = NOW() WHERE id = ?', [convId]);
      const [rows] = await dbPool.query(
        'SELECT id, conversation_id, sender_user_id, sender_name, role, content, created_at FROM messages WHERE id = ?',
        [inserted.insertId]
      );
      if (rows[0]) {
        realtimeHub.emitNewMessage(convId, rows[0]);
      }
      realtimeHub.emitLotNotification(convId, {
        lotNumber,
        reason: `${department}: ${status} (${updatedBy})`,
        eventType: 'stage-updated',
      });
    }

    userGroupsCache.delete(req.user.id);
    res.json({ updated: true, lotNumber, department, status, delayReason, updatedBy });
  } catch (error) {
    next(error);
  }
});

// Pending Challans (in-process) & Unreturned RGPs across user's lots
router.get('/pending-trackers', async (req, res, next) => {
  try {
    const dbPool = getPool();
    const [userRows] = await dbPool.query(
      'SELECT id, emp_id, username, full_name, department, shift, position, role FROM users WHERE id = ?',
      [req.user.id]
    );
    if (userRows.length === 0) {
      return res.status(401).json({ error: 'Unauthorized', message: 'User not found.' });
    }
    const user = {
      id: userRows[0].id,
      empId: userRows[0].emp_id,
      username: userRows[0].username,
      fullName: userRows[0].full_name,
      department: userRows[0].department,
      shift: userRows[0].shift,
      position: userRows[0].position,
      role: userRows[0].role,
    };

    const cached = userGroupsCache.get(user.id);
    const groups = cached ? cached.groups : await getMyTimelineGroups(user);
    const lotNumbers = groups.map((g) => g.lotNumber);
    const groupByLot = new Map(groups.map((g) => [g.lotNumber, g]));

    const [headerByLot, rgpByLot] = await Promise.all([
      getCuttingHeadersByLotNumbers(lotNumbers).catch(() => new Map()),
      getRgpByLotNumbers(lotNumbers).catch(() => new Map()),
    ]);

    const todayUtc = toDateOnly(new Date());
    const pendingChallans = [];
    const unreturnedRgps = [];

    for (const lot of lotNumbers) {
      const g = groupByLot.get(lot);
      const header = headerByLot.get(lot);
      for (const ch of header?.challans || []) {
        if (!ch.completeLot) {
          pendingChallans.push({
            lotNumber: lot,
            groupTitle: g?.groupTitle || `LOT ${lot}`,
            conversationId: g?.conversationId || null,
            number: ch.number,
            department: ch.department,
            stageLabel: ch.stageLabel,
            date: ch.date,
            by: ch.by,
            totalQty: ch.totalQty,
          });
        }
      }

      for (const rgp of rgpByLot.get(lot) || []) {
        const st = String(rgp.status || '').toLowerCase();
        if (st.includes('cancel') || st.includes('return') || rgp.materialReturnScanned) continue;
        const expObj = rgp.expectedReturnDate
          ? toDateOnly(`${String(rgp.expectedReturnDate).trim()}T00:00:00Z`)
          : null;
        const daysOverdue =
          expObj && todayUtc
            ? Math.max(0, Math.round((todayUtc.getTime() - expObj.getTime()) / 86400000))
            : 0;
        unreturnedRgps.push({
          lotNumber: lot,
          groupTitle: g?.groupTitle || `LOT ${lot}`,
          conversationId: g?.conversationId || null,
          rgpNo: rgp.rgpNo,
          rgpType: rgp.rgpType,
          vendor: rgp.vendor,
          status: rgp.status,
          date: rgp.date,
          expectedReturnDate: rgp.expectedReturnDate,
          daysOverdue,
          itemCount: rgp.entries?.length || 0,
        });
      }
    }

    res.json({ pendingChallans, unreturnedRgps });
  } catch (error) {
    next(error);
  }
});

// Executive Daily Summary Digest across user's lots
router.get('/daily-summary', async (req, res, next) => {
  try {
    const dbPool = getPool();
    const [userRows] = await dbPool.query(
      'SELECT id, emp_id, username, full_name, department, shift, position, role FROM users WHERE id = ?',
      [req.user.id]
    );
    if (userRows.length === 0) {
      return res.status(401).json({ error: 'Unauthorized', message: 'User not found.' });
    }
    const user = {
      id: userRows[0].id,
      empId: userRows[0].emp_id,
      username: userRows[0].username,
      fullName: userRows[0].full_name,
      department: userRows[0].department,
      shift: userRows[0].shift,
      position: userRows[0].position,
      role: userRows[0].role,
    };

    const cached = userGroupsCache.get(user.id);
    const groups = cached ? cached.groups : await getMyTimelineGroups(user);
    const lotNumbers = groups.map((g) => g.lotNumber);

    const [poByLot, headerByLot, rgpByLot, cuttingByLot] = await Promise.all([
      getPurchaseOrdersByLotNumbers(lotNumbers).catch(() => new Map()),
      getCuttingHeadersByLotNumbers(lotNumbers).catch(() => new Map()),
      getRgpByLotNumbers(lotNumbers).catch(() => new Map()),
      getCuttingMatrixByLotNumbers(lotNumbers).catch(() => new Map()),
    ]);

    let delayedLots = 0;
    let pendingGatePos = 0;
    let unreturnedRgps = 0;
    let openChallans = 0;
    let cuttingDoneLots = 0;
    let stitchingDoneLots = 0;
    let dispatchedLots = 0;
    const brandMap = new Map();
    const stageBottlenecks = new Map();

    for (const g of groups) {
      if (g.timelineSummary?.overallStatus === 'delayed') delayedLots++;
      if (g.timelineSummary?.isDispatched) dispatchedLots++;
      if (cuttingByLot.has(g.lotNumber)) cuttingDoneLots++;
      const brandKey = String(g.brand || 'Other').trim().toUpperCase();
      brandMap.set(brandKey, (brandMap.get(brandKey) || 0) + 1);

      for (const st of g.timelineSummary?.stages || []) {
        if (
          st.timelineState === 'overdue' ||
          (st.timelineState === 'on_track' && !/ready to dispatch/i.test(st.department))
        ) {
          const dept = String(st.department || '').trim().toUpperCase();
          if (dept) {
            const curr = stageBottlenecks.get(dept) || { stage: dept, pending: 0, delayed: 0 };
            if (st.timelineState === 'overdue') curr.delayed += 1;
            else curr.pending += 1;
            stageBottlenecks.set(dept, curr);
          }
        }
      }

      const header = headerByLot.get(g.lotNumber);
      if (header?.completedStatus) stitchingDoneLots++;
      for (const ch of header?.challans || []) {
        if (!ch.completeLot) openChallans++;
      }
      for (const po of poByLot.get(g.lotNumber) || []) {
        const st = String(po.status || '').toLowerCase();
        if (st.includes('gate') && !po.storeScanned && !po.materialScanned) pendingGatePos++;
      }
      for (const rgp of rgpByLot.get(g.lotNumber) || []) {
        const st = String(rgp.status || '').toLowerCase();
        if (!st.includes('cancel') && !st.includes('return') && !rgp.materialReturnScanned) {
          unreturnedRgps++;
        }
      }
    }

    res.json({
      date: formatReadableDate(new Date().toISOString().slice(0, 10)),
      totalLots: groups.length,
      urgentLots: groups.filter((g) => String(g.lotType || '').toUpperCase().includes('URGENT')).length,
      delayedLots,
      cuttingDoneLots,
      stitchingDoneLots,
      dispatchedLots,
      pendingGatePos,
      unreturnedRgps,
      openChallans,
      byBrand: Array.from(brandMap.entries()).map(([brand, count]) => ({ brand, count })),
      bottleneckStages: Array.from(stageBottlenecks.values()).sort(
        (a, b) => b.delayed + b.pending - (a.delayed + a.pending)
      ),
    });
  } catch (error) {
    next(error);
  }
});

// Real-time Server-Sent Events (SSE) stream for live lot updates
router.get('/stream', async (req, res) => {
  const queryToken = typeof req.query?.token === 'string' ? req.query.token : '';
  const authHeader = req.headers.authorization || '';
  const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const payload = verifyAuthToken(queryToken || headerToken);

  if (!payload) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid token for stream.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write('retry: 3000\n: connected\n\n');

  const dbPool = getPool();
  const [userRows] = await dbPool.query(
    'SELECT id, emp_id, username, full_name, department, shift, position, role FROM users WHERE id = ?',
    [payload.id]
  );
  if (userRows.length === 0) {
    res.end();
    return;
  }

  const user = {
    id: userRows[0].id,
    empId: userRows[0].emp_id,
    username: userRows[0].username,
    fullName: userRows[0].full_name,
    department: userRows[0].department,
    shift: userRows[0].shift,
    position: userRows[0].position,
    role: userRows[0].role,
  };

  let closed = false;
  let lastMaxMsgId = 0;
  const [initMaxRows] = await dbPool.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM messages');
  lastMaxMsgId = Number(initMaxRows[0]?.maxId) || 0;

  let cachedGroups = [];
  // Load existing local lot_group conversations immediately (<1ms) so real-time chat events work right away.
  try {
    const [localGroupRows] = await dbPool.query(
      "SELECT id AS conversationId, lot_number AS lotNumber, title AS groupTitle FROM conversations WHERE group_type = 'lot_group'"
    );
    cachedGroups = localGroupRows;
  } catch {
    cachedGroups = [];
  }

  // Refresh user-specific lot groups from Railway in the background.
  void syncUserLotGroups(dbPool, user)
    .then((groups) => {
      if (!closed) cachedGroups = groups;
    })
    .catch(() => {});

  const onNewMessage = ({ conversationId, message }) => {
    if (closed) return;
    const myGroup = cachedGroups.find((g) => g.conversationId === conversationId);
    if (!myGroup) return;
    if (message.sender_user_id === user.id) return;

    if (message.id > lastMaxMsgId) lastMaxMsgId = message.id;

    res.write(
      `event: new-message\ndata: ${JSON.stringify({
        conversationId,
        lotNumber: myGroup.lotNumber,
        groupTitle: myGroup.groupTitle,
        message,
      })}\n\n`
    );
  };

  realtimeHub.on('new-message', onNewMessage);

  const onMessageUpdated = ({ conversationId, message }) => {
    if (closed) return;
    const myGroup = cachedGroups.find((g) => g.conversationId === conversationId);
    if (!myGroup) return;
    res.write(
      `event: message-updated\ndata: ${JSON.stringify({
        conversationId,
        lotNumber: myGroup.lotNumber,
        groupTitle: myGroup.groupTitle,
        message,
      })}\n\n`
    );
  };

  realtimeHub.on('message-updated', onMessageUpdated);

  const onLotNotification = (payload) => {
    if (closed) return;
    const myGroup = cachedGroups.find((g) => g.conversationId === payload.conversationId);
    if (!myGroup) return;
    res.write(
      `event: lot-update\ndata: ${JSON.stringify({
        updatedLots: [
          {
            lotNumber: myGroup.lotNumber,
            groupTitle: myGroup.groupTitle,
            conversationId: payload.conversationId,
            hasUpdate: true,
            reason: payload.reason || 'Lot Updated',
            eventType: payload.eventType || 'lot-updated',
          },
        ],
      })}\n\n`
    );
  };

  realtimeHub.on('lot-notification', onLotNotification);

  const onNewGroupForUser = (payload) => {
    if (closed) return;
    if (Number(payload.userId) !== Number(user.id)) return;
    if (!cachedGroups.some((g) => g.conversationId === payload.conversationId)) {
      cachedGroups = [
        {
          conversationId: payload.conversationId,
          lotNumber: payload.lotNumber,
          groupTitle: payload.groupTitle,
        },
        ...cachedGroups,
      ];
    }
    res.write(
      `event: lot-update\ndata: ${JSON.stringify({
        updatedLots: [
          {
            lotNumber: payload.lotNumber,
            groupTitle: payload.groupTitle,
            conversationId: payload.conversationId,
            isNew: true,
            reason: payload.pendingApproval ? 'Approval Needed' : 'New Group Created',
            eventType: 'new-group',
          },
        ],
      })}\n\n`
    );
  };

  realtimeHub.on('new-group-for-user', onNewGroupForUser);

  const onMessageDeleted = ({ conversationId, messageId }) => {
    if (closed) return;
    const myGroup = cachedGroups.find((g) => g.conversationId === conversationId);
    if (!myGroup) return;
    res.write(
      `event: message-deleted\ndata: ${JSON.stringify({ conversationId, messageId })}\n\n`
    );
  };

  realtimeHub.on('message-deleted', onMessageDeleted);

  const onCallSignal = (signal) => {
    if (closed) return;
    if (signal.fromUserId === user.id) return;
    if (signal.targetUserId && signal.targetUserId !== user.id) return;
    const myGroup = cachedGroups.find((g) => g.conversationId === signal.conversationId);
    if (!myGroup) return;

    res.write(
      `event: call-signal\ndata: ${JSON.stringify({
        ...signal,
        groupTitle: signal.groupTitle || myGroup.groupTitle,
      })}\n\n`
    );
  };

  realtimeHub.on('call-signal', onCallSignal);

  req.on('close', () => {
    closed = true;
    realtimeHub.off('new-message', onNewMessage);
    realtimeHub.off('message-updated', onMessageUpdated);
    realtimeHub.off('lot-notification', onLotNotification);
    realtimeHub.off('new-group-for-user', onNewGroupForUser);
    realtimeHub.off('message-deleted', onMessageDeleted);
    realtimeHub.off('call-signal', onCallSignal);
    clearInterval(msgTimer);
    clearInterval(lotTimer);
    clearInterval(keepAlive);
  });

  // Fast 1.5s local MySQL check for instant group chat messages
  const checkNewMessages = async () => {
    if (closed) return;
    try {
      const convIds = cachedGroups.map((g) => g.conversationId).filter(Boolean);
      if (convIds.length === 0) return;

      const placeholders = convIds.map(() => '?').join(', ');
      const [newMsgRows] = await dbPool.query(
        `SELECT id, conversation_id, sender_user_id
         FROM messages
         WHERE id > ? AND conversation_id IN (${placeholders})
         ORDER BY id ASC`,
        [lastMaxMsgId, ...convIds]
      );

      const msgChangedConvIds = new Set();
      for (const r of newMsgRows) {
        if (r.id > lastMaxMsgId) lastMaxMsgId = r.id;
        if (r.sender_user_id !== user.id) {
          msgChangedConvIds.add(r.conversation_id);
        }
      }

      if (msgChangedConvIds.size > 0 && !closed) {
        const changed = cachedGroups.filter((g) => msgChangedConvIds.has(g.conversationId));
        if (changed.length > 0) {
          res.write(
            `event: lot-update\ndata: ${JSON.stringify({
              updatedLots: changed.map((g) => ({
                lotNumber: g.lotNumber,
                groupTitle: g.groupTitle,
                conversationId: g.conversationId,
                hasNewMessage: true,
              })),
            })}\n\n`
          );
        }
      }
    } catch {
      // Ignore transient query errors
    }
  };

  // Remote Railway Timeline & Fabric DB check every 10s
  const checkLotUpdates = async () => {
    if (closed) return;
    try {
      const groups = await syncUserLotGroups(dbPool, user);
      cachedGroups = groups;
      const changed = groups.filter((g) => g.isNew || g.hasUpdate || g.hasNewCutting);
      if (changed.length > 0 && !closed) {
        res.write(
          `event: lot-update\ndata: ${JSON.stringify({
            updatedLots: changed.map((g) => ({
              lotNumber: g.lotNumber,
              groupTitle: g.groupTitle,
              conversationId: g.conversationId,
              isNew: g.isNew,
              hasUpdate: g.hasUpdate,
              hasNewCutting: g.hasNewCutting,
            })),
          })}\n\n`
        );
      }
    } catch {
      // Ignore transient DB check errors during SSE cycle
    }
  };

  const msgTimer = setInterval(() => {
    void checkNewMessages();
  }, 1500);

  const lotTimer = setInterval(() => {
    void checkLotUpdates();
  }, 15000);

  const keepAlive = setInterval(() => {
    if (!closed) {
      res.write(': ping\n\n');
    }
  }, 20000);
});

let backgroundSyncTimer = null;
let backgroundSyncRunning = false;

async function runGlobalLotSyncCycle() {
  if (backgroundSyncRunning) return;
  backgroundSyncRunning = true;
  try {
    const dbPool = getPool();
    let [groupRows] = await dbPool.query(
      "SELECT id, title, lot_number FROM conversations WHERE group_type = 'lot_group' AND lot_number IS NOT NULL"
    );

    // Check Railway timelines for newly created lots and notify ONLY members of each new group
    try {
      const existingLots = new Set(
        (groupRows || []).map((r) => String(r.lot_number || '').trim()).filter(Boolean)
      );
      const allTimelineGroups = await getAllTimelineGroups();
      const brandNewGroups = allTimelineGroups.filter(
        (g) => g.lotNumber && !existingLots.has(g.lotNumber)
      );

      if (brandNewGroups.length > 0) {
        const [allUsers] = await dbPool.query('SELECT id, full_name, username, department, position FROM users');
        for (const newGroup of brandNewGroups) {
          const { conversationId, isNew, groupApprovalStatus } = await ensureGroupConversation(
            dbPool,
            null,
            newGroup
          );
          if (!isNew) continue;

          const isPendingApproval = groupApprovalStatus === 'pending_approval';
          const memberNames = getGroupMemberNames(newGroup);
          const matchedMembers = allUsers.filter((u) => {
            if (isPendingApproval) {
              return isMohitAdmin(u);
            }
            if (isDefaultAdminGroupMember(u)) return true;
            const fn = String(u.full_name || '').trim().toLowerCase();
            const un = String(u.username || '').trim().toLowerCase();
            return (fn && memberNames.has(fn)) || (un && memberNames.has(un));
          });

          for (const member of matchedMembers) {
            userGroupsCache.delete(member.id);
            const payload = {
              conversationId,
              lotNumber: newGroup.lotNumber,
              groupTitle: newGroup.groupTitle,
              pendingApproval: isPendingApproval,
            };
            realtimeHub.emitNewGroupForUser(member.id, payload);
            emitToUser(member.id, 'lot:new-group', payload);

            const [devices] = await dbPool.query(
              'SELECT id, platform, push_token FROM user_devices WHERE user_id = ? AND is_active = 1',
              [member.id]
            );
            if (devices.length > 0) {
              void sendNewGroupPush(devices, payload).catch(() => {});
            }
          }
        }

        const [refreshedRows] = await dbPool.query(
          "SELECT id, title, lot_number FROM conversations WHERE group_type = 'lot_group' AND lot_number IS NOT NULL"
        );
        groupRows = refreshedRows;
      }
    } catch (newLotErr) {
      console.error('New lot detection check failed:', newLotErr.message);
    }

    if (!groupRows || groupRows.length === 0) return;

    const lotNumbers = Array.from(
      new Set(groupRows.map((r) => String(r.lot_number || '').trim()).filter(Boolean))
    );
    if (lotNumbers.length === 0) return;

    const [
      poByLot,
      headerByLot,
      zipDoriByLot,
      rgpByLot,
      allGroupsForCheck,
      bgStageOverrides,
      bgCuttingByLot,
      bgFabricJoByLot,
      bgOkData,
    ] = await Promise.all([
      getPurchaseOrdersByLotNumbers(lotNumbers).catch(() => new Map()),
      getCuttingHeadersByLotNumbers(lotNumbers).catch(() => new Map()),
      getZipDoriIssuesByLotNumbers(lotNumbers).catch(() => new Map()),
      getRgpByLotNumbers(lotNumbers).catch(() => new Map()),
      getAllTimelineGroups().catch(() => []),
      getLotStageOverrides(dbPool, lotNumbers),
      getCuttingMatrixByLotNumbers(lotNumbers).catch(() => new Map()),
      getJobOrdersByLotNumbers(lotNumbers).catch(() => new Map()),
      getOverlockKajButtonByLotNumbers(lotNumbers).catch(() => ({
        overlock: new Map(),
        kajbutton: new Map(),
      })),
    ]);

    for (const conv of groupRows) {
      const lotNumber = String(conv.lot_number || '').trim();
      if (!lotNumber) continue;

      const poList = poByLot.get(lotNumber) || [];
      if (poList.length > 0) {
        await ensurePurchaseOrderMessages(dbPool, conv.id, lotNumber, poList);
      }

      const header = headerByLot.get(lotNumber);
      if (header) {
        await ensureStitchingStatusMessage(dbPool, conv.id, lotNumber, header);
        if (header.challans && header.challans.length > 0) {
          await ensureChallanMessages(dbPool, conv.id, lotNumber, header.challans);
        }
      }

      const issues = zipDoriByLot.get(lotNumber) || [];
      if (issues.length > 0) {
        await ensureZipDoriIssueMessages(dbPool, conv.id, lotNumber, issues);
      }

      const rgpList = rgpByLot.get(lotNumber) || [];
      if (rgpList.length > 0) {
        await ensureRgpMessages(dbPool, conv.id, lotNumber, rgpList);
      }

      await ensureOverlockKajButtonMessages(
        dbPool,
        conv.id,
        lotNumber,
        bgOkData.overlock.get(lotNumber),
        bgOkData.kajbutton.get(lotNumber)
      );

      const timelineGroup = allGroupsForCheck.find((g) => g.lotNumber === lotNumber);
      if (timelineGroup) {
        const bgFabricJo = bgFabricJoByLot.get(lotNumber);
        const effectiveDs = bgFabricJo?.directStitching || header?.directStitching || '';
        const effectiveBgHeader = header
          ? { ...header, directStitching: effectiveDs }
          : effectiveDs
            ? { directStitching: effectiveDs }
            : null;
        await ensureStitchingIssueDelayAlert(
          dbPool,
          conv.id,
          lotNumber,
          timelineGroup,
          effectiveBgHeader,
          bgStageOverrides,
          bgCuttingByLot.get(lotNumber) || null
        );
      }
    }
  } catch (err) {
    console.error('Background lot sync cycle error:', err.message);
  } finally {
    backgroundSyncRunning = false;
  }
}

function startBackgroundLotSync(intervalMs = 4000) {
  if (backgroundSyncTimer) return;
  void runGlobalLotSyncCycle();
  backgroundSyncTimer = setInterval(() => {
    void runGlobalLotSyncCycle();
  }, intervalMs);
}

let lastDigestSlotSent = '';
let digestTimer = null;

function startScheduledDigestScheduler() {
  if (digestTimer) return;
  digestTimer = setInterval(async () => {
    try {
      const now = new Date();
      const hh = now.getHours();
      const mm = now.getMinutes();
      if (!((hh === 9 || hh === 19) && mm === 0)) return;
      const slotKey = `${now.toISOString().slice(0, 10)}-${hh}`;
      if (lastDigestSlotSent === slotKey) return;
      lastDigestSlotSent = slotKey;

      const dbPool = getPool();
      const [adminDevices] = await dbPool.query(
        `SELECT d.id, d.platform, d.push_token
         FROM user_devices d
         JOIN users u ON u.id = d.user_id
         WHERE u.role = 'admin' AND d.is_active = 1 AND d.push_token IS NOT NULL`
      );
      if (!adminDevices || adminDevices.length === 0) return;

      const groups = await getAllTimelineGroups().catch(() => []);
      const urgentCount = groups.filter((g) =>
        String(g.lotType || '').toUpperCase().includes('URGENT')
      ).length;
      const preview = `${groups.length} active lots (${urgentCount} urgent). Tap to review timelines, delayed stages & pending RGPs.`;

      await sendGroupMessagePush(adminDevices, {
        conversationId: 0,
        lotNumber: '',
        groupTitle: hh === 9 ? 'Morning Factory Digest' : 'Evening Factory Digest',
        senderName: 'Ambulance Lot',
        preview,
      });
    } catch {
      // Ignore scheduled digest errors
    }
  }, 30000);
}

router.startBackgroundLotSync = startBackgroundLotSync;
router.startScheduledDigestScheduler = startScheduledDigestScheduler;

module.exports = router;
