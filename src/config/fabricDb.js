const mysql = require('mysql2/promise');

let fabricPool = null;

function getFabricPool() {
  if (!fabricPool) {
    const url = process.env.FABRIC_DB_URL;
    if (!url) {
      throw new Error('FABRIC_DB_URL is not configured in backend/.env');
    }
    fabricPool = mysql.createPool({
      uri: url,
      allowPublicKeyRetrieval: true,
      waitForConnections: true,
      connectionLimit: 5,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      connectTimeout: 15000,
    });
    const origQuery = fabricPool.query.bind(fabricPool);
    fabricPool.query = async (...args) => {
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
  return fabricPool;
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

async function getCuttingMatrixByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  if (cleanLots.length === 0 || !process.env.FABRIC_DB_URL) {
    return new Map();
  }

  const pool = getFabricPool();
  const placeholders = cleanLots.map(() => '?').join(', ');
  const [rows] = await pool.query(
    `SELECT id, lotNumber, cuttingTable, fabric, style, garmentType, color,
            sizeBreakdown, totalPcs, sizes, matrixData, createdAt, updatedAt
     FROM CuttingMatrixRecords
     WHERE lotNumber IN (${placeholders})
     ORDER BY id DESC`,
    cleanLots
  );

  const byLot = new Map();
  for (const row of rows) {
    const lotKey = String(row.lotNumber || '').trim();
    if (!lotKey || byLot.has(lotKey)) continue;

    const breakdown = parseJsonSafe(row.sizeBreakdown, null) || parseJsonSafe(row.matrixData, []);
    const sizes = parseJsonSafe(row.sizes, []);
    const hasRatio =
      (Array.isArray(breakdown) && breakdown.length > 0) ||
      (Number(row.totalPcs) || 0) > 0;

    if (!hasRatio) continue;

    byLot.set(lotKey, {
      id: row.id,
      lotNumber: lotKey,
      cuttingTable: row.cuttingTable || '',
      fabric: row.fabric || '',
      style: row.style || '',
      garmentType: row.garmentType || '',
      totalPcs: Number(row.totalPcs) || 0,
      sizes: Array.isArray(sizes) ? sizes : [],
      breakdown: Array.isArray(breakdown) ? breakdown : [],
      savedAt: row.updatedAt || row.createdAt || null,
      updatedAt: row.updatedAt,
    });
  }

  return byLot;
}

async function getJobOrdersByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  const byLot = new Map();
  if (cleanLots.length === 0 || !process.env.FABRIC_DB_URL) {
    return byLot;
  }

  const pool = getFabricPool();
  const placeholders = cleanLots.map(() => '?').join(', ');

  // Prefer joborderupdated (synced from Google Sheet with Direct Stitching, Emb, Printing, etc.)
  try {
    const [updatedRows] = await pool.query(
      `SELECT row_index, job_order_no, order_date, fabric, brand, quantity, unit, shade,
              size, party_name, garment_type, section, season, emb, emb_details,
              printing, printing_details, pattern, style, remarks, direct_stitching,
              submitted_by, image_url, lot_number, component, challan_no, priority, status
       FROM joborderupdated
       WHERE lot_number IN (${placeholders})
       ORDER BY row_index DESC`,
      cleanLots
    );

    for (const row of updatedRows) {
      const lotKey = String(row.lot_number || '').trim();
      if (!lotKey || byLot.has(lotKey)) continue;
      byLot.set(lotKey, {
        id: row.row_index,
        jobOrderNo: row.job_order_no || '',
        lotNumber: lotKey,
        fabric: row.fabric || '',
        brand: row.brand || '',
        quantity: row.quantity || '',
        unit: row.unit || '',
        shade: row.shade || '',
        date: row.order_date || '',
        size: row.size || '',
        partyName: row.party_name || '',
        garmentType: row.garment_type || '',
        section: row.section || '',
        season: row.season || '',
        emb: row.emb || '',
        printing: row.printing || '',
        pattern: row.pattern || '',
        style: row.style || '',
        remarks: row.remarks || '',
        directStitching: String(row.direct_stitching || '').trim(),
        imageUrl: row.image_url || '',
        challanNo: row.challan_no || '',
        priority: row.priority || '',
        status: row.status || '',
      });
    }
  } catch {
    // Table may not exist on first boot before ensureJobOrderUpdatedTable runs
  }

  const missingLots = cleanLots.filter((l) => !byLot.has(l));
  if (missingLots.length > 0) {
    const mPh = missingLots.map(() => '?').join(', ');
    const [rows] = await pool.query(
      `SELECT id, jobOrderNo, lotNumber, fabric, brand, quantity, unit, shade,
              date, size, garmentType, section, season, pattern, style, priority
       FROM JobOrders
       WHERE lotNumber IN (${mPh})
       ORDER BY id DESC`,
      missingLots
    );

    for (const row of rows) {
      const lotKey = String(row.lotNumber || '').trim();
      if (!lotKey || byLot.has(lotKey)) continue;
      byLot.set(lotKey, {
        id: row.id,
        jobOrderNo: row.jobOrderNo || '',
        lotNumber: lotKey,
        fabric: row.fabric || '',
        brand: row.brand || '',
        quantity: Number(row.quantity) || 0,
        unit: row.unit || '',
        shade: row.shade || '',
        date: row.date || '',
        size: row.size || '',
        garmentType: row.garmentType || '',
        section: row.section || '',
        season: row.season || '',
        pattern: row.pattern || '',
        style: row.style || '',
        priority: row.priority || '',
        directStitching: '',
      });
    }
  }

  return byLot;
}

const DEFAULT_JOB_ORDER_SHEET_CSV =
  'https://docs.google.com/spreadsheets/d/1fKSwGBIpzWEFk566WRQ4bzQ0anJlmasoY8TwrTLQHXI/export?format=csv&gid=0';

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function ensureJobOrderUpdatedTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS joborderupdated (
      row_index INT PRIMARY KEY,
      job_order_no VARCHAR(80) NULL,
      order_date VARCHAR(60) NULL,
      fabric VARCHAR(160) NULL,
      brand VARCHAR(120) NULL,
      shade TEXT NULL,
      size VARCHAR(255) NULL,
      quantity VARCHAR(60) NULL,
      unit VARCHAR(40) NULL,
      party_name VARCHAR(160) NULL,
      garment_type VARCHAR(120) NULL,
      section VARCHAR(100) NULL,
      season VARCHAR(100) NULL,
      emb VARCHAR(120) NULL,
      emb_details TEXT NULL,
      printing VARCHAR(120) NULL,
      printing_details TEXT NULL,
      pattern VARCHAR(120) NULL,
      style VARCHAR(180) NULL,
      remarks TEXT NULL,
      direct_stitching VARCHAR(40) NULL,
      submitted_by VARCHAR(160) NULL,
      image_url TEXT NULL,
      lot_number VARCHAR(80) NULL,
      component VARCHAR(120) NULL,
      challan_no VARCHAR(120) NULL,
      challan_date VARCHAR(60) NULL,
      priority VARCHAR(60) NULL,
      status VARCHAR(80) NULL,
      order_no VARCHAR(80) NULL,
      raw_json LONGTEXT NULL,
      synced_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_joborderupdated_lot (lot_number),
      INDEX idx_joborderupdated_jo (job_order_no)
    );
  `);
}

let jobOrderSyncRunning = false;
let jobOrderSyncTimer = null;

async function syncJobOrderUpdatedTable() {
  if (jobOrderSyncRunning || !process.env.FABRIC_DB_URL) return { synced: 0 };
  jobOrderSyncRunning = true;
  try {
    const pool = getFabricPool();
    await ensureJobOrderUpdatedTable(pool);

    const sheetUrl = process.env.JOB_ORDER_SHEET_CSV_URL || DEFAULT_JOB_ORDER_SHEET_CSV;
    const res = await fetch(sheetUrl);
    if (!res.ok) {
      throw new Error(`Sheet fetch failed with HTTP ${res.status}`);
    }
    const csvText = await res.text();
    const parsed = parseCsvRows(csvText);
    if (parsed.length < 2) return { synced: 0 };

    const headers = parsed[0].map((h) => String(h || '').trim());
    const idxOf = (name) =>
      headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());

    const col = {
      jo: idxOf('Job Order No'),
      date: idxOf('Date'),
      fabric: idxOf('Fabric'),
      brand: idxOf('Brand'),
      shade: idxOf('Shade'),
      size: idxOf('Size'),
      qty: idxOf('Quantity'),
      unit: idxOf('Unit'),
      party: idxOf('Party Name'),
      garment: idxOf('Garment Type'),
      section: idxOf('Section'),
      season: idxOf('Season'),
      emb: idxOf('Emb'),
      embDetails: idxOf('Emb Details'),
      printing: idxOf('Printing'),
      printingDetails: idxOf('Printing Details'),
      pattern: idxOf('Pattern'),
      style: idxOf('Style'),
      remarks: idxOf('Remarks'),
      directStitching: idxOf('Direct Stitching'),
      submittedBy: idxOf('Submitted By'),
      imageUrl: idxOf('Image URL'),
      lotNumber: idxOf('Lot Number'),
      component: idxOf('Component'),
      challanNo: idxOf('Challan No'),
      challanDate: idxOf('Challan Date'),
      priority: idxOf('Priority'),
      status: idxOf('Status'),
      orderNo: idxOf('Order No.'),
    };

    const batchRows = [];
    for (let i = 1; i < parsed.length; i += 1) {
      const r = parsed[i];
      if (!r || r.length === 0) continue;
      const getVal = (idx) => (idx >= 0 && idx < r.length ? String(r[idx] || '').trim() : '');
      const jobOrderNo = getVal(col.jo);
      const lotNumber = getVal(col.lotNumber);
      if (!jobOrderNo && !lotNumber) continue;

      const rawObj = {};
      headers.forEach((h, hIdx) => {
        if (h) rawObj[h] = r[hIdx] ?? '';
      });

      batchRows.push([
        i + 1,
        jobOrderNo.slice(0, 80),
        getVal(col.date).slice(0, 60),
        getVal(col.fabric).slice(0, 160),
        getVal(col.brand).slice(0, 120),
        getVal(col.shade),
        getVal(col.size).slice(0, 255),
        getVal(col.qty).slice(0, 60),
        getVal(col.unit).slice(0, 40),
        getVal(col.party).slice(0, 160),
        getVal(col.garment).slice(0, 120),
        getVal(col.section).slice(0, 100),
        getVal(col.season).slice(0, 100),
        getVal(col.emb).slice(0, 120),
        getVal(col.embDetails),
        getVal(col.printing).slice(0, 120),
        getVal(col.printingDetails),
        getVal(col.pattern).slice(0, 120),
        getVal(col.style).slice(0, 180),
        getVal(col.remarks),
        getVal(col.directStitching).slice(0, 40),
        getVal(col.submittedBy).slice(0, 160),
        getVal(col.imageUrl),
        lotNumber.slice(0, 80),
        getVal(col.component).slice(0, 120),
        getVal(col.challanNo).slice(0, 120),
        getVal(col.challanDate).slice(0, 60),
        getVal(col.priority).slice(0, 60),
        getVal(col.status).slice(0, 80),
        getVal(col.orderNo).slice(0, 80),
        JSON.stringify(rawObj),
      ]);
    }

    const CHUNK = 250;
    for (let start = 0; start < batchRows.length; start += CHUNK) {
      const slice = batchRows.slice(start, start + CHUNK);
      await pool.query(
        `INSERT INTO joborderupdated (
          row_index, job_order_no, order_date, fabric, brand, shade, size, quantity, unit,
          party_name, garment_type, section, season, emb, emb_details, printing, printing_details,
          pattern, style, remarks, direct_stitching, submitted_by, image_url, lot_number,
          component, challan_no, challan_date, priority, status, order_no, raw_json
        ) VALUES ?
        ON DUPLICATE KEY UPDATE
          job_order_no = VALUES(job_order_no),
          order_date = VALUES(order_date),
          fabric = VALUES(fabric),
          brand = VALUES(brand),
          shade = VALUES(shade),
          size = VALUES(size),
          quantity = VALUES(quantity),
          unit = VALUES(unit),
          party_name = VALUES(party_name),
          garment_type = VALUES(garment_type),
          section = VALUES(section),
          season = VALUES(season),
          emb = VALUES(emb),
          emb_details = VALUES(emb_details),
          printing = VALUES(printing),
          printing_details = VALUES(printing_details),
          pattern = VALUES(pattern),
          style = VALUES(style),
          remarks = VALUES(remarks),
          direct_stitching = VALUES(direct_stitching),
          submitted_by = VALUES(submitted_by),
          image_url = VALUES(image_url),
          lot_number = VALUES(lot_number),
          component = VALUES(component),
          challan_no = VALUES(challan_no),
          challan_date = VALUES(challan_date),
          priority = VALUES(priority),
          status = VALUES(status),
          order_no = VALUES(order_no),
          raw_json = VALUES(raw_json)`,
        [slice]
      );
    }

    console.log(`Synced ${batchRows.length} rows into Fabric DB joborderupdated table.`);
    return { synced: batchRows.length };
  } catch (err) {
    console.error('JobOrder sheet sync error:', err.message);
    return { synced: 0, error: err.message };
  } finally {
    jobOrderSyncRunning = false;
  }
}

const OVERLOCK_KAJBUTTON_SHEET_BASE =
  'https://docs.google.com/spreadsheets/d/1IMhmYlJ3s2PPRgEQs1Ikd4O1OBXK4EYL1oV_-kWAkyg/gviz/tq?tqx=out:csv&sheet=';

async function ensureProcessTable(pool, tableName) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${tableName} (
      row_index INT PRIMARY KEY,
      sheet_timestamp VARCHAR(60) NULL,
      lot_number VARCHAR(80) NULL,
      garment_type VARCHAR(120) NULL,
      fabric VARCHAR(160) NULL,
      style VARCHAR(180) NULL,
      supervisor VARCHAR(120) NULL,
      process_date VARCHAR(60) NULL,
      total_pcs INT NOT NULL DEFAULT 0,
      wip_json LONGTEXT NULL,
      complete_json LONGTEXT NULL,
      total_manpower VARCHAR(40) NULL,
      stitching_supervisor VARCHAR(120) NULL,
      brand VARCHAR(120) NULL,
      process_name VARCHAR(120) NULL,
      reopen VARCHAR(60) NULL,
      reopen_date VARCHAR(60) NULL,
      reopen_process VARCHAR(120) NULL,
      raw_json LONGTEXT NULL,
      synced_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_${tableName}_lot (lot_number)
    );
  `);
}

async function syncSingleProcessSheet(pool, sheetTab, tableName, supervisorCol, dateCol, wipCol, completeCol) {
  const res = await fetch(`${OVERLOCK_KAJBUTTON_SHEET_BASE}${encodeURIComponent(sheetTab)}`);
  if (!res.ok) throw new Error(`${sheetTab} fetch failed (${res.status})`);
  const csvText = await res.text();
  const parsed = parseCsvRows(csvText);
  if (parsed.length < 2) return 0;

  const headers = parsed[0].map((h) => String(h || '').trim());
  const idxOf = (name) => headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());

  const col = {
    ts: idxOf('Timestamp'),
    lot: idxOf('Lot Number'),
    garment: idxOf('Garment Type'),
    fabric: idxOf('Fabric'),
    style: idxOf('Style'),
    sup: idxOf(supervisorCol),
    date: idxOf(dateCol),
    pcs: idxOf('Total Pcs'),
    wip: idxOf(wipCol),
    complete: idxOf(completeCol),
    manpower: idxOf('Total Manpower'),
    stitchSup: idxOf('Stiching Supervisor'),
    brand: idxOf('BRAND'),
    proc: idxOf('Process'),
    reopen: idxOf('REOPEN'),
    reopenDate: idxOf('REOPEN DATE'),
    reopenProc: idxOf('REOPEN FOR WHICH PROCESS'),
  };

  const batchRows = [];
  for (let i = 1; i < parsed.length; i += 1) {
    const r = parsed[i];
    if (!r || r.length === 0) continue;
    const getVal = (idx) => (idx >= 0 && idx < r.length ? String(r[idx] || '').trim() : '');
    const lotNumber = getVal(col.lot);
    if (!lotNumber) continue;

    const rawObj = {};
    headers.forEach((h, hIdx) => {
      if (h) rawObj[h] = r[hIdx] ?? '';
    });

    batchRows.push([
      i + 1,
      getVal(col.ts).slice(0, 60),
      lotNumber.slice(0, 80),
      getVal(col.garment).slice(0, 120),
      getVal(col.fabric).slice(0, 160),
      getVal(col.style).slice(0, 180),
      getVal(col.sup).slice(0, 120),
      getVal(col.date).slice(0, 60),
      Number(getVal(col.pcs)) || 0,
      getVal(col.wip),
      getVal(col.complete),
      getVal(col.manpower).slice(0, 40),
      getVal(col.stitchSup).slice(0, 120),
      getVal(col.brand).slice(0, 120),
      getVal(col.proc).slice(0, 120),
      getVal(col.reopen).slice(0, 60),
      getVal(col.reopenDate).slice(0, 60),
      getVal(col.reopenProc).slice(0, 120),
      JSON.stringify(rawObj),
    ]);
  }

  const CHUNK = 200;
  for (let start = 0; start < batchRows.length; start += CHUNK) {
    const slice = batchRows.slice(start, start + CHUNK);
    await pool.query(
      `INSERT INTO ${tableName} (
        row_index, sheet_timestamp, lot_number, garment_type, fabric, style, supervisor,
        process_date, total_pcs, wip_json, complete_json, total_manpower, stitching_supervisor,
        brand, process_name, reopen, reopen_date, reopen_process, raw_json
      ) VALUES ?
      ON DUPLICATE KEY UPDATE
        sheet_timestamp = VALUES(sheet_timestamp),
        lot_number = VALUES(lot_number),
        garment_type = VALUES(garment_type),
        fabric = VALUES(fabric),
        style = VALUES(style),
        supervisor = VALUES(supervisor),
        process_date = VALUES(process_date),
        total_pcs = VALUES(total_pcs),
        wip_json = VALUES(wip_json),
        complete_json = VALUES(complete_json),
        total_manpower = VALUES(total_manpower),
        stitching_supervisor = VALUES(stitching_supervisor),
        brand = VALUES(brand),
        process_name = VALUES(process_name),
        reopen = VALUES(reopen),
        reopen_date = VALUES(reopen_date),
        reopen_process = VALUES(reopen_process),
        raw_json = VALUES(raw_json)`,
      [slice]
    );
  }
  return batchRows.length;
}

async function syncOverlockAndKajButtonTables() {
  if (!process.env.FABRIC_DB_URL) return { overlock: 0, kajbutton: 0 };
  const pool = getFabricPool();
  await Promise.all([
    ensureProcessTable(pool, 'overlock'),
    ensureProcessTable(pool, 'kajbutton'),
  ]);

  const [ovCount, kbCount] = await Promise.all([
    syncSingleProcessSheet(
      pool,
      'Overlock',
      'overlock',
      'Overlock Supervisor',
      'Overlock Date',
      'WIP Overlock',
      'Overlock Complete'
    ).catch((err) => {
      console.error('Overlock sheet sync error:', err.message);
      return 0;
    }),
    syncSingleProcessSheet(
      pool,
      'KajButton',
      'kajbutton',
      'kajButton Supervisor',
      'KajButton Date',
      'WIP KajButton',
      'KajButton Complete'
    ).catch((err) => {
      console.error('KajButton sheet sync error:', err.message);
      return 0;
    }),
  ]);

  console.log(`Synced Overlock (${ovCount} rows) and KajButton (${kbCount} rows) into Fabric DB.`);
  return { overlock: ovCount, kajbutton: kbCount };
}

async function getOverlockKajButtonByLotNumbers(lotNumbers) {
  const cleanLots = Array.from(
    new Set((lotNumbers || []).map((l) => String(l || '').trim()).filter(Boolean))
  );
  const overlock = new Map();
  const kajbutton = new Map();
  if (cleanLots.length === 0 || !process.env.FABRIC_DB_URL) {
    return { overlock, kajbutton };
  }

  const pool = getFabricPool();
  const ph = cleanLots.map(() => '?').join(', ');

  const readTable = async (tableName, targetMap) => {
    try {
      const [rows] = await pool.query(
        `SELECT row_index, lot_number, supervisor, process_date, total_pcs, wip_json, complete_json, process_name
         FROM ${tableName}
         WHERE lot_number IN (${ph})
         ORDER BY row_index DESC`,
        cleanLots
      );
      for (const r of rows) {
        const lotKey = String(r.lot_number || '').trim();
        if (!lotKey || targetMap.has(lotKey)) continue;
        const wipArr = parseJsonSafe(r.wip_json, []);
        const compArr = parseJsonSafe(r.complete_json, []);
        const isCompleted = Array.isArray(compArr) && compArr.length > 0;
        const isWip = !isCompleted && Array.isArray(wipArr) && wipArr.length > 0;
        targetMap.set(lotKey, {
          lotNumber: lotKey,
          supervisor: r.supervisor || '',
          date: r.process_date || '',
          totalPcs: Number(r.total_pcs) || 0,
          processName: r.process_name || '',
          isCompleted,
          isWip,
        });
      }
    } catch {
      // Table may not exist yet before first sync
    }
  };

  await Promise.all([readTable('overlock', overlock), readTable('kajbutton', kajbutton)]);
  return { overlock, kajbutton };
}

function getNextSheetSyncDelayMs(now = new Date()) {
  const hour = now.getHours();
  // Night (10:00 PM to 8:59 AM): every 2 hours; Day (9:00 AM to 9:59 PM): every 30 minutes
  const isNight = hour >= 22 || hour < 9;
  return isNight ? 2 * 60 * 60 * 1000 : 30 * 60 * 1000;
}

function scheduleNextSheetSync() {
  const delayMs = getNextSheetSyncDelayMs();
  jobOrderSyncTimer = setTimeout(async () => {
    await Promise.all([
      syncJobOrderUpdatedTable(),
      syncOverlockAndKajButtonTables(),
    ]);
    scheduleNextSheetSync();
  }, delayMs);
}

function startJobOrderSheetSync() {
  if (jobOrderSyncTimer) return;
  void Promise.all([
    syncJobOrderUpdatedTable(),
    syncOverlockAndKajButtonTables(),
  ]).finally(() => {
    scheduleNextSheetSync();
  });
}

module.exports = {
  getFabricPool,
  getCuttingMatrixByLotNumbers,
  getJobOrdersByLotNumbers,
  getOverlockKajButtonByLotNumbers,
  syncJobOrderUpdatedTable,
  syncOverlockAndKajButtonTables,
  startJobOrderSheetSync,
};
