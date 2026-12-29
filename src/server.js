require('dotenv').config();
const http = require('node:http');
const app = require('./app');
const { initializeDatabase, dbConfig } = require('./config/db');
const timelineRoutes = require('./routes/timelineRoutes');
const { initCallSocket } = require('./services/callSocketService');
const { startFcmGroupMessageBridge } = require('./services/pushNotificationService');
const { startJobOrderSheetSync } = require('./config/fabricDb');

const PORT = Number(process.env.PORT) || 5000;

async function startServer() {
  try {
    await initializeDatabase();
    console.log(
      `MySQL connected (${dbConfig.host}:${dbConfig.port}, schema: "${dbConfig.database}")`
    );
    timelineRoutes.startBackgroundLotSync(12000);
    timelineRoutes.startScheduledDigestScheduler();
    startFcmGroupMessageBridge();
    startJobOrderSheetSync(30 * 60 * 1000);
    const httpServer = http.createServer(app);
    initCallSocket(httpServer);
    httpServer.listen(PORT, () => {
      console.log(`Backend server + Socket.IO running on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('Failed to initialize MySQL database:', error.message);
    process.exit(1);
  }
}

startServer();
