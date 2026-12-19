// =========================================================================
// VERCEL SERVERLESS API: /api/tts (V6.4 - GIỌNG ĐỌC AI NĂNG ĐỘNG CHO HỌC SINH)
// Thay thế giọng chậm rãi cũ bằng giọng trẻ trung, tươi sáng, rõ chữ (Việt & Anh)
// Biến môi trường cần có trên Vercel: GEMINI_API_KEY
// Tùy chọn: GEMINI_TTS_MODEL (mặc định: gemini-2.5-flash-preview-tts)
// =========================================================================

const DEFAULT_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';

const ALLOWED_VOICES = new Set([
  'Leda', 'Puck', 'Zephyr', 'Aoede', 'Kore', 'Fenrir', 'Charon', 'Orus', 'Autonoe', 'Callirrhoe'
]);

const STYLE_VOICE_MAP = {
  cheerful: 'Leda',
  energetic: 'Puck',
  warm: 'Aoede',
  english: 'Kore'
};

function buildPrompt(text, style, lang, speedMode) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (lang === 'en') {
    if (speedMode === 'slow') {
      return `Read the following English sentence clearly and carefully at a slightly slower learner-friendly pace (about 0.85x), articulating final consonants sharply for a middle school student. Do not add extra words:\n"${clean}"`;
    }
    return `Read the following English text naturally with crisp, bright, clear standard English pronunciation at a lively conversational pace for a middle school student. Do not add extra words:\n"${clean}"`;
  }

  if (style === 'energetic') {
    return `Đọc câu tiếng Việt sau bằng giọng trẻ trung, sôi nổi, hào hứng, tốc độ nhanh nhẹn đầy năng lượng như MC đấu trường học tập cổ vũ học sinh lớp 6 (tuyệt đối không đọc chậm rãi hay kéo dài âm cuối, không thêm bớt chữ):\n"${clean}"`;
  }
  if (style === 'warm') {
    return `Đọc câu tiếng Việt sau bằng giọng nữ trẻ miền Bắc ấm áp, tươi sáng, tròn vành rõ chữ, nhịp độ tự nhiên gọn gàng (không đọc chậm chạp hay buồn ngủ, không thêm bớt chữ):\n"${clean}"`;
  }
  // Mặc định: cheerful (tươi vui, nhanh nhẹn kiểu VioEdu / Duolingo)
  return `Đọc câu tiếng Việt sau bằng giọng nữ trẻ miền Bắc tươi vui, nhí nhảnh, thân thiện và nhanh nhẹn như chị gia sư trẻ đang khen ngợi học sinh lớp 6 (nhịp độ hoạt bát, dứt khoát, không lê thê, không thêm bớt chữ):\n"${clean}"`;
}

function pcm16ToWavBuffer(pcmBuf, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuf.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuf]);
}

function extractSampleRate(mimeType) {
  const m = String(mimeType || '').match(/rate=(\d+)/i);
  return m ? (parseInt(m[1], 10) || 24000) : 24000;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      configured: !!apiKey,
      model: DEFAULT_MODEL,
      version: '6.4-lively-tts'
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  if (!apiKey) {
    return res.status(503).json({ ok: false, error: 'Chưa cấu hình GEMINI_API_KEY trên Vercel.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const rawText = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 420);
    if (!rawText) {
      return res.status(400).json({ ok: false, error: 'Thiếu nội dung văn bản cần đọc.' });
    }

    const lang = body.lang === 'en' ? 'en' : 'vi';
    const speedMode = body.speedMode === 'slow' ? 'slow' : 'normal';
    const style = ['warm', 'cheerful', 'energetic'].includes(body.style) ? body.style : 'cheerful';

    let voiceName = String(body.voiceName || '').trim();
    if (!ALLOWED_VOICES.has(voiceName)) {
      voiceName = lang === 'en' ? STYLE_VOICE_MAP.english : (STYLE_VOICE_MAP[style] || 'Leda');
    }

    const promptText = buildPrompt(rawText, style, lang, speedMode);
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const payload = {
      contents: [{ parts: [{ text: promptText }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: voiceName
            }
          }
        }
      }
    };

    const gRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!gRes.ok) {
      const errTxt = await gRes.text().catch(() => '');
      return res.status(gRes.status === 429 ? 429 : 502).json({
        ok: false,
        error: `Gemini TTS HTTP ${gRes.status}`,
        detail: errTxt.slice(0, 220)
      });
    }

    const data = await gRes.json();
    const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const audioPart = parts.find(p => p && p.inlineData && p.inlineData.data);
    if (!audioPart) {
      return res.status(502).json({ ok: false, error: 'Gemini TTS không trả về dữ liệu âm thanh.' });
    }

    const mime = String(audioPart.inlineData.mimeType || 'audio/L16;rate=24000');
    const rawBuf = Buffer.from(audioPart.inlineData.data, 'base64');

    let outBuf = rawBuf;
    let outMime = mime;
    if (/audio\/l16|audio\/pcm/i.test(mime)) {
      outBuf = pcm16ToWavBuffer(rawBuf, extractSampleRate(mime), 1, 16);
      outMime = 'audio/wav';
    }

    res.setHeader('Content-Type', outMime);
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    return res.status(200).send(outBuf);
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
};
