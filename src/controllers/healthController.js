const { getPool } = require('../config/db');

async function getHealth(req, res, next) {
  try {
    const pool = getPool();
    const [rows] = await pool.query('SELECT NOW() AS dbTime');
    res.json({
      status: 'ok',
      service: 'ambulance-lot-backend',
      timestamp: new Date().toISOString(),
      database: {
        engine: 'mysql',
        connected: true,
        time: rows[0].dbTime,
      },
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getHealth,
};
