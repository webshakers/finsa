import { config } from "./config.js";

export async function sendWhatsAppText(destination: string, text: string) {
  if (!config.whatsappAccessToken || !config.whatsappPhoneNumberId) {
    throw new Error("Kredensial WhatsApp Cloud API belum dikonfigurasi.");
  }

  const response = await fetch(
    `https://graph.facebook.com/${config.whatsappGraphVersion}/${config.whatsappPhoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.whatsappAccessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: destination,
        type: "text",
        text: { preview_url: false, body: text },
      }),
      signal: AbortSignal.timeout(20_000),
    },
  );

  const body = await response.json() as { messages?: Array<{ id: string }>; error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? "WhatsApp menolak pengiriman pesan.");
  const messageId = body.messages?.[0]?.id;
  if (!messageId) throw new Error("WhatsApp tidak mengembalikan ID pesan.");
  return messageId;
}
