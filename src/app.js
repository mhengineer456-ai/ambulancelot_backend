const express = require('express');
const cors = require('cors');
const healthRoutes = require('./routes/healthRoutes');
const authRoutes = require('./routes/authRoutes');
const chatRoutes = require('./routes/chatRoutes');
const unitRoutes = require('./routes/unitRoutes');
const timelineRoutes = require('./routes/timelineRoutes');
const callRoutes = require('./routes/callRoutes');
const deviceRoutes = require('./routes/deviceRoutes');
const { requireAuth } = require('./middleware/authMiddleware');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

const app = express();

const rawCorsOrigin = process.env.CORS_ORIGIN || 'http://localhost:5173';
const corsOrigins = rawCorsOrigin
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const corsOrigin = corsOrigins.length <= 1 ? corsOrigins[0] || '*' : corsOrigins;

app.use(
  cors({
    origin: corsOrigin,
    credentials: true,
  })
);
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

app.get('/', (req, res) => {
  res.json({
    message: 'Ambulance Lot API is running',
    health: '/api/health',
  });
});

app.use('/api/health', healthRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/conversations', requireAuth, chatRoutes);
app.use('/api/units', requireAuth, unitRoutes);
app.use('/api/calls', requireAuth, callRoutes);
app.use('/api/devices', requireAuth, deviceRoutes);
// /api/timeline/stream handles its own token check (EventSource uses ?token=...)
app.use(
  '/api/timeline',
  (req, res, next) => {
    if (req.path === '/stream') return next();
    return requireAuth(req, res, next);
  },
  timelineRoutes
);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
