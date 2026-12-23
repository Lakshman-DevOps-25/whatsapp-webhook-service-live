const crypto = require('crypto');
const config = require('../config');
const logger = require('../utils/logger');
const responses = require('../views/responses');
const Message = require('../models/Message');
const processor = require('../services/webhookProcessor');
const whatsapp = require('../services/whatsappService');
const messages = require('../services/messageService');

const SENDABLE_TYPES = ['text', 'image', 'video', 'audio', 'document', 'sticker'];

/**
 * Collects the WhatsApp message IDs and status count carried by a webhook payload.
 *
 * @param {object} payload Parsed webhook body sent by Meta.
 * @returns {{ messageIds: string[], statusCount: number }}
 */
function summarizePayload(payload) {
  const values = (payload?.entry || []).flatMap(entry => (entry.changes || []).map(change => change.value || {}));
  return {
    messageIds: [...new Set(values.flatMap(value => (value.messages || []).map(item => item.id)).filter(Boolean))],
    statusCount: values.reduce((count, value) => count + (value.statuses || []).length, 0)
  };
}

/**
 * Stores the messages of a queued webhook event in the MongoDB "messages"
 * collection, then reads them back and logs the outcome for each one.
 *
 * The write itself is done by webhookProcessor, which upserts by waMessageId,
 * so a repeated delivery never creates a second record. If it fails, the event
 * stays in the webhook inbox and server.js retries it every 30 seconds.
 *
 * @param {object} event WebhookEvent document returned by enqueuePayload.
 * @param {{ messageIds: string[], statusCount: number }} summary Result of summarizePayload.
 */
async function storeReceivedMessages(event, { messageIds, statusCount }) {
  try {
    await processor.processEvent(event._id);
    if (!messageIds.length) {
      logger.debug({ eventKey: event.eventKey, statusCount }, 'Webhook event contained no incoming messages to store');
      return;
    }

    const stored = await Message.find({ waMessageId: { $in: messageIds } })
      .select('waMessageId direction messageType sender recipient').lean();
    for (const record of stored) {
      logger.info({
        messageId: record.waMessageId, type: record.messageType, direction: record.direction,
        sender: record.sender, recipient: record.recipient,
        database: Message.db.name, collection: Message.collection.name
      }, 'Received WhatsApp message stored in MongoDB');
    }

    const storedIds = new Set(stored.map(record => record.waMessageId));
    const missingIds = messageIds.filter(id => !storedIds.has(id));
    if (missingIds.length) {
      logger.error({ eventKey: event.eventKey, missingIds }, 'Received WhatsApp messages are not in MongoDB yet; the webhook inbox will retry them');
    }
  } catch (error) {
    logger.error({ eventKey: event.eventKey, messageIds, error: error.message }, 'Could not store received WhatsApp messages; the webhook inbox will retry them');
  }
}

/**
 * GET /webhook
 * Answers Meta's verification handshake when the verify token matches.
 */
exports.verify = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  logger.debug({ mode, tokenMatched: token === config.whatsapp.verifyToken }, 'Received webhook verification request');
  if (mode === 'subscribe' && token === config.whatsapp.verifyToken) return res.status(200).send(challenge);
  return res.sendStatus(403);
};

/**
 * POST /webhook
 * Receives WhatsApp events from Meta, logs them and stores them in MongoDB.
 *
 * 1. Checks the X-Hub-Signature-256 header (401 if it does not match).
 * 2. Saves the raw payload in the webhook inbox (503 if that fails, so Meta redelivers).
 * 3. Returns 200 straight away, because Meta expects a fast response.
 * 4. Stores each message in the "messages" collection and logs the result.
 */
exports.receive = async (req, res) => {
  const signature = req.get('x-hub-signature-256') || '';
  const expected = `sha256=${crypto.createHmac('sha256', config.whatsapp.appSecret).update(req.rawBody || Buffer.alloc(0)).digest('hex')}`;
  const suppliedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  const valid = suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
  logger.debug({ valid, bytes: req.rawBody?.length || 0 }, 'Webhook signature verification completed');
  if (!valid) return res.status(401).send('Invalid signature');

  try {
    const summary = summarizePayload(req.body);
    logger.debug(summary, 'Signed webhook event received');
    const event = await processor.enqueuePayload(req.body, req.rawBody);
    if (!event) throw new Error('Webhook inbox upsert returned no event document');
    const shouldProcess = !event.processedAt;
    res.sendStatus(200);
    if (shouldProcess) setImmediate(() => storeReceivedMessages(event, summary));
    else logger.debug({ eventKey: event.eventKey, ...summary }, 'Webhook event was already stored; skipping duplicate delivery');
  } catch (error) {
    logger.error({
      error: error.message,
      mongoCode: error.code,
      mongoCodeName: error.codeName,
      keyPattern: error.keyPattern
    }, 'Could not persist signed webhook event');
    res.sendStatus(503);
  }
};

/**
 * POST /api/messages
 * Sends a WhatsApp message through the Cloud API, logs it and stores it in MongoDB.
 *
 * Text body:  { "to": "...", "type": "text", "text": "..." }
 * Media body: { "to": "...", "type": "image", "mediaUrl": "https://...", "caption": "...", "filename": "..." }
 *
 * Returns 201 once sent and stored, 400 for bad input, 409 or 502 when WhatsApp
 * rejects the message (logged, not stored, as it has no message ID), and 500 when
 * the message was sent but could not be stored.
 */
exports.send = async (req, res) => {
  const { to, type = 'text' } = req.body || {};
  if (!to || !SENDABLE_TYPES.includes(type)) return responses.error(res, 400, 'A recipient and supported message type are required');

  // Build the Cloud API payload for the requested message type.
  let payload;
  if (type === 'text') {
    if (typeof req.body.text !== 'string') return responses.error(res, 400, 'text is required for a text message');
    payload = { to, type, text: { preview_url: false, body: req.body.text } };
  } else {
    if (!req.body.mediaUrl) return responses.error(res, 400, 'mediaUrl is required for a media message');
    try {
      const mediaUrl = new URL(req.body.mediaUrl);
      if (mediaUrl.protocol !== 'https:') return responses.error(res, 400, 'mediaUrl must use HTTPS');
    } catch {
      return responses.error(res, 400, 'mediaUrl must be a valid HTTPS URL');
    }
    const media = { link: req.body.mediaUrl };
    if (req.body.caption && ['image', 'video', 'document'].includes(type)) media.caption = req.body.caption;
    if (type === 'document' && req.body.filename) media.filename = req.body.filename;
    payload = { to, type, [type]: media };
  }

  // Send first: MongoDB records are keyed by the message ID that WhatsApp returns.
  logger.debug({ type, direction: 'outbound', recipient: to }, 'Sending outbound WhatsApp message');
  let result;
  try {
    result = await whatsapp.sendMessage(payload);
  } catch (error) {
    const providerError = error.response?.data?.error;
    let message = providerError?.message || 'WhatsApp Cloud API request failed';
    if (config.whatsapp.accessToken) message = message.split(config.whatsapp.accessToken).join('[REDACTED]');
    logger.error({
      type, direction: 'outbound', recipient: to,
      upstreamStatus: error.response?.status,
      providerCode: providerError?.code,
      providerSubcode: providerError?.error_subcode,
      fbtraceId: providerError?.fbtrace_id,
      error: message
    }, 'WhatsApp Cloud API rejected or failed the send request');
    const status = Number(providerError?.code) === 131070 ? 409 : 502;
    return responses.error(res, status, message);
  }

  const waMessageId = result.messages?.[0]?.id;
  if (!waMessageId) {
    logger.error({ type, direction: 'outbound', recipient: to }, 'WhatsApp accepted response did not contain a message ID');
    return responses.error(res, 502, 'WhatsApp API response did not include a message ID');
  }

  // Store the sent message. A failure here must not look like a failed send.
  try {
    const mediaRecord = type === 'text' ? undefined : {
      status: 'metadata_only',
      originalFilename: req.body.filename,
      mimeType: req.body.mimeType,
      size: req.body.size,
      failureReason: 'Binary storage disabled while Azure Blob Storage is unavailable'
    };
    await messages.persistMessage({
      waMessageId, direction: 'outbound', sender: config.whatsapp.phoneNumberId, recipient: to,
      timestamp: new Date(), messageType: type, textBody: type === 'text' ? req.body.text : null,
      rawPayload: { request: payload, response: result },
      ...(mediaRecord ? { media: mediaRecord } : {})
    });
  } catch (error) {
    logger.error({ messageId: waMessageId, type, direction: 'outbound', recipient: to, error: error.message }, 'WhatsApp sent the message, but MongoDB persistence failed');
    return responses.error(res, 500, `WhatsApp sent message ${waMessageId}, but it could not be saved to MongoDB. Do not resend; check the database and application logs.`);
  }

  logger.info({
    messageId: waMessageId, type, direction: 'outbound',
    sender: config.whatsapp.phoneNumberId, recipient: to,
    database: Message.db.name, collection: Message.collection.name
  }, 'Sent WhatsApp message stored in MongoDB');
  return responses.ok(res, { messageId: waMessageId, response: result }, 201);
};
