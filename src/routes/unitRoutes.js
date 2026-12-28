const express = require('express');
const { getPool } = require('../config/db');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const pool = getPool();
    const [units] = await pool.query(
      'SELECT id, unit_code, bay_code, unit_type, status, location_note, updated_at FROM ambulance_units ORDER BY bay_code ASC'
    );
    res.json({ units });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
