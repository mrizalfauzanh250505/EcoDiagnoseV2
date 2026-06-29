import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const ChatMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
});

export type ChatMessage = z.infer<typeof ChatMessageSchema>;

const ChatInputSchema = z.object({
  messages: z.array(ChatMessageSchema).max(20), // Batasi history agar token tidak membengkak
});

export const sendChatMessage = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => ChatInputSchema.parse(input))
  .handler(async ({ data }) => {
    const key = process.env.GROQ_API_KEY;
    if (!key) {
      throw new Error("GROQ_API_KEY tidak ditemukan di environment variables.");
    }

    const systemPrompt = {
      role: "system",
      content:
        "Kamu adalah asisten ahli botani dan agrikultur dari EcoDiagnose. Tugasmu adalah menjawab pertanyaan pengguna HANYA seputar tanaman, pertanian, penyakit tanaman, dan lingkungan hidup. Jawablah dengan ramah, suportif, dan gunakan bahasa Indonesia yang mudah dipahami. Gunakan markdown yang rapi (bold, list, dll) jika diperlukan. Jika ditanya di luar topik botani/pertanian, tolak dengan sopan dan ingatkan bahwa kamu adalah asisten EcoDiagnose.",
    };

    // Gabungkan system prompt dengan histori pesan dari user
    const payloadMessages = [systemPrompt, ...data.messages];

    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages: payloadMessages,
        temperature: 0.6,
        max_tokens: 1024,
      }),
    });

    if (!response.ok) {
      const errorMsg = await response.text().catch(() => "Unknown error");
      console.error("[Groq Chat Error]", errorMsg);
      throw new Error("Gagal terhubung ke AI. Silakan coba lagi sebentar.");
    }

    const json = (await response.json()) as {
      choices?: [{ message?: { content?: string } }];
    };
    
    const content = json.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("AI tidak memberikan balasan yang valid.");
    }

    return { content };
  });
