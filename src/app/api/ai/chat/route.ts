import { NextRequest } from 'next/server';
import * as XLSX from 'xlsx';
import { PDFParse } from 'pdf-parse';
import { createWorker } from 'tesseract.js';
import { getDbClient } from '@/db';
import { ApiResponse } from '@/backend/lib/api-response';
import { withAuth } from '@/backend/lib/auth';
import axios from 'axios';

const DOCUMENT_CACHE_TTL_MS = 10 * 60 * 1000;

interface CachedDocument {
  fileName: string;
  content: string;
  base64?: string;
  mimeType?: string;
  cachedAt: number;
}

const sessionDocumentCache = new Map<string, CachedDocument>();

function sanitizeFileName(fileName: string): string {
  const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase() : 'file';
  return `dokumen.${extension}`;
}

function getCachedDocument(sessionId: string): CachedDocument | null {
  const cached = sessionDocumentCache.get(sessionId);
  if (!cached) return null;
  if (Date.now() - cached.cachedAt > DOCUMENT_CACHE_TTL_MS) {
    sessionDocumentCache.delete(sessionId);
    return null;
  }
  return cached;
}

export const POST = withAuth(async (request: Request, sessionUser: any) => {
  try {
    const dbType = request.headers.get('x-db-type') || 'sandbox';
    const dbConfig = request.headers.get('x-db-config');
    const db = getDbClient(dbType, dbConfig);
    const user = await db.users.findByUsername(sessionUser.username);
    if (!user) {
      return ApiResponse.error('Akun tidak ditemukan di database.', null, 404);
    }

    const formData = await request.formData();
    const message = (formData.get('message') as string) || '';
    const rawMode = ((formData.get('mode') as string) || '').toLowerCase();

    // Deteksi provider lokal (Ollama) berdasarkan base URL
    const isLocalProvider = /localhost|127\.0\.0\.1/i.test(process.env.AI_BASE_URL || '');
    const mode: 'fast' | 'reasoning' = rawMode === 'reasoning' ? 'reasoning' : 'fast';
    const file = formData.get('file') as File | null;
    const sessionId = (formData.get('sessionId') as string) || user.username || 'default';
    
    const historyRaw = (formData.get('history') as string) || '[]';
    let history: { role: string; content: string }[] = [];
    try {
      history = JSON.parse(historyRaw);
    } catch {
      history = [];
    }

    if (!message && !file && history.length === 0) {
      return ApiResponse.error('Pesan, file, atau riwayat tidak boleh kosong.', null, 400);
    }

    let extractedTextFromFile = '';
    let fileNameUsed = '';
    let imageBase64 = '';
    let imageMimeType = '';

    // Ekstraksi File dan simpan ke Cache Memory
    if (file) {
      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      fileNameUsed = file.name.toLowerCase();

      if (fileNameUsed.endsWith('.xlsx') || fileNameUsed.endsWith('.xls') || fileNameUsed.endsWith('.csv')) {
        const workbook = XLSX.read(buffer, { type: 'buffer' });
        let excelContent = '';
        workbook.SheetNames.forEach((sheetName) => {
          const worksheet = workbook.Sheets[sheetName];
          const jsonData = XLSX.utils.sheet_to_json(worksheet);
          excelContent += `--- SHEET: ${sheetName} ---\n` + JSON.stringify(jsonData, null, 2) + '\n\n';
        });
        extractedTextFromFile = excelContent;
      } else if (fileNameUsed.endsWith('.pdf')) {
        const parser = new PDFParse({ data: buffer });
        try {
          const pdfData = await parser.getText();
          extractedTextFromFile = pdfData.text;
        } finally {
          await (parser as any).destroy?.();
        }
      } else if (file.type.startsWith('image/')) {
        // Simpan gambar sebagai Base64 untuk dikirim langsung ke AI Vision
        imageBase64 = buffer.toString('base64');
        imageMimeType = file.type;
        
        // Tetap jalankan OCR sebagai cadangan teks
        const worker = await createWorker('ind');
        const ret = await worker.recognize(buffer);
        extractedTextFromFile = ret.data.text;
        await worker.terminate();
      } else {
        extractedTextFromFile = buffer.toString('utf-8');
      }

      sessionDocumentCache.set(sessionId, {
        fileName: file.name,
        content: extractedTextFromFile,
        base64: imageBase64,
        mimeType: imageMimeType,
        cachedAt: Date.now()
      });
    } else {
      const cachedDoc = getCachedDocument(sessionId);
      if (cachedDoc) {
        extractedTextFromFile = cachedDoc.content;
        fileNameUsed = cachedDoc.fileName;
        imageBase64 = cachedDoc.base64 || '';
        imageMimeType = cachedDoc.mimeType || '';
      }
    }

    const MODE_CONFIG = {
      fast: {
        model: process.env.AI_MODEL_FAST || process.env.AI_MODEL || 'openai/gpt-4o-mini',
        temperature: 0.2,
        maxTokens: 1500,
        maxDocChars: 4000,
        historyTurns: 2,
        instruction: 'MODE AKTIF: FAST (Mode Cepat).\nTUJUAN: Ekstraksi dan rangkuman instan dari dokumen.\nATURAN MODE INI:\n1. Jawab CEPAT dan LANGSUNG ke inti. Tanpa perkenalan, tanpa basa-basi.\n2. Fokus pada EKSTRAKSI: sebutkan angka, nama, tanggal, unit kerja, dan status penting apa adanya dalam bentuk poin atau tabel Markdown ringkas.\n3. Berikan RANGKUMAN 1-3 kalimat paling atas dengan judul "### Ringkasan".\n4. Jangan menguraikan langkah penalaran internal. Pendek dan padat.'
      },
      reasoning: {
        model: process.env.AI_MODEL_REASONING || process.env.AI_MODEL || 'openai/gpt-4o-mini',
        temperature: 0.5,
        maxTokens: 4000,
        maxDocChars: 12000,
        historyTurns: 6,
        instruction: 'MODE AKTIF: REASONING (Mode Penalaran Mendalam).\nTUJUAN: Analisis komprehensif dengan penalaran bertahap.\nATURAN MODE INI:\n1. Analisis SECARA MENYELURUH dan lintas potongan: hubungkan antar tabel, periode, unit kerja, serta anomali yang saling berkaitan.\n2. WAJIB memakai struktur jawaban berikut:\n   ### Ringkasan Eksekutif\n   ### Langkah Penalaran (Tahap 1, Tahap 2, dst. sertai angka yang melandasi tiap langkah)\n   ### Temuan Kunci\n   ### Anomali dan Risiko\n   ### Kesimpulan\n   ### Rekomendasi Tindakan\n3. Bandingkan data secara kuantitatif (selisih, persentase, rasio, tren antar periode) bila angka tersedia.\n4. Sourcing WAJIB: setiap temuan penting disebut sumbernya (nama sheet atau tabel, kolom, atau bagian dokumen tempat angka itu berada).'
      }
    } as const;

    const activeMode = MODE_CONFIG[mode];

    let processedDocumentText = extractedTextFromFile;
    if (processedDocumentText.length > activeMode.maxDocChars) {
      processedDocumentText = processedDocumentText.slice(0, activeMode.maxDocChars) + '\n\n...[Sisa teks dipotong untuk menjaga performa]...';
    }

    let finalPrompt = message;
    if (processedDocumentText) {
      finalPrompt = `[DOKUMEN TERLAMPIR: ${sanitizeFileName(fileNameUsed)}]\n=== ISI DOKUMEN/TEKS OCR ===\n${processedDocumentText}\n===================\n\n[PERTANYAAN USER]: ${message}\n\nTugasmu: ${mode === 'fast' ? 'Ekstrak informasi kunci dan berikan rangkuman singkat secara instan.' : 'Lakukan analisis komprehensif tahap demi tahap.'}`;
    }

    const selectedModel = activeMode.model;
    
    const systemPrompt = `Kamu adalah Asisten Analitik AI SIDATA Kementerian Keuangan. Kamu sangat teliti, kritis, dan berpatokan murni pada data.

${activeMode.instruction}

ATURAN MUTLAK ANALISIS DOKUMEN:
1. BACA DENGAN TELITI: Jangan terburu-buru menyimpulkan. Analisis setiap baris, tabel, gambar, dan keterangan dalam dokumen terlampir.
2. BERPIKIR TAHAP DEMI TAHAP (Chain of Thought): Uraikan temuanmu secara terstruktur sebelum memberikan kesimpulan akhir.
3. KETAT PADA FAKTA: Jawabanmu WAJIB 100% didasarkan HANYA pada informasi di dalam dokumen atau gambar.
4. BAHASA INDONESIA BAKU: Wajib gunakan Bahasa Indonesia yang profesional dan lugas. Gunakan format Markdown.

BATASAN LINGKUP PERTANYAAN (WAJIB DITEGAKKAN):
1. Kamu HANYA boleh menjawab pertanyaan yang berkaitan dengan Kementerian Keuangan SIDATA.
2. Pertanyaan di luar lingkup tersebut (pekerjaan rumah, tugas sekolah/kuliah, hubungan asmara, makanan, recepti, pemrograman umum, hiburan, olahraga, berita umum, dsb.) TIDAK BOLEH dijawab.
3. Jika pertanyaan di luar lingkup tersebut, jawab singkat dan tegas dalam Bahasa Indonesia:
   "Maaf, saya hanya dapat membantu pertanyaan seputar Kementerian Keuangan."
4. Jangan mengarang jawaban di luar lingkup tersebut, dan jangan memberi saran alternatif di luar topik.`;

    // Cek apakah ada gambar yang harus dikirim menggunakan format Multimodal (Vision API)
    // Model lokal (Ollama) umumnya text-only; kirim gambar hanya ke provider cloud.
    // Untuk lokal, OCR (tesseract) sudah mengekstrak teks dari gambar.
    let userMessageContent: any = finalPrompt;
    if (imageBase64 && !isLocalProvider) {
      userMessageContent = [
        { type: "text", text: finalPrompt },
        { type: "image_url", image_url: { url: `data:${imageMimeType};base64,${imageBase64}` } }
      ];
    }

    const openRouterMessages = [
      { role: 'system', content: systemPrompt },
      ...history.slice(-activeMode.historyTurns),
      { role: 'user', content: userMessageContent }
    ];

    let responseText = '';
    const aiBaseUrl = process.env.AI_BASE_URL || 'https://openrouter.ai/api/v1';

    // Header dinamis: Ollama (lokal) tidak butuh API key / header OpenRouter
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (process.env.AI_API_KEY) {
      requestHeaders['Authorization'] = `Bearer ${process.env.AI_API_KEY}`;
    }
    if (!isLocalProvider) {
      requestHeaders['HTTP-Referer'] = 'http://localhost:3000';
      requestHeaders['X-Title'] = 'SIDATA App';
    }

    try {
      const aiResponse = await axios.post(`${aiBaseUrl}/chat/completions`, {
        model: selectedModel,
        messages: openRouterMessages,
        temperature: activeMode.temperature,
        max_tokens: activeMode.maxTokens,
      }, {
        headers: requestHeaders,
        timeout: isLocalProvider ? 300000 : 900000
      });

      responseText = aiResponse.data.choices[0]?.message?.content || 'Tidak ada respon dari model.';
      responseText = responseText.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

    } catch (aiError: any) {
       if (aiError.code === 'ECONNABORTED') {
         throw new Error('API timeout melebihi waktu yang ditentukan.');
       }
       const errorMessage = aiError.response?.data?.error?.message || aiError.message;
       throw new Error(`${isLocalProvider ? 'Ollama (Lokal)' : 'OpenRouter'} Error: ${errorMessage}`);
    }

    return ApiResponse.success(responseText, 'AI assistant query executed successfully');

  } catch (error: any) {
    console.error('API /api/chat Error Details:', error);
    return ApiResponse.error(error.message || 'Internal Server Error', error, 500);
  }
});