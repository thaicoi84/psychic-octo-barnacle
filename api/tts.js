// api/tts.js — Vercel Serverless Function gọi Gemini 2.5 Flash TTS tạo giọng đọc tiếng Việt truyền cảm (giống Dola AI)
// Đặt file này trong thư mục: api/tts.js trên kho GitHub cùng cấp với index.html
// Cấu hình biến môi trường trên Vercel: GEMINI_API_KEY = <Khóa lấy từ Google AI Studio>

const DEFAULT_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
const ALLOWED_VOICES = new Set(['Aoede', 'Leda', 'Puck', 'Kore', 'Zephyr', 'Fenrir', 'Charon']);

const STYLE_MAP = {
  cheerful: {
    defaultVoice: 'Leda',
    prompt: 'Hãy đọc to, rõ ràng câu tiếng Việt dưới đây với giọng trẻ trung, nhí nhảnh, tươi vui, lên xuống giọng tự nhiên đầy cảm xúc như một trợ lý AI thân thiện đang cổ vũ học sinh. Không thêm bớt từ nào:'
  },
  warm: {
    defaultVoice: 'Aoede',
    prompt: 'Hãy đọc to, rõ ràng câu tiếng Việt dưới đây với giọng nữ ấm áp, dịu dàng, truyền cảm, ngắt nghỉ tự nhiên như cô giáo hoặc người chị thân thiện đang động viên học sinh. Không thêm bớt từ nào:'
  },
  energetic: {
    defaultVoice: 'Puck',
    prompt: 'Hãy đọc to, rõ ràng câu tiếng Việt dưới đây với giọng năng động, hào hứng, rộn ràng và tràn đầy nhiệt huyết cổ vũ học sinh đi thi. Không thêm bớt từ nào:'
  }
};

function pcmToWav(pcmBuffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);            // PCM chunk size
  header.writeUInt16LE(1, 20);             // AudioFormat = 1 (PCM)
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function getApiKey() {
  return (process.env.GEMINI_API_KEY || process.env.TTS_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const apiKey = getApiKey();

  // Kiểm tra trạng thái kết nối từ giao diện web (/api/tts?health=1)
  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      configured: Boolean(apiKey),
      model: DEFAULT_MODEL
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!apiKey) {
    return res.status(503).json({
      ok: false,
      code: 'MISSING_API_KEY',
      error: 'Chưa cấu hình biến môi trường GEMINI_API_KEY trên Vercel.'
    });
  }

  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = {}; }
  }

  const rawText = String(body.text || '').replace(/\s+/g, ' ').trim();
  if (!rawText) {
    return res.status(400).json({ ok: false, error: 'Thiếu nội dung văn bản cần đọc.' });
  }
  const safeText = rawText.slice(0, 420);

  const styleKey = STYLE_MAP[body.style] ? body.style : 'cheerful';
  const styleCfg = STYLE_MAP[styleKey];
  const requestedVoice = String(body.voiceName || '').trim();
  const voiceName = ALLOWED_VOICES.has(requestedVoice) ? requestedVoice : styleCfg.defaultVoice;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    contents: [
      {
        parts: [
          {
            text: `${styleCfg.prompt}\n"${safeText}"`
          }
        ]
      }
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName
          }
        }
      }
    }
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);

    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      return res.status(upstream.status).json({
        ok: false,
        code: upstream.status === 429 ? 'QUOTA_EXCEEDED' : 'UPSTREAM_ERROR',
        status: upstream.status,
        error: errText.slice(0, 300)
      });
    }

    const data = await upstream.json();
    const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const audioPart = parts.find(p => p && p.inlineData && p.inlineData.data);

    if (!audioPart) {
      return res.status(502).json({ ok: false, error: 'Gemini không trả về dữ liệu âm thanh.' });
    }

    const mimeType = String(audioPart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000');
    const rawBytes = Buffer.from(audioPart.inlineData.data, 'base64');

    let outBuffer = rawBytes;
    let outContentType = mimeType;

    // Gemini TTS mặc định trả về PCM 16-bit 24kHz -> đóng gói header WAV chuẩn để phát được trên mọi điện thoại & iOS Safari
    if (/pcm|L16/i.test(mimeType) || !/^audio\/(wav|mpeg|mp3|ogg|mp4|webm)/i.test(mimeType)) {
      const rateMatch = mimeType.match(/rate=(\d+)/i);
      const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
      outBuffer = pcmToWav(rawBytes, sampleRate, 1, 16);
      outContentType = 'audio/wav';
    }

    res.setHeader('Content-Type', outContentType);
    res.setHeader('Content-Length', String(outBuffer.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(outBuffer);
  } catch (err) {
    return res.status(504).json({
      ok: false,
      code: err && err.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_FAILED',
      error: String(err && err.message ? err.message : err)
    });
  }
};
