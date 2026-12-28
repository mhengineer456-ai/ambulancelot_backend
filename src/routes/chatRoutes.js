const express = require('express');
const {
  listConversations,
  createConversation,
  getConversationMessages,
  deleteConversation,
  clearChatMessages,
  deleteSingleMessage,
  togglePinMessage,
  toggleReaction,
  sendMessage,
} = require('../controllers/chatController');

const router = express.Router();

router.get('/', listConversations);
router.post('/', createConversation);
router.get('/:id', getConversationMessages);
router.delete('/:id', deleteConversation);
router.delete('/:id/messages', clearChatMessages);
router.delete('/:id/messages/:messageId', deleteSingleMessage);
router.patch('/:id/messages/:messageId/pin', togglePinMessage);
router.post('/:id/messages/:messageId/react', toggleReaction);
router.post('/:id/messages', sendMessage);

module.exports = router;
