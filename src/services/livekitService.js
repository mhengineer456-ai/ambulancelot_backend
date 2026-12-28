const { AccessToken } = require('livekit-server-sdk');

function getLiveKitConfig() {
  return {
    url: String(process.env.LIVEKIT_URL || '').trim(),
    apiKey: String(process.env.LIVEKIT_API_KEY || '').trim(),
    apiSecret: String(process.env.LIVEKIT_API_SECRET || '').trim(),
  };
}

function isLiveKitConfigured() {
  const { url, apiKey, apiSecret } = getLiveKitConfig();
  return Boolean(url && apiKey && apiSecret);
}

/**
 * Generates a short-lived LiveKit room access token for a verified call participant.
 */
async function createCallToken({ roomName, userId, fullName }) {
  const { url, apiKey, apiSecret } = getLiveKitConfig();
  if (!url || !apiKey || !apiSecret) {
    return { livekitEnabled: false, url: '', token: '' };
  }

  const at = new AccessToken(apiKey, apiSecret, {
    identity: `user_${userId}`,
    name: String(fullName || `User ${userId}`),
    ttl: '15m',
  });

  at.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });

  const token = await at.toJwt();
  return { livekitEnabled: true, url, token };
}

module.exports = {
  isLiveKitConfigured,
  createCallToken,
};
