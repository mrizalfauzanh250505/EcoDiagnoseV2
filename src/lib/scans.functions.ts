import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

const ScanInput = z.object({
  imageDataUrl: z.string().min(20).max(15_000_000),
  save: z.boolean().optional().default(false),
});

const AnalysisSchema = z.object({
  plant_name: z.string(),
  status: z.enum(["sehat", "ringan", "sedang", "berat"]),
  confidence: z.number().min(0).max(100),
  damage_level: z.number().min(0).max(100),
  diagnosis: z.string(),
  treatment: z.array(z.string()),
  prevention: z.array(z.string()),
});

export type AnalysisResult = z.infer<typeof AnalysisSchema>;

// ─────────────────────────────────────────────────────────────
// Groq AI – free tier, vision capable (Llama 4 Scout)
// ─────────────────────────────────────────────────────────────
async function callAI(imageDataUrl: string): Promise<AnalysisResult> {
  const key = process.env.GROQ_API_KEY;
  if (!key)
    throw new Error(
      "GROQ_API_KEY tidak tersedia. Tambahkan ke file .env dan restart server.",
    );

  const systemPrompt =
    "Kamu adalah ahli patologi tanaman. Analisis foto tanaman yang diberikan dan kembalikan diagnosis dalam Bahasa Indonesia. " +
    'Jika gambar bukan tanaman/daun, kembalikan plant_name "Tidak terdeteksi", status "sehat", confidence 0, damage_level 0. ' +
    "PENTING: Kembalikan response HANYA sebagai JSON murni, tanpa markdown atau teks lain.";

  const userPrompt =
    "Analisis foto tanaman ini. Identifikasi spesies, status kesehatan (sehat/ringan/sedang/berat), " +
    "confidence (0-100), damage_level (0-100), diagnosis singkat, 3-5 rekomendasi treatment, dan 3-5 langkah prevention. " +
    'Kembalikan HANYA objek JSON dengan field: plant_name, status, confidence, damage_level, diagnosis, treatment (array string), prevention (array string).';

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: "meta-llama/llama-4-scout-17b-16e-instruct",
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            { type: "text", text: userPrompt },
            { type: "image_url", image_url: { url: imageDataUrl } },
          ],
        },
      ],
      temperature: 0.2,
      max_tokens: 1024,
    }),
  });

  if (!response.ok) {
    let errorMsg = "";
    try {
      const errData = (await response.json()) as { error?: { message?: string } };
      errorMsg = errData?.error?.message ?? "";
    } catch {
      errorMsg = await response.text().catch(() => "");
    }
    console.error(`[Groq] HTTP ${response.status}:`, errorMsg);

    if (response.status === 429)
      throw new Error("Batas penggunaan AI tercapai. Coba lagi sebentar.");
    if (response.status === 401)
      throw new Error(
        "GROQ_API_KEY tidak valid. Pastikan key sudah benar dari https://console.groq.com",
      );
    if (response.status === 400)
      throw new Error(`Permintaan tidak valid: ${errorMsg}`);
    throw new Error(`AI gagal (HTTP ${response.status}): ${errorMsg}`);
  }

  const data = (await response.json()) as {
    choices?: [{ message?: { content?: string } }];
  };
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("AI tidak mengembalikan response. Coba lagi.");

  // Ambil JSON dari response (kadang ada teks pembungkus)
  let jsonStr = content.trim();
  const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (jsonMatch) jsonStr = jsonMatch[0];

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonStr) as Record<string, unknown>;
  } catch {
    console.error("[Groq] Response bukan JSON valid:", content.slice(0, 400));
    throw new Error("AI tidak mengembalikan format yang valid. Coba lagi.");
  }

  // Normalisasi: model kadang mengembalikan 0-1, ubah ke skala 0-100
  if (typeof parsed.confidence === "number" && parsed.confidence <= 1) parsed.confidence *= 100;
  if (typeof parsed.damage_level === "number" && parsed.damage_level <= 1)
    parsed.damage_level *= 100;
  parsed.confidence = Math.max(0, Math.min(100, Number(parsed.confidence) || 0));
  parsed.damage_level = Math.max(0, Math.min(100, Number(parsed.damage_level) || 0));

  return AnalysisSchema.parse(parsed);
}

// Public: tanpa login, tidak menyimpan
export const analyzeScanPublic = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) =>
    z.object({ imageDataUrl: z.string().min(20).max(15_000_000) }).parse(input),
  )
  .handler(async ({ data }) => {
    return callAI(data.imageDataUrl);
  });

// Authenticated: analisis + simpan ke riwayat
export const analyzeAndSaveScan = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => ScanInput.parse(input))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const result = await callAI(data.imageDataUrl);

    let imageUrl = "";
    // Upload gambar ke storage privat
    try {
      const [, base64] = data.imageDataUrl.split(",");
      const mimeMatch = data.imageDataUrl.match(/^data:(image\/[a-z+]+);base64,/);
      const mime = mimeMatch?.[1] ?? "image/jpeg";
      const ext = mime.split("/")[1].replace("jpeg", "jpg");
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const path = `${userId}/${crypto.randomUUID()}.${ext}`;
      const { error: upErr } = await supabase.storage
        .from("scan-images")
        .upload(path, bytes, { contentType: mime, upsert: false });
      if (!upErr) {
        const { data: signed } = await supabase.storage
          .from("scan-images")
          .createSignedUrl(path, 60 * 60 * 24 * 365);
        imageUrl = signed?.signedUrl ?? path;
      }
    } catch (e) {
      console.error("Upload image failed", e);
    }

    const { data: inserted, error } = await supabase
      .from("scans")
      .insert({
        user_id: userId,
        image_url: imageUrl,
        plant_name: result.plant_name,
        status: result.status,
        confidence: result.confidence,
        damage_level: result.damage_level,
        diagnosis: result.diagnosis,
        treatment: result.treatment,
        prevention: result.prevention,
        raw_json: result,
      })
      .select()
      .single();

    if (error) throw new Error(error.message);
    return { result, scan: inserted };
  });

export const listScans = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const { data, error } = await supabase
      .from("scans")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw new Error(error.message);
    return data ?? [];
  });

export const deleteScan = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ id: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { error } = await supabase
      .from("scans")
      .delete()
      .eq("id", data.id)
      .eq("user_id", userId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const dashboardStats = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;
    const [{ data: scans }, { count: bookmarkCount }] = await Promise.all([
      supabase
        .from("scans")
        .select("id, status, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false }),
      supabase
        .from("bookmarks")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId),
    ]);
    const all = scans ?? [];
    const total = all.length;
    const healthy = all.filter((s) => s.status === "sehat").length;
    const diseased = total - healthy;
    return {
      total,
      healthy,
      diseased,
      bookmarks: bookmarkCount ?? 0,
      scans: all,
    };
  });
