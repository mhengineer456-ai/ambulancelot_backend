const { EventEmitter } = require('node:events');

class RealtimeHub extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(200);
    this.pendingInvites = new Map();
  }

  emitNewMessage(conversationId, message) {
    this.emit('new-message', { conversationId, message });
  }

  emitMessageUpdated(conversationId, message) {
    this.emit('message-updated', { conversationId, message });
  }

  emitMessageDeleted(conversationId, messageId) {
    this.emit('message-deleted', { conversationId, messageId });
  }

  emitLotNotification(conversationId, payload) {
    this.emit('lot-notification', { conversationId, ...payload });
  }

  emitNewGroupForUser(userId, payload) {
    this.emit('new-group-for-user', { userId, ...payload });
  }

  emitLotUpdate(userId, updatedLots) {
    this.emit('lot-update', { userId, updatedLots });
  }

  emitCallSignal(signal) {
    if (signal.type === 'call-invite') {
      this.pendingInvites.set(signal.conversationId, {
        ...signal,
        expiresAt: Date.now() + 35000,
      });
    } else if (
      signal.type === 'call-end' ||
      signal.type === 'call-reject' ||
      signal.type === 'call-accept'
    ) {
      this.pendingInvites.delete(signal.conversationId);
    }
    this.emit('call-signal', signal);
  }

  getPendingInvitesForUser(userId, allowedConversationIds) {
    const now = Date.now();
    const result = [];
    for (const [cid, invite] of this.pendingInvites.entries()) {
      if (invite.expiresAt < now) {
        this.pendingInvites.delete(cid);
        continue;
      }
      if (invite.fromUserId !== userId && allowedConversationIds.has(cid)) {
        result.push(invite);
      }
    }
    return result;
  }
}

const realtimeHub = new RealtimeHub();

module.exports = {
  realtimeHub,
};
