import pg, { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const pool = new Pool({
    user: process.env.PG_USER,
    host: process.env.PG_HOST,
    database: process.env.PG_DATABASE,
    password: process.env.PG_PASSWORD,
    port: Number(process.env.PG_PORT),
    ssl: false
});

pool.connect().then(() => {
    console.log("Database conectada correctamente");
    initializeDatabase();
}).catch((err) => {
    console.log(err);
    console.log("Error al conectarse con la database")
});

export interface Conversation {
  id: number;
  phone: string;
  name: string | null;
  mode: 'AI' | 'HUMAN';
  last_message_at: number | null;
  created_at: number;
}

export interface Message {
  id: number;
  conversation_id: number;
  role: 'user' | 'assistant' | 'human';
  content: string;
  wa_message_id: string | null;
  created_at: number;
}

export interface ConversationListItem extends Conversation {
  last_message_preview: string | null;
}

async function initializeDatabase() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS wa_conversations (
        id SERIAL PRIMARY KEY,
        phone VARCHAR(50) UNIQUE NOT NULL,
        name VARCHAR(255),
        mode VARCHAR(10) CHECK(mode IN ('AI','HUMAN')) NOT NULL DEFAULT 'AI',
        last_message_at BIGINT,
        created_at BIGINT NOT NULL DEFAULT extract(epoch from now())::bigint
      );

      CREATE TABLE IF NOT EXISTS wa_messages (
        id SERIAL PRIMARY KEY,
        conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
        role VARCHAR(20) CHECK(role IN ('user','assistant','human')) NOT NULL,
        content TEXT NOT NULL,
        wa_message_id VARCHAR(255),
        created_at BIGINT NOT NULL DEFAULT extract(epoch from now())::bigint
      );

      CREATE TABLE IF NOT EXISTS wa_processed_webhook_messages (
        wa_message_id VARCHAR(255) PRIMARY KEY,
        processed_at BIGINT NOT NULL DEFAULT extract(epoch from now())::bigint
      );
    `);

    // Crear índices por separado para evitar errores en ciertas versiones de Postgres
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_wa_messages_conv ON wa_messages(conversation_id, created_at)
    `);
    
    // Crear índice único condicional
    try {
      await client.query(`
        CREATE UNIQUE INDEX idx_wa_messages_wa_id ON wa_messages(wa_message_id) WHERE wa_message_id IS NOT NULL
      `);
    } catch (e: any) {
      // Si ya existe, ignoramos el error
      if (!e.message?.includes("already exists")) {
        throw e;
      }
    }

    console.log("Tablas y índices del sistema de WhatsApp inicializados correctamente.");
  } catch (err) {
    console.error("Error al inicializar las tablas de la base de datos:", err);
  } finally {
    client.release();
  }
}

export async function getOrCreateConversation(phone: string, name?: string | null): Promise<Conversation> {
  const existingRes = await pool.query('SELECT * FROM wa_conversations WHERE phone = $1', [phone]);
  const existing = existingRes.rows[0] as Conversation | undefined;

  if (existing) {
    if (name && existing.name !== name) {
      await pool.query('UPDATE wa_conversations SET name = $1 WHERE id = $2', [name, existing.id]);
      return { ...existing, name };
    }
    return existing;
  }

  const insertRes = await pool.query(
    'INSERT INTO wa_conversations (phone, name) VALUES ($1, $2) RETURNING *',
    [phone, name ?? null]
  );
  return insertRes.rows[0] as Conversation;
}

export async function getConversationById(id: number): Promise<Conversation | undefined> {
  const res = await pool.query('SELECT * FROM wa_conversations WHERE id = $1', [id]);
  return res.rows[0] as Conversation | undefined;
}

export async function insertMessage(
  conversationId: number,
  role: 'user' | 'assistant' | 'human',
  content: string,
  waMessageId?: string | null
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insertRes = await client.query(
      `INSERT INTO wa_messages (conversation_id, role, content, wa_message_id, created_at)
       VALUES ($1, $2, $3, $4, extract(epoch from now())::bigint) RETURNING id`,
      [conversationId, role, content, waMessageId ?? null]
    );
    await client.query(
      `UPDATE wa_conversations SET last_message_at = extract(epoch from now())::bigint WHERE id = $1`,
      [conversationId]
    );
    await client.query('COMMIT');
    return insertRes.rows[0].id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function updateMessageWaId(messageId: number, waMessageId: string): Promise<void> {
  await pool.query('UPDATE wa_messages SET wa_message_id = $1 WHERE id = $2', [waMessageId, messageId]);
}

export async function getMessages(conversationId: number, limit = 50): Promise<Message[]> {
  const res = await pool.query(
    'SELECT * FROM wa_messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT $2',
    [conversationId, limit]
  );
  // Postgres devuelve los tipos bigint como strings, los mapeamos a numbers si es necesario
  return res.rows.map(row => ({
    ...row,
    created_at: Number(row.created_at)
  })) as Message[];
}

export async function getRecentHistory(conversationId: number, limit = 20): Promise<Message[]> {
  const res = await pool.query(
    'SELECT * FROM wa_messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT $2',
    [conversationId, limit]
  );
  const msgs = res.rows.map(row => ({
    ...row,
    created_at: Number(row.created_at)
  })) as Message[];
  return msgs.reverse();
}

export async function setMode(conversationId: number, mode: 'AI' | 'HUMAN'): Promise<void> {
  await pool.query('UPDATE wa_conversations SET mode = $1 WHERE id = $2', [mode, conversationId]);
}

export async function listConversations(): Promise<ConversationListItem[]> {
  const res = await pool.query(`
    SELECT c.*,
           (SELECT content FROM wa_messages m WHERE m.conversation_id = c.id ORDER BY created_at DESC LIMIT 1) as last_message_preview
    FROM wa_conversations c
    ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC
  `);
  return res.rows.map(row => ({
    ...row,
    created_at: Number(row.created_at),
    last_message_at: row.last_message_at ? Number(row.last_message_at) : null
  })) as ConversationListItem[];
}

export async function deleteConversation(id: number): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM wa_messages WHERE conversation_id = $1', [id]);
    await client.query('DELETE FROM wa_conversations WHERE id = $1', [id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function wasMessageProcessed(waMessageId: string): Promise<boolean> {
  const res = await pool.query('SELECT 1 FROM wa_processed_webhook_messages WHERE wa_message_id = $1', [waMessageId]);
  return res.rowCount !== null && res.rowCount > 0;
}

export async function markMessageProcessed(waMessageId: string): Promise<void> {
  await pool.query(
    'INSERT INTO wa_processed_webhook_messages (wa_message_id, processed_at) VALUES ($1, extract(epoch from now())::bigint) ON CONFLICT (wa_message_id) DO NOTHING',
    [waMessageId]
  );
}

export default pool;