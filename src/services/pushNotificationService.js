const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

let firebaseInitialized = false;
let firebaseApp = null;

function initFirebaseIfConfigured() {
  if (firebaseInitialized) return firebaseApp;
  firebaseInitialized = true;

  try {
    let serviceAccount = null;
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } else if (
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      serviceAccount = {
        projectId: String(process.env.FIREBASE_PROJECT_ID).trim().replace(/[;"']+$/g, ''),
        clientEmail: String(process.env.FIREBASE_CLIENT_EMAIL).trim().replace(/[;"']+$/g, ''),
        privateKey: String(process.env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n'),
      };
    }

    if (serviceAccount) {
      const existing = getApps();
      firebaseApp = existing.length
        ? existing[0]
        : initializeApp({ credential: cert(serviceAccount) });
    }
  } catch (err) {
    console.error('Firebase Admin init skipped:', err.message);
  }
  return firebaseApp;
}

function getApnsConfig() {
  const keyId = String(process.env.APNS_KEY_ID || '').trim();
  const teamId = String(process.env.APNS_TEAM_ID || '').trim();
  const bundleId = String(process.env.IOS_BUNDLE_ID || '').trim();
  let privateKey = String(process.env.APNS_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  const keyPath = String(process.env.APNS_KEY_PATH || '').trim();
  if (!privateKey && keyPath && fs.existsSync(keyPath)) {
    privateKey = fs.readFileSync(keyPath, 'utf8');
  }
  const production = String(process.env.APNS_PRODUCTION || 'false').toLowerCase() === 'true';
  return { keyId, teamId, bundleId, privateKey, production };
}

function createApnsJwt({ keyId, teamId, privateKey }) {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) })
  ).toString('base64url');
  const signingInput = `${header}.${claims}`;
  const sign = crypto.createSign('SHA256');
  sign.update(signingInput);
  const sig = sign.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${signingInput}.${sig}`;
}

async function sendApnsVoipPush(voipToken, payload) {
  const cfg = getApnsConfig();
  if (!cfg.keyId || !cfg.teamId || !cfg.bundleId || !cfg.privateKey || !voipToken) {
    return { sent: false, reason: 'apns_not_configured' };
  }

  const host = cfg.production ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';
  const jwt = createApnsJwt(cfg);

  return new Promise((resolve) => {
    const client = http2.connect(host);
    client.on('error', (err) => resolve({ sent: false, reason: err.message }));

    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${voipToken}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': `${cfg.bundleId}.voip`,
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + 35),
      'content-type': 'application/json',
    });

    req.setEncoding('utf8');
    let body = '';
    let status = 0;
    req.on('response', (headers) => {
      status = Number(headers[':status'] || 0);
    });
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      client.close();
      resolve({ sent: status >= 200 && status < 300, status, body });
    });
    req.write(JSON.stringify(payload));
    req.end();
  });
}

async function sendIncomingCallPush(devices, callPayload) {
  const app = initFirebaseIfConfigured();
  const results = [];

  for (const device of devices || []) {
    if (device.platform === 'android' && device.push_token && app) {
      try {
        await getMessaging(app).send({
          token: device.push_token,
          data: {
            type: 'INCOMING_CALL',
            callId: String(callPayload.callId),
            callerId: String(callPayload.callerId),
            callerName: String(callPayload.callerName),
            callType: String(callPayload.callType),
            roomName: String(callPayload.roomName),
            expiresAt: String(Date.now() + 35000),
          },
          android: {
            priority: 'high',
            ttl: 35000,
          },
        });
        results.push({ deviceId: device.id, platform: 'android', sent: true });
      } catch (err) {
        results.push({ deviceId: device.id, platform: 'android', sent: false, error: err.message });
      }
    } else if (device.platform === 'ios' && device.voip_token) {
      const res = await sendApnsVoipPush(device.voip_token, {
        aps: { 'content-available': 1 },
        type: 'INCOMING_CALL',
        callId: callPayload.callId,
        callerId: callPayload.callerId,
        callerName: callPayload.callerName,
        callType: callPayload.callType,
        roomName: callPayload.roomName,
      });
      results.push({ deviceId: device.id, platform: 'ios', ...res });
    }
  }

  return results;
}

async function sendCallEndedPush(devices, { callId, reason, callerName, callType }) {
  const app = initFirebaseIfConfigured();
  for (const device of devices || []) {
    if (device.platform === 'android' && device.push_token && app) {
      await getMessaging(app)
        .send({
          token: device.push_token,
          data: {
            type: reason === 'missed' ? 'MISSED_CALL' : 'CALL_CANCELLED',
            callId: String(callId),
            callerName: String(callerName || ''),
            callType: String(callType || 'audio'),
          },
          android: { priority: 'high' },
        })
        .catch((err) => console.warn('[FCM] sendCallEndedPush error:', err?.message || err));
    }
  }
}

async function sendNewGroupPush(devices, { lotNumber, groupTitle, conversationId, pendingApproval }) {
  const app = initFirebaseIfConfigured();
  if (!app) return;
  const title = pendingApproval
    ? `Approval Needed: ${groupTitle}`
    : `New Group Created: ${groupTitle}`;
  const body = pendingApproval
    ? `New Lot ${lotNumber} created. Tap to review & approve.`
    : `You were added to Lot ${lotNumber}. Tap to view Timeline & Job Order.`;
  for (const device of devices || []) {
    if ((device.platform === 'android' || device.platform === 'web') && device.push_token) {
      await getMessaging(app)
        .send({
          token: device.push_token,
          notification: {
            title,
            body,
          },
          data: {
            type: pendingApproval ? 'GROUP_APPROVAL_NEEDED' : 'NEW_LOT_GROUP',
            lotNumber: String(lotNumber),
            groupTitle: String(groupTitle),
            conversationId: String(conversationId),
          },
          android: { priority: 'high' },
          webpush: {
            headers: { Urgency: 'high' },
            notification: { icon: '/icon-192.png', badge: '/badge-96.png' },
            fcmOptions: { link: `/?conv=${conversationId}` },
          },
        })
        .catch((err) => console.warn('[FCM] sendNewGroupPush error:', err?.message || err));
    }
  }
}

async function sendGroupMessagePush(
  devices,
  { conversationId, lotNumber, groupTitle, senderName, preview }
) {
  const app = initFirebaseIfConfigured();
  if (!app) return;

  const title = senderName ? `${senderName} • ${groupTitle || `LOT ${lotNumber}`}` : groupTitle || `LOT ${lotNumber}`;
  const body = String(preview || 'New update').slice(0, 140);

  for (const device of devices || []) {
    if ((device.platform === 'android' || device.platform === 'web') && device.push_token) {
      await getMessaging(app)
        .send({
          token: device.push_token,
          notification: { title, body },
          data: {
            type: 'GROUP_MESSAGE',
            conversationId: String(conversationId),
            lotNumber: String(lotNumber || ''),
            groupTitle: String(groupTitle || ''),
          },
          android: { priority: 'high' },
          webpush: {
            headers: { Urgency: 'high' },
            notification: { icon: '/icon-192.png', badge: '/badge-96.png' },
            fcmOptions: { link: `/?conv=${conversationId}` },
          },
        })
        .catch(async (err) => {
          console.warn('[FCM] sendGroupMessagePush error:', err?.message || err);
          if (
            err?.code === 'messaging/registration-token-not-registered' ||
            err?.code === 'messaging/invalid-registration-token'
          ) {
            await getPool()
              .query('UPDATE user_devices SET is_active = 0 WHERE id = ?', [device.id])
              .catch(() => {});
          }
        });
    }
  }
}

const { getPool } = require('../config/db');
const {
  getAllTimelineGroups,
  getGroupMemberNames,
  isDefaultAdminGroupMember,
} = require('../config/timelineDb');
const { realtimeHub } = require('../utils/realtimeHub');

let fcmBridgeStarted = false;

function cleanFcmPreview(content) {
  const s = String(content || '').trim();
  if (s.startsWith('[PHOTO:')) return 'Sent a photo';
  if (s.startsWith('[VIDEO:')) return 'Sent a video';
  if (s.startsWith('[DOC:')) return 'Sent a document';
  if (s.startsWith('[AUDIO:')) return 'Sent a voice message';
  if (s.startsWith('[CALL_LOG:')) return 'Call update';
  return s
    .replace(/\[(?:RGP_INFO|PURCHASE_ORDER|ZIP_DORI_ISSUE|CHALLAN_INFO|STITCHING_STATUS|CUTTING_MATRIX|OVERDUE_ALERT):[\s\S]*$/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140) || 'New lot update';
}

function startFcmGroupMessageBridge() {
  if (fcmBridgeStarted) return;
  fcmBridgeStarted = true;

  realtimeHub.on('new-message', async ({ conversationId, message }) => {
    try {
      if (!initFirebaseIfConfigured() || !message) return;
      const pool = getPool();
      const [convRows] = await pool.query(
        "SELECT id, title, lot_number, group_type, group_approval_status FROM conversations WHERE id = ? AND group_type = 'lot_group' LIMIT 1",
        [conversationId]
      );
      const conv = convRows[0];
      if (!conv) return;

      const lotNumber = String(conv.lot_number || '').trim();
      const isPendingApproval = conv.group_approval_status === 'pending_approval';
      let memberUserIds = [];

      if (lotNumber) {
        const allGroups = await getAllTimelineGroups().catch(() => []);
        const lotGroup = allGroups.find((g) => g.lotNumber === lotNumber);
        if (lotGroup) {
          const memberNames = getGroupMemberNames(lotGroup);
          const [users] = await pool.query('SELECT id, full_name, username, department, position FROM users');
          memberUserIds = users
            .filter((u) => {
              if (message.sender_user_id && Number(u.id) === Number(message.sender_user_id)) {
                return false;
              }
              const fn = String(u.full_name || '').trim().toLowerCase();
              const un = String(u.username || '').trim().toLowerCase();
              if (isPendingApproval) {
                return fn.includes('mohit goyal') || un === 'supervisor27';
              }
              if (isDefaultAdminGroupMember(u)) return true;
              return (fn && memberNames.has(fn)) || (un && memberNames.has(un));
            })
            .map((u) => u.id);
        }
      }

      if (memberUserIds.length === 0) return;

      const placeholders = memberUserIds.map(() => '?').join(', ');
      const [devices] = await pool.query(
        `SELECT id, user_id, platform, push_token
         FROM user_devices
         WHERE user_id IN (${placeholders}) AND is_active = 1 AND push_token IS NOT NULL`,
        memberUserIds
      );
      if (!devices || devices.length === 0) return;

      await sendGroupMessagePush(devices, {
        conversationId,
        lotNumber,
        groupTitle: conv.title,
        senderName: message.sender_name || 'Lot Update',
        preview: cleanFcmPreview(message.content),
      });
    } catch (err) {
      console.error('FCM group message bridge error:', err.message);
    }
  });
}

module.exports = {
  isFirebaseConfigured: () => Boolean(initFirebaseIfConfigured()),
  startFcmGroupMessageBridge,
  sendIncomingCallPush,
  sendCallEndedPush,
  sendNewGroupPush,
  sendGroupMessagePush,
};
