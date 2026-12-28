const { verifyAuthToken } = require('../utils/auth');

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  const payload = verifyAuthToken(token);
  if (!payload) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Please sign in to access Ambulance Lot.',
    });
  }

  req.user = payload;
  next();
}

module.exports = {
  requireAuth,
};
