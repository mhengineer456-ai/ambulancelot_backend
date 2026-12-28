const { Server } = require('socket.io');
const { verifyAuthToken } = require('../utils/auth');

let ioInstance = null;
const onlineSocketsByUser = new Map();

function initCallSocket(httpServer) {
  if (ioInstance) return ioInstance;

  const rawCorsOrigin = process.env.CORS_ORIGIN || 'http://localhost:5173';
  const corsOrigins = rawCorsOrigin
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const corsOrigin = corsOrigins.length <= 1 ? corsOrigins[0] || '*' : corsOrigins;
  ioInstance = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      credentials: true,
    },
    path: '/socket.io',
  });

  ioInstance.use((socket, next) => {
    const token =
      socket.handshake.auth?.token ||
      (typeof socket.handshake.query?.token === 'string' ? socket.handshake.query.token : '');
    const payload = verifyAuthToken(token);
    if (!payload) {
      return next(new Error('Unauthorized'));
    }
    socket.user = { id: Number(payload.id), fullName: payload.fullName || 'User' };
    return next();
  });

  ioInstance.on('connection', (socket) => {
    const userId = socket.user.id;
    socket.join(`user:${userId}`);

    if (!onlineSocketsByUser.has(userId)) {
      onlineSocketsByUser.set(userId, new Set());
    }
    onlineSocketsByUser.get(userId).add(socket.id);

    // Relay P2P WebRTC SDP / ICE fallback when LiveKit is not configured
    socket.on('call:webrtc-offer', (data) => {
      if (!data?.targetUserId) return;
      ioInstance.to(`user:${Number(data.targetUserId)}`).emit('call:webrtc-offer', {
        ...data,
        fromUserId: userId,
      });
    });

    socket.on('call:webrtc-answer', (data) => {
      if (!data?.targetUserId) return;
      ioInstance.to(`user:${Number(data.targetUserId)}`).emit('call:webrtc-answer', {
        ...data,
        fromUserId: userId,
      });
    });

    socket.on('call:webrtc-ice', (data) => {
      if (!data?.targetUserId) return;
      ioInstance.to(`user:${Number(data.targetUserId)}`).emit('call:webrtc-ice', {
        ...data,
        fromUserId: userId,
      });
    });

    // Live group chat rooms for typing indicators and instant reactions
    socket.on('chat:join', (conversationId) => {
      const cid = Number(conversationId);
      if (Number.isInteger(cid) && cid > 0) {
        socket.join(`conv:${cid}`);
      }
    });

    socket.on('chat:leave', (conversationId) => {
      const cid = Number(conversationId);
      if (Number.isInteger(cid) && cid > 0) {
        socket.leave(`conv:${cid}`);
      }
    });

    socket.on('chat:typing', (data) => {
      const cid = Number(data?.conversationId);
      if (!Number.isInteger(cid) || cid <= 0) return;
      socket.to(`conv:${cid}`).emit('chat:typing', {
        conversationId: cid,
        userId,
        fullName: socket.user.fullName,
        isTyping: Boolean(data?.isTyping),
      });
    });

    socket.on('disconnect', () => {
      const set = onlineSocketsByUser.get(userId);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) {
          onlineSocketsByUser.delete(userId);
        }
      }
    });
  });

  return ioInstance;
}

function isUserOnline(userId) {
  const set = onlineSocketsByUser.get(Number(userId));
  return Boolean(set && set.size > 0);
}

function emitToUser(userId, eventName, payload) {
  if (!ioInstance) return;
  ioInstance.to(`user:${Number(userId)}`).emit(eventName, payload);
}

function emitToConversation(conversationId, eventName, payload) {
  if (!ioInstance) return;
  ioInstance.to(`conv:${Number(conversationId)}`).emit(eventName, payload);
}

module.exports = {
  initCallSocket,
  isUserOnline,
  emitToUser,
  emitToConversation,
};
