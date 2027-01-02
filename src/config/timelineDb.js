const mysql = require('mysql2/promise');

let timelinePool = null;

function getTimelinePool() {
  if (!timelinePool) {
    const url = process.env.TIMELINE_DB_URL;
    if (!url) {
      throw new Error('TIMELINE_DB_URL is not configured in backend/.env');
    }
    timelinePool = mysql.createPool({
      uri: url,
      dateStrings: true,
      allowPublicKeyRetrieval: true,
      waitForConnections: true,
      connectionLimit: 5,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      connectTimeout: 15000,
    });
    const origQuery = timelinePool.query.bind(timelinePool);
    timelinePool.query = async (...args) => {
      try {
        return await origQuery(...args);
      } catch (err) {
        if (err && (err.code === 'ECONNRESET' || err.code === 'PROTOCOL_CONNECTION_LOST')) {
          return await origQuery(...args);
        }
        throw err;
      }
    };
  }
  return timelinePool;
}

function buildGroupLabel(lotType, lotNumber, priority) {
  const upperType = `${String(lotType || '')} ${String(priority || '')}`.toUpperCase();
  if (upperType.includes('SUPER URGENT')) {
    return `SUPER URGENT LOT ${lotNumber}`;
  }
  if (upperType.includes('URGENT')) {
    return `URGENT LOT ${lotNumber}`;
  }
  return `LOT ${lotNumber}`;
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeImageUrl(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) return '';
  const driveIdMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/) || trimmed.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (trimmed.includes('drive.google.com') && driveIdMatch) {
    return `https://drive.google.com/thumbnail?id=${driveIdMatch[1]}&sz=w1000`;
  }
  return trimmed;
}

function parseStages(stagesJson) {
  const parsed = parseJsonSafe(stagesJson, []);
  return Array.isArray(parsed) ? parsed : [];
}

function mapTimelineRowToGroup(row, stages) {
  const lotKey = String(row.lot_number || row.id).trim();
  const jobOrder = parseJsonSafe(row.job_order_json, null);
  const accessories = parseJsonSafe(row.accessories_json, []);
  const rawImage = row.image_url || (jobOrder && jobOrder['Image URL']) || '';
  const imageUrl = normalizeImageUrl(rawImage);
  const priority = (jobOrder && jobOrder['Priority']) || '';

  return {
    lotNumber: lotKey,
    groupTitle: buildGroupLabel(row.lot_type, lotKey, priority),
    jobOrderNo: row.job_order_no || (jobOrder && jobOrder['Job Order No']) || '',
    partyName: row.party_name || (jobOrder && jobOrder['Party Name']) || '',
    brand: row.brand || (jobOrder && jobOrder['Brand']) || '',
    fabric: row.fabric || (jobOrder && jobOrder['Fabric']) || '',
    garmentType: row.garment_type || (jobOrder && jobOrder['Garment Type']) || '',
    lotType: row.lot_type || '',
    priority,
    imageUrl,
    jobOrder,
    accessories: Array.isArray(accessories) ? accessories : [],
    approvalBy: row.approval_by || '',
    approvalStatus: row.approval_status || '',
    primaryFollowUp: row.primary_follow_up || '',
    supportFollowUp: row.support_follow_up || '',
    totalPlannedDays: row.total_planned_days || '',
    remarks: row.remarks || (jobOrder && jobOrder['Remarks']) || '',
    allStages: stages,
    myTasks: [],
  };
}

function isDefaultAdminGroupMember(user) {
  const pos = String(user?.position || '').trim().toLowerCase();
  const dept = String(user?.department || '').trim().toLowerCase();
  const name = String(user?.fullName || user?.full_name || '').trim().toLowerCase();
  const un = String(user?.username || '').trim().toLowerCase();
  if (
    name.includes('namin jain') ||
    name.includes('sheelaguru') ||
    name.includes('sheela guru')
  ) {
    return false;
  }
  if (
    name === 'vikas' ||
    name === 'rashmi' ||
    name === 'pooja' ||
    un === 'supervisor62' ||
    un === 'supervisor63' ||
    un === 'supervisor64'
  ) {
    return true;
  }
  return pos === 'admin' || pos === 'manager' || pos === 'ea' || dept === 'ea';
}

function getGroupMemberNames(group) {
  const names = new Set();
  const add = (val) => {
    const s = String(val || '').trim().toLowerCase();
    if (s && s !== 'tbd' && s !== '-') names.add(s);
  };
  for (const st of group.allStages || []) {
    add(st?.responsiblePerson);
  }
  add(group.primaryFollowUp);
  add(group.supportFollowUp);
  return names;
}

async function getAllTimelineGroups() {
  const pool = getTimelinePool();
  const [rows] = await pool.query(
    `SELECT id, lot_number, job_order_no, party_name, brand, fabric, garment_type,
            lot_type, filled_by, primary_follow_up, support_follow_up,
            approval_by, approval_status, total_planned_days, remarks,
            stages_json, accessories_json, image_url, job_order_json, created_at
     FROM ambulance_lot_timelines
     ORDER BY id DESC`
  );
  const groupsMap = new Map();
  for (const row of rows) {
    const lotKey = String(row.lot_number || row.id).trim();
    if (!lotKey || groupsMap.has(lotKey)) continue;
    const stages = parseStages(row.stages_json);
    groupsMap.set(lotKey, mapTimelineRowToGroup(row, stages));
  }
  return Array.from(groupsMap.values());
}

async function getMyTimelineGroups(user) {
  const pool = getTimelinePool();
  const [rows] = await pool.query(
    `SELECT id, lot_number, job_order_no, party_name, brand, fabric, garment_type,
            lot_type, filled_by, primary_follow_up, support_follow_up,
            approval_by, approval_status, total_planned_days, remarks,
            stages_json, accessories_json, image_url, job_order_json, created_at
     FROM ambulance_lot_timelines
     ORDER BY id DESC`
  );

  const targetName = String(user.fullName || '').trim().toLowerCase();
  const targetUsername = String(user.username || '').trim().toLowerCase();
  const isDefaultAdmin = isDefaultAdminGroupMember(user);
  const groupsMap = new Map();

  for (const row of rows) {
    const stages = parseStages(row.stages_json);
    const matchedStages = stages.filter((stage) => {
      const person = String(stage?.responsiblePerson || '').trim().toLowerCase();
      return person !== '' && (person === targetName || person === targetUsername);
    });

    const isFollowUp =
      String(row.primary_follow_up || '').trim().toLowerCase() === targetName ||
      String(row.support_follow_up || '').trim().toLowerCase() === targetName;

    if (matchedStages.length === 0 && !isFollowUp && !isDefaultAdmin) {
      continue;
    }

    const lotKey = String(row.lot_number || row.id).trim();
    if (!groupsMap.has(lotKey)) {
      groupsMap.set(lotKey, mapTimelineRowToGroup(row, stages));
    }

    const group = groupsMap.get(lotKey);
    for (const stage of matchedStages) {
      group.myTasks.push({
        timelineId: row.id,
        department: stage.department || '',
        responsiblePerson: stage.responsiblePerson || '',
        status: stage.status || 'Pending',
        startDate: stage.startDate || '',
        targetDate: stage.targetDate || '',
        days: stage.days || '',
        notes: stage.notes || '',
      });
    }
  }

  return Array.from(groupsMap.values()).map((group) => ({
    ...group,
    totalTasks: group.myTasks.length,
    pendingCount: group.myTasks.filter(
      (t) => String(t.status).toLowerCase() !== 'completed' && String(t.status).toLowerCase() !== 'n/a'
    ).length,
  }));
}

async function getTransactionCancellationsMap(pool) {
  const map = new Map();
  try {
    const [rows] = await pool.query(
      `SELECT transactionType, transactionRef, reason, remarks, cancelledBy, cancelledAt, status
       FROM transaction_cancellations
       ORDER BY id DESC`
    );
    for (const r of rows) {
      const typeKey = String(r.transactionType || '').trim().toLowerCase();
      const refKey = String(r.transactionRef || '').trim().toUpperCase();
      if (!typeKey || !refKey) continue;
      const key = `${typeKey}:${refKey}`;
      if (!map.has(key)) {
        const reasonParts = [
          String(r.reason || '').trim(),
          String(r.remarks || '').trim(),
        ].filter(Boolean);
        const by = String(r.cancelledBy || '').trim();
        const reasonText = reasonParts.join(' — ') + (by ? ` (By ${by})` : '');
        map.set(key, {
          status: String(r.status || 'Cancelled').trim() || 'Cancelled',
          reason: reasonText,
        });
      }
    }
  } catch (err) {
    console.warn('transaction_cancellations query skipped:', err.message);
  }
  return map;
}

async function getPurchaseOrdersByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  const byLot = new Map();
  if (cleanLots.length === 0) return byLot;

  const pool = getTimelinePool();
  const [cancellationsMap, [rows]] = await Promise.all([
    getTransactionCancellationsMap(pool),
    pool.query(
      `SELECT id, poNumber, vendorName, designName, designCategory, items, total,
              date, deliveryDate, status, cancellation_reason,
              requisitionRaisedBy, preparedBy, approvedBy, remarks,
              gate_scanned, gate_scanned_at,
              material_scanned, material_scanned_at,
              store_scanned, store_scanned_at
       FROM purchase_orders
       ORDER BY CAST(id AS UNSIGNED) DESC, id DESC`
    ),
  ]);

  // Also fetch latest scanner_details_app and scans_app notes keyed by po_no / bill_no
  const scannerByPo = new Map();
  const scanNoteByPo = new Map();
  try {
    const [scannerRows] = await pool.query(
      `SELECT po_no, current_stage, status, gate_in, gate_in_at, gate_out, gate_out_at,
              store_scan, store_scan_at, supervisor_scan, supervisor_scan_at
       FROM scanner_details_app
       ORDER BY id DESC`
    );
    for (const sr of scannerRows) {
      const key = String(sr.po_no || '').trim();
      if (key && !scannerByPo.has(key)) scannerByPo.set(key, sr);
    }

    const [scanAppRows] = await pool.query(
      `SELECT bill_no, scan_stage, status, note, created_at
       FROM scans_app
       ORDER BY id DESC`
    );
    for (const sa of scanAppRows) {
      const key = String(sa.bill_no || '').trim();
      if (key && !scanNoteByPo.has(key)) scanNoteByPo.set(key, sa);
    }
  } catch {
    // Ignore if scanner tables are unavailable
  }

  for (const row of rows) {
    const items = parseJsonSafe(row.items, []);
    const itemList = Array.isArray(items) ? items : [];
    const designStr = String(row.designName || '');
    const poNum = row.poNumber || `PO-${row.id}`;
    const scannerInfo = scannerByPo.get(poNum) || null;
    const scanAppInfo = scanNoteByPo.get(poNum) || null;

    for (const lotNo of cleanLots) {
      const lotRegex = new RegExp(`\\b${lotNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      const matchedItems = itemList.filter((it) => {
        const itemLot = String(it?.lotNo || '').trim();
        const itemName = String(it?.name || '');
        const itemDesc = String(it?.description || '');
        return itemLot === lotNo || lotRegex.test(itemName) || lotRegex.test(itemDesc);
      });

      const matchesDesign = lotRegex.test(designStr);
      if (matchedItems.length === 0 && !matchesDesign) continue;

      if (!byLot.has(lotNo)) byLot.set(lotNo, []);
      const poCancel = cancellationsMap.get(`po:${poNum.toUpperCase()}`);
      byLot.get(lotNo).push({
        id: row.id,
        poNumber: poNum,
        vendorName: row.vendorName || '-',
        designName: row.designName || '',
        date: row.date || '',
        deliveryDate: row.deliveryDate || '',
        status: (poCancel && poCancel.status) || row.status || 'Pending',
        cancellationReason: (poCancel && poCancel.reason) || row.cancellation_reason || '',
        preparedBy: row.preparedBy || '',
        approvedBy: row.approvedBy || '',
        remarks: row.remarks || '',
        gateScanned: row.gate_scanned || (scannerInfo && scannerInfo.gate_in) || '',
        gateScannedAt: row.gate_scanned_at || (scannerInfo && scannerInfo.gate_in_at) || '',
        materialScanned: row.material_scanned || '',
        materialScannedAt: row.material_scanned_at || '',
        storeScanned: row.store_scanned || (scannerInfo && scannerInfo.store_scan) || '',
        storeScannedAt: row.store_scanned_at || (scannerInfo && scannerInfo.store_scan_at) || '',
        supervisorScan: (scannerInfo && scannerInfo.supervisor_scan) || '',
        supervisorScanAt: (scannerInfo && scannerInfo.supervisor_scan_at) || '',
        scannerStage: (scannerInfo && scannerInfo.current_stage) || (scanAppInfo && scanAppInfo.scan_stage) || '',
        scannerNote: (scanAppInfo && scanAppInfo.note) || '',
        items: (matchedItems.length > 0 ? matchedItems : itemList).map((it) => ({
          department: it.department || '',
          name: it.name || it.description || it.category || '',
          qty: it.qty ?? it.quantity ?? '',
          unit: it.unit || it.uom || '',
          photoUrl: it.photoUrl || it.imageUrl || it.image || '',
        })),
      });
    }
  }

  // Also fetch Zip & Doori POs when po_number is created for any active lot.
  const placeholders = cleanLots.map(() => '?').join(', ');
  const zipDoriConfigs = [
    { table: 'zip', dept: 'Zip', typeCol: 'Placement_Zip_Types' },
    { table: 'doori', dept: 'Doori', typeCol: 'Placement_Dori_Types' },
  ];

  for (const cfg of zipDoriConfigs) {
    try {
      const [zdRows] = await pool.query(
        `SELECT id, Lot_Number, Garment_Type, Style, Total_Pieces, Issue_Date, Supervisor,
                Selected_Placements, Placement_Quantities, \`${cfg.typeCol}\` AS placementTypes,
                Gate_Entry_Person, Gate_Entry_Date, Material_Received_By, Material_Received_Date,
                Supplier_Name, po_number, status, cancellation_reason
         FROM \`${cfg.table}\`
         WHERE Lot_Number IN (${placeholders})
           AND po_number IS NOT NULL
           AND TRIM(po_number) != ''
         ORDER BY id DESC`,
        cleanLots
      );

      for (const zr of zdRows) {
        const lotNo = String(zr.Lot_Number || '').trim();
        const poNum = String(zr.po_number || '').trim();
        if (!lotNo || !poNum) continue;

        const scannerInfo = scannerByPo.get(poNum) || null;
        const scanAppInfo = scanNoteByPo.get(poNum) || null;

        const placements = parseJsonSafe(zr.Selected_Placements, []);
        const pQtys = parseJsonSafe(zr.Placement_Quantities, {});
        const pTypes = parseJsonSafe(zr.placementTypes, {});
        const placementList = Array.isArray(placements) && placements.length > 0 ? placements : ['default'];

        const zdItems = placementList.map((pl) => {
          const typeName = (pTypes && (pTypes[pl] || pTypes.default)) || cfg.dept;
          const mult = Number((pQtys && (pQtys[pl] ?? pQtys.default)) ?? 1) || 1;
          const qty = (Number(zr.Total_Pieces) || 0) * mult;
          return {
            department: cfg.dept,
            name: pl === 'default' ? typeName : `${typeName} (${pl})`,
            qty: qty > 0 ? qty : zr.Total_Pieces || '',
            unit: 'PCS',
          };
        });

        if (!byLot.has(lotNo)) byLot.set(lotNo, []);
        byLot.get(lotNo).push({
          id: `${cfg.table}-${zr.id}`,
          poNumber: poNum,
          vendorName: zr.Supplier_Name || `${cfg.dept} Supplier`,
          designName: zr.Style || zr.Garment_Type || '',
          date: zr.Issue_Date || '',
          deliveryDate: '',
          status: zr.status || 'PO Created',
          cancellationReason: zr.cancellation_reason || '',
          preparedBy: zr.Supervisor || '',
          approvedBy: '',
          remarks: '',
          gateScanned: zr.Gate_Entry_Person || (scannerInfo && scannerInfo.gate_in) || '',
          gateScannedAt: zr.Gate_Entry_Date || (scannerInfo && scannerInfo.gate_in_at) || '',
          materialScanned: zr.Material_Received_By || '',
          materialScannedAt: zr.Material_Received_Date || '',
          storeScanned: (scannerInfo && scannerInfo.store_scan) || '',
          storeScannedAt: (scannerInfo && scannerInfo.store_scan_at) || '',
          supervisorScan: (scannerInfo && scannerInfo.supervisor_scan) || '',
          supervisorScanAt: (scannerInfo && scannerInfo.supervisor_scan_at) || '',
          scannerStage: (scannerInfo && scannerInfo.current_stage) || (scanAppInfo && scanAppInfo.scan_stage) || '',
          scannerNote: (scanAppInfo && scanAppInfo.note) || '',
          items: zdItems,
        });
      }
    } catch {
      // Ignore if table does not exist
    }
  }

  return byLot;
}

function classifyChallanDepartment(challanNumber) {
  const num = String(challanNumber || '').trim().toUpperCase();
  if (num.startsWith('CH-EMB')) {
    return { department: 'Embroidery', stageLabel: 'Lot is on Embroidery' };
  }
  if (num.startsWith('CH-PRINT')) {
    return { department: 'Printing', stageLabel: 'Lot is on Printing' };
  }
  if (num.startsWith('CH-STITCH') || num.startsWith('CH-ST-')) {
    return { department: 'Stitching', stageLabel: 'Lot is on Stitching' };
  }
  if (num.startsWith('CH-WASH')) {
    return { department: 'Washing', stageLabel: 'Lot is on Washing' };
  }
  const m = num.match(/^CH-([A-Z]+)/);
  if (m) {
    const dept = m[1].charAt(0) + m[1].slice(1).toLowerCase();
    return { department: dept, stageLabel: `Lot is on ${dept}` };
  }
  return { department: 'Job Work', stageLabel: 'Challan Issued' };
}

function parseChallanHistory(raw) {
  const arr = parseJsonSafe(raw, []);
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((entry) => entry && String(entry.number || '').trim())
    .map((entry) => {
      const number = String(entry.number || '').trim();
      const { department, stageLabel: baseLabel } = classifyChallanDepartment(number);
      const embCompleted = Boolean(entry.embCompleted);
      const printCompleted = Boolean(
        entry.printCompleted ||
          entry.printingCompleted ||
          (/print/i.test(department) && embCompleted)
      );
      const completed = Boolean(entry.completed || entry.completeLot);
      const isDeptDone =
        completed ||
        (/emb/i.test(department) && embCompleted) ||
        (/print/i.test(department) && (printCompleted || embCompleted));
      const stageLabel = isDeptDone ? `${department} Completed` : baseLabel;
      const items = Array.isArray(entry.items)
        ? entry.items
            .map((it) => ({
              shade: String(it?.shade || it?.name || '').trim(),
              qty: Number(it?.qty) || 0,
            }))
            .filter((it) => it.shade || it.qty > 0)
        : [];
      return {
        number,
        department,
        stageLabel,
        date: String(entry.date || '').trim(),
        by: String(entry.by || '').trim(),
        completeLot: Boolean(entry.completeLot),
        embCompleted,
        printCompleted,
        completed: isDeptDone,
        receivedDate: String(entry.receivedDate || '').trim(),
        embUpdatedAt: String(entry.embUpdatedAt || '').trim(),
        printUpdatedAt: String(entry.printUpdatedAt || '').trim(),
        totalQty: Number(entry.totalQty) || items.reduce((s, it) => s + it.qty, 0),
        items,
      };
    });
}

async function getCuttingHeadersByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  const byLot = new Map();
  if (cleanLots.length === 0) return byLot;

  const pool = getTimelinePool();
  const placeholders = cleanLots.map(() => '?').join(', ');
  const [rows] = await pool.query(
    `SELECT id, Lot_Number, Date_of_Issue, Supervisor, WIP_Status, Completed_Status,
            Cutting_Qty, Stitching_Issue_Qty, Direct_Stitching, Manpower, Priority,
            Challan_History, updated_at
     FROM cutting_header
     WHERE Lot_Number IN (${placeholders})
     ORDER BY id DESC`,
    cleanLots
  );

  for (const row of rows) {
    const lotKey = String(row.Lot_Number || '').trim();
    if (!lotKey || byLot.has(lotKey)) continue;

    byLot.set(lotKey, {
      id: row.id,
      lotNumber: lotKey,
      dateOfIssue: String(row.Date_of_Issue || '').trim(),
      supervisor: String(row.Supervisor || '').trim(),
      wipStatus: String(row.WIP_Status || '').trim(),
      completedStatus: String(row.Completed_Status || '').trim(),
      cuttingQty: Number(row.Cutting_Qty) || 0,
      stitchingIssueQty: Number(row.Stitching_Issue_Qty) || 0,
      directStitching: String(row.Direct_Stitching || '').trim(),
      manpower: Number(row.Manpower) || 0,
      priority: String(row.Priority || '').trim(),
      challans: parseChallanHistory(row.Challan_History),
      updatedAt: row.updated_at,
    });
  }

  return byLot;
}

async function getZipDoriIssuesByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  const byLot = new Map();
  if (cleanLots.length === 0) return byLot;

  const pool = getTimelinePool();
  const placeholders = cleanLots.map(() => '?').join(', ');
  const [rows] = await pool.query(
    `SELECT id, slip_no, po_type, po_number, lot_number, garment_type, style, fabric,
            supplier_name, receiver_name, department, issued_by, issue_date,
            pieces_issued, total_po_pieces, placements_summary, remarks, created_at
     FROM zip_dori_issues
     WHERE lot_number IN (${placeholders})
     ORDER BY id ASC`,
    cleanLots
  );

  for (const row of rows) {
    const lotKey = String(row.lot_number || '').trim();
    if (!lotKey) continue;
    if (!byLot.has(lotKey)) byLot.set(lotKey, []);
    byLot.get(lotKey).push({
      id: row.id,
      slipNo: String(row.slip_no || `ZD-${row.id}`).trim(),
      poType: String(row.po_type || 'ZIP').trim().toUpperCase(),
      poNumber: String(row.po_number || '').trim(),
      lotNumber: lotKey,
      garmentType: String(row.garment_type || '').trim(),
      style: String(row.style || '').trim(),
      fabric: String(row.fabric || '').trim(),
      supplierName: String(row.supplier_name || '').trim(),
      receiverName: String(row.receiver_name || '').trim(),
      department: String(row.department || '').trim(),
      issuedBy: String(row.issued_by || '').trim(),
      issueDate: String(row.issue_date || '').trim(),
      piecesIssued: Number(row.pieces_issued) || 0,
      totalPoPieces: Number(row.total_po_pieces) || 0,
      placementsSummary: String(row.placements_summary || '').trim(),
      remarks: String(row.remarks || '').trim(),
      createdAt: row.created_at,
    });
  }

  return byLot;
}

async function getRgpByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  const byLot = new Map();
  if (cleanLots.length === 0) return byLot;

  const lotSet = new Set(cleanLots);
  const pool = getTimelinePool();
  const [cancellationsMap, [rows]] = await Promise.all([
    getTransactionCancellationsMap(pool),
    pool.query(
      `SELECT id, rgpNo, date, vendor, rgpType, department, purpose,
              expectedReturnDate, vehicleNo, preparedBy, authorizedBy, remarks,
              entries, status, cancellation_reason, supervisor,
              material_out_scanned, material_out_scanned_at,
              material_return_scanned, material_return_scanned_at,
              gate_entry_scanned, gate_entry_scanned_at
       FROM rgp
       WHERE entries IS NOT NULL AND CHAR_LENGTH(entries) > 2
       ORDER BY id ASC`
    ),
  ]);

  for (const row of rows) {
    const entries = parseJsonSafe(row.entries, []);
    if (!Array.isArray(entries) || entries.length === 0) continue;

    const entriesByLot = new Map();
    for (const entry of entries) {
      const lotKey = String(entry?.lotNo || '').trim();
      if (!lotKey || !lotSet.has(lotKey)) continue;
      if (!entriesByLot.has(lotKey)) entriesByLot.set(lotKey, []);
      const descParts = [
        String(entry?.itemDesc || entry?.itemName || entry?.name || '').trim(),
        String(entry?.description || '').trim(),
        String(entry?.shade || '').trim(),
      ].filter(Boolean);
      entriesByLot.get(lotKey).push({
        itemDesc: descParts.join(' — '),
        qty1: Number(entry?.qty1 ?? entry?.qty ?? entry?.pcs ?? 0) || 0,
        qty2: Number(entry?.qty2) || 0,
        uom: String(entry?.uom || 'PCS').trim(),
        department: String(entry?.department || '').trim(),
        purpose: String(entry?.purpose || '').trim(),
      });
    }

    for (const [lotKey, lotEntries] of entriesByLot.entries()) {
      if (!byLot.has(lotKey)) byLot.set(lotKey, []);
      const rgpNoStr = String(row.rgpNo || `RGP-${row.id}`).trim();
      const rgpCancel = cancellationsMap.get(`rgp:${rgpNoStr.toUpperCase()}`);
      byLot.get(lotKey).push({
        id: row.id,
        rgpNo: rgpNoStr,
        date: String(row.date || '').trim(),
        vendor: String(row.vendor || '').trim(),
        rgpType: String(row.rgpType || '').trim(),
        department: String(row.department || '').trim(),
        purpose: String(row.purpose || '').trim(),
        expectedReturnDate: String(row.expectedReturnDate || '').trim(),
        vehicleNo: String(row.vehicleNo || '').trim(),
        preparedBy: String(row.preparedBy || '').trim(),
        authorizedBy: String(row.authorizedBy || '').trim(),
        remarks: String(row.remarks || '').trim(),
        status: (rgpCancel && rgpCancel.status) || String(row.status || 'Dispatched').trim(),
        cancellationReason:
          (rgpCancel && rgpCancel.reason) || String(row.cancellation_reason || '').trim(),
        supervisor: String(row.supervisor || '').trim(),
        materialOutScanned: String(row.material_out_scanned || '').trim(),
        materialOutScannedAt: String(row.material_out_scanned_at || '').trim(),
        materialReturnScanned: String(row.material_return_scanned || '').trim(),
        materialReturnScannedAt: String(row.material_return_scanned_at || '').trim(),
        gateEntryScanned: String(row.gate_entry_scanned || '').trim(),
        gateEntryScannedAt: String(row.gate_entry_scanned_at || '').trim(),
        entries: lotEntries,
      });
    }
  }

  return byLot;
}

module.exports = {
  getTimelinePool,
  getAllTimelineGroups,
  getGroupMemberNames,
  isDefaultAdminGroupMember,
  getMyTimelineGroups,
  getPurchaseOrdersByLotNumbers,
  getCuttingHeadersByLotNumbers,
  getZipDoriIssuesByLotNumbers,
  getRgpByLotNumbers,
};
