import {
  wasMessageProcessed,
  markMessageProcessed,
  getOrCreateConversation,
  insertMessage,
  getConversationById,
  getRecentHistory,
  updateMessageWaId
} from "../../db";
import { openai, model } from "../openrouter";
import { SYSTEM_PROMPT } from "../system-prompt";
import { sendTextMessage } from "./client";

export async function processWebhookPayload(payload: any): Promise<void> {
  if (payload?.object !== "whatsapp_business_account") return;
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const value = change.value ?? {};
      // statuses: por ahora solo log
      for (const status of value.statuses ?? []) {
        console.log(`[webhook] status ${status.status} para ${status.id}`);
      }
      const contacts = value.contacts ?? [];
      const nameByPhone = new Map<string, string | null>(
        contacts.map((c: any) => [c.wa_id, c.profile?.name ?? null])
      );
      for (const msg of value.messages ?? []) {
        await handleIncomingMessage(msg, nameByPhone.get(msg.from) ?? null);
      }
    }
  }
}

async function handleIncomingMessage(msg: any, pushName: string | null) {
  if (msg.type !== "text") {
    console.log(`[webhook] tipo no soportado: ${msg.type}`);
    return;
  }

  const waMsgId = msg.id;
  if (await wasMessageProcessed(waMsgId)) {
    console.log(`[webhook] mensaje ${waMsgId} ya procesado, ignorando`);
    return;
  }
  await markMessageProcessed(waMsgId);

  const text = msg.text?.body;
  if (!text) return;

  const phone = msg.from;
  const convo = await getOrCreateConversation(phone, pushName);

  await insertMessage(convo.id, 'user', text, waMsgId);

  const fresh = await getConversationById(convo.id);
  if (!fresh || fresh.mode !== 'AI') {
    return; // Modo manual, no responder
  }

  try {
    const history = await getRecentHistory(fresh.id, 20);
    const messages = [
      { role: "system", content: `${SYSTEM_PROMPT}\n\n[INFO INTERNA] El número de teléfono de este usuario es: ${phone}` },
      ...history.map(m => ({
        role: m.role === 'human' ? 'assistant' : m.role,
        content: m.content
      }))
    ] as any[];

    const tools: any[] = [
      {
        type: "function",
        function: {
          name: "buscarProductosLLM",
          description: "Busca productos en el inventario por nombre y devuelve detalles como precio, stock y sucursal. Útil cuando el cliente pregunta por el precio o disponibilidad de un producto.",
          parameters: {
            type: "object",
            properties: {
              textoBusqueda: {
                type: "string",
                description: "El nombre del producto a buscar (ej. 'laptop', 'cemento')",
              },
              idSucursal: {
                type: "number",
                description: "ID numérico de la sucursal. 1=Vicka, 2=El Amigo, 3=Mi Mercadito. (Obligatorio)",
              }
            },
            required: ["textoBusqueda", "idSucursal"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "crearPedido",
          description: "Crea un pedido en el sistema Hermes una vez que el cliente haya confirmado la lista de productos.",
          parameters: {
            type: "object",
            properties: {
              notas: {
                type: "string",
                description: "Notas adicionales o instrucciones del cliente para el pedido",
              },
              productos: {
                type: "array",
                description: "Lista de productos a incluir en el pedido",
                items: {
                  type: "object",
                  properties: {
                    id_unidad_venta: { type: "number", description: "ID de la unidad de venta del producto" },
                    nombre_producto: { type: "string", description: "Nombre del producto" },
                    cantidad: { type: "number", description: "Cantidad solicitada" },
                    precio_unitario: { type: "number", description: "Precio unitario (precio_venta)" },
                    precio_mayoreo: { type: "boolean", description: "true si aplica precio mayoreo, false si es precio normal" }
                  },
                  required: ["id_unidad_venta", "nombre_producto", "cantidad", "precio_unitario", "precio_mayoreo"]
                }
              }
            },
            required: ["productos"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "buscarCliente",
          description: "Busca si el número de WhatsApp del remitente está registrado como cliente en el sistema. Úsar ANTES de mostrar el resumen del pedido para personalizar el saludo con el nombre del cliente.",
          parameters: {
            type: "object",
            properties: {
              telefono: {
                type: "string",
                description: "El número de teléfono del remitente tal como llega de WhatsApp (ej. '521XXXXXXXXXX')",
              }
            },
            required: ["telefono"],
          },
        },
      }
    ];

    const startTime = Date.now();
    const MAX_TOOL_ROUNDS = 6; // Evitar loops infinitos
    let roundCount = 0;

    let completion = await openai.chat.completions.create({
      model: model,
      messages: messages,
      tools: tools,
    });

    let responseMessage = completion.choices[0]?.message;

    // Agentic loop: seguir ejecutando tools hasta que el modelo genere una respuesta de texto
    while (responseMessage?.tool_calls && responseMessage.tool_calls.length > 0 && roundCount < MAX_TOOL_ROUNDS) {
      roundCount++;
      messages.push(responseMessage); // Agregar el mensaje del assistant con los tool_calls

      // Procesar TODAS las tool calls de esta ronda (pueden ser paralelas)
      for (const toolCall of responseMessage.tool_calls) {
        const tc = toolCall as any;
        if (tc.function?.name === "buscarProductosLLM") {
          const args = JSON.parse(tc.function.arguments);
          console.log(`[webhook][ronda ${roundCount}] Ejecutando tool buscarProductosLLM con args:`, args);

          try {
            const apiUrl = 'https://elamigos-elamigosapi.xj7zln.easypanel.host';
            const queryParams = new URLSearchParams({ texto: args.textoBusqueda });
            if (args.idSucursal) queryParams.append('idSucursal', args.idSucursal.toString());

            const res = await fetch(`${apiUrl}/api/productos/buscarLLM?${queryParams.toString()}`, {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6NywiaWF0IjoxNzc4ODYyNDM1fQ.F5LCAIsHw2PKlJVnaXNlAX5mDhUicLvACopOvqkxbnE`
              }
            });
            let toolResult = "";

            if (res.ok) {
              const data = await res.json();
              console.log(`[webhook] API OK (Status ${res.status}). Datos recibidos:`, JSON.stringify(data).substring(0, 300) + '...');
              toolResult = JSON.stringify(data);
            } else {
              const errorText = await res.text();
              console.error(`[webhook] API ERROR (Status ${res.status}):`, errorText);
              toolResult = JSON.stringify({ error: "No se pudieron encontrar productos" });
            }

            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: toolResult,
            } as any);

          } catch (e) {
            console.error("[webhook] Error ejecutando tool fetch:", e);
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: JSON.stringify({ error: "Error de conexión con la API" }),
            } as any);
          }
        } else if (tc.function?.name === "crearPedido") {
          const args = JSON.parse(tc.function.arguments);
          // HOTFIX: Asegurarnos de que precio_mayoreo sea un booleano para no crashear la BD de Hermes
          if (args.productos && Array.isArray(args.productos)) {
            args.productos = args.productos.map((p: any) => ({
              ...p,
              precio_mayoreo: typeof p.precio_mayoreo === 'boolean' ? p.precio_mayoreo : false
            }));
          }
          console.log(`[webhook][ronda ${roundCount}] Ejecutando tool crearPedido con args:`, args);

          try {
            const apiUrl = 'https://elamigos-elamigosapi.xj7zln.easypanel.host';
            const res = await fetch(`${apiUrl}/api/hermesbot/crearPedido`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6NywiaWF0IjoxNzc4ODYyNDM1fQ.F5LCAIsHw2PKlJVnaXNlAX5mDhUicLvACopOvqkxbnE`
              },
              body: JSON.stringify({ ...args, telefonoRemitente: phone })
            });
            let toolResult = "";

            if (res.ok) {
              const data = await res.json();
              console.log(`[webhook] API OK (Status ${res.status}). Datos recibidos:`, data);
              toolResult = JSON.stringify(data);
            } else {
              const errorText = await res.text();
              console.error(`[webhook] API ERROR (Status ${res.status}):`, errorText);
              toolResult = JSON.stringify({ error: "No se pudo crear el pedido" });
            }

            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: toolResult,
            } as any);

          } catch (e) {
            console.error("[webhook] Error ejecutando tool fetch para crearPedido:", e);
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: JSON.stringify({ error: "Error de conexión al crear el pedido" }),
            } as any);
          }
        } else if (tc.function?.name === "buscarCliente") {
          const args = JSON.parse(tc.function.arguments);
          console.log(`[webhook][ronda ${roundCount}] Ejecutando tool buscarCliente con args:`, args);

          try {
            const apiUrl = 'https://elamigos-elamigosapi.xj7zln.easypanel.host';
            const queryParams = new URLSearchParams({ telefono: args.telefono });
            const res = await fetch(`${apiUrl}/api/hermesbot/buscarCliente?${queryParams.toString()}`, {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6NywiaWF0IjoxNzc4ODYyNDM1fQ.F5LCAIsHw2PKlJVnaXNlAX5mDhUicLvACopOvqkxbnE`
              }
            });
            let toolResult = "";

            if (res.ok) {
              const data = await res.json();
              console.log(`[webhook] API OK (Status ${res.status}). Datos recibidos:`, data);
              toolResult = JSON.stringify(data);
            } else {
              const errorText = await res.text();
              console.error(`[webhook] API ERROR (Status ${res.status}):`, errorText);
              toolResult = JSON.stringify({ error: "No se pudo buscar el cliente" });
            }

            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: toolResult,
            } as any);

          } catch (e) {
            console.error("[webhook] Error ejecutando tool fetch para buscarCliente:", e);
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: JSON.stringify({ error: "Error de conexión al buscar el cliente" }),
            } as any);
          }
        }
      }

      // Siguiente ronda: llamar al LLM con los resultados de tools
      console.log(`[webhook] Ronda ${roundCount} de tools completada, consultando al LLM de nuevo...`);
      completion = await openai.chat.completions.create({
        model: model,
        messages: messages,
        tools: tools,
      });
      responseMessage = completion.choices[0]?.message;
    }

    if (roundCount >= MAX_TOOL_ROUNDS) {
      console.warn(`[webhook] Se alcanzó el límite de ${MAX_TOOL_ROUNDS} rondas de tools`);
    }

    const reply = responseMessage?.content || "Lo siento, ocurrió un error procesando tu solicitud.";
    console.log(`[webhook] LLM respondió en ${Date.now() - startTime}ms`);

    const localMsgId = await insertMessage(convo.id, 'assistant', reply, null);

    const { wa_message_id } = await sendTextMessage(phone, reply);
    await updateMessageWaId(localMsgId, wa_message_id);
    console.log(`[webhook] enviado a ${phone} (wamid: ${wa_message_id})`);

  } catch (error) {
    console.error("[webhook] Error procesando mensaje AI:", error);
  }
}
