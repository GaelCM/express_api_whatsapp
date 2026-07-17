import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { verifySignature } from './lib/meta/verify';
import { processWebhookPayload } from './lib/meta/handler';
import { getPhoneNumberInfo, sendTextMessage } from './lib/meta/client';
import {
  listConversations,
  deleteConversation,
  getMessages,
  getConversationById,
  insertMessage,
  updateMessageWaId,
  setMode
} from './db';

dotenv.config();

const app = express();

app.use(cors());

// Middleware para parsear JSON y capturar el body en texto crudo (para validar firmas de webhooks)
app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString('utf-8');
  }
}));

// Servir un index básico
app.get('/', (_req, res) => {
  res.send('WhatsApp Agent API running');
});

// WEBHOOK - META Verification (GET)
app.get('/api/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  console.log('[webhook] GET recibido - mode:', mode, '| token_match:', token === process.env.META_VERIFY_TOKEN);

  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    console.log('[webhook] ✅ Verificación exitosa. Respondiendo challenge:', challenge);
    res.set('Content-Type', 'text/plain');
    res.status(200).send(challenge);
  } else {
    console.warn('[webhook] ❌ Verificación fallida. Token recibido:', token, '| Token esperado:', process.env.META_VERIFY_TOKEN ? '(configurado)' : '(NO configurado en .env)');
    res.status(403).send('forbidden');
  }
});

// WEBHOOK - Receive Messages (POST)
app.post('/api/webhook', (req, res) => {
  const rawBody = (req as any).rawBody || '';
  const sig = req.headers['x-hub-signature-256'] as string | undefined;

  console.log('[webhook] POST recibido - sig presente:', !!sig, '| rawBody length:', rawBody.length);

  const ok = verifySignature(rawBody, sig || null, process.env.META_APP_SECRET || '');
  if (!ok) {
    console.warn('[webhook] ❌ Firma no válida o ausente');
    return res.status(401).send('invalid signature');
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    return res.status(400).send('bad json');
  }

  // Responder 200 OK inmediatamente (Meta requiere respuesta rápida < 10s)
  res.status(200).json({ ok: true });

  // Procesar asíncronamente en background
  processWebhookPayload(payload).catch((err) => {
    console.error('[webhook] Error procesando payload:', err);
  });
});

// CONNECTION STATUS
app.get('/api/connection/status', async (_req, res) => {
  const required = [
    'META_ACCESS_TOKEN',
    'META_PHONE_NUMBER_ID',
    'META_APP_SECRET',
    'META_VERIFY_TOKEN',
  ];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    return res.json({ status: 'missing_config', missing });
  }

  try {
    const info = await getPhoneNumberInfo();
    return res.json({
      status: 'connected',
      phone: info.display_phone_number,
      verified_name: info.verified_name,
      quality: info.quality_rating,
    });
  } catch (err: any) {
    return res.json({ status: 'error', message: String(err?.message ?? err) });
  }
});

// GET CONVERSATIONS
app.get('/api/conversations', async (_req, res) => {
  try {
    const convos = await listConversations();
    res.json(convos);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE CONVERSATION
app.delete('/api/conversations/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  try {
    await deleteConversation(Number(conversationId));
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET MESSAGES
app.get('/api/messages/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  try {
    const msgs = await getMessages(Number(conversationId));
    res.json(msgs);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// SEND MESSAGE (HUMAN)
app.post('/api/messages/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  const id = Number(conversationId);
  const convo = await getConversationById(id);

  if (!convo) {
    return res.status(404).json({ error: 'not found' });
  }

  const { content } = req.body;
  if (!content) {
    return res.status(400).json({ error: 'content required' });
  }

  const messageId = await insertMessage(convo.id, 'human', content, null);

  try {
    const { wa_message_id } = await sendTextMessage(convo.phone, content);
    await updateMessageWaId(messageId, wa_message_id);
    res.json({ ok: true, messageId });
  } catch (err: any) {
    res.status(502).json({
      ok: false,
      messageId,
      error: String(err?.message ?? err),
    });
  }
});

// CHANGE MODE (AI / HUMAN)
app.post('/api/mode/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  try {
    const { mode } = req.body;
    if (mode !== 'AI' && mode !== 'HUMAN') {
      return res.status(400).json({ error: 'Invalid mode' });
    }
    await setMode(Number(conversationId), mode);
    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});