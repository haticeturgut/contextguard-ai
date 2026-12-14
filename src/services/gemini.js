import { fetch } from '@forge/api';


const GEMINI_MODELS = ['gemini-3.5-flash-lite'];
const geminiEndpoint = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const MAX_ATTEMPTS_PER_MODEL = 2;
const RETRY_BASE_DELAY_MS = 1000;
const RETRYABLE_STATUS_CODES = new Set([503, 429]);

const MAX_PAGE_CHARS = 30000;
const MAX_COMMENTS = 30;
const MAX_COMMENT_CHARS = 1500;
const MAX_DESCRIPTION_CHARS = 6000;


const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    action: { type: 'STRING', enum: ['UPDATE', 'CREATE'] },
    conflicts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          old_rule: { type: 'STRING' },
          new_rule: { type: 'STRING' },
          reason: { type: 'STRING' },
        },
        required: ['old_rule', 'new_rule', 'reason'],
      },
    },
    updated_content: { type: 'STRING' },
    decision_summary: { type: 'STRING' },
  },
  required: ['action', 'conflicts', 'updated_content', 'decision_summary'],
  propertyOrdering: ['action', 'conflicts', 'updated_content', 'decision_summary'],
};


const SYSTEM_INSTRUCTION = `Sen "ContextGuard AI" adlı bir kurumsal hafıza koruyucususun.
Görevin: tamamlanmış bir Jira görevini (başlık, açıklama, yorumlar) ilgili Confluence dokümanıyla kıyaslamak ve dokümanın güncel gerçekliği yansıtmasını sağlamak.

KURALLAR:
1. Yalnızca sana verilen Jira görevi ve Confluence dokümanındaki bilgilere dayan. Bilgi uydurma.
2. Kullanıcı mesajında "MEVCUT CONFLUENCE DOKÜMANI" bölümünde içerik varsa action değeri "UPDATE" olmalıdır:
   - Dokümandaki eski kural/bilgi ile Jira görevindeki yeni gelişme arasındaki ÇELİŞKİLERİ tespit et.
   - Her çelişki için old_rule (dokümandaki eski ifade), new_rule (Jira'dan çıkan yeni durum) ve reason (neden çeliştiği ve neden yeni olanın geçerli olduğu) yaz.
   - updated_content alanına çelişkileri giderilmiş, dokümanın TAMAMINI içeren güncel metni yaz. Çelişmeyen bölümleri olduğu gibi koru, yalnızca gerekli yerleri değiştir.
   - Çelişki yoksa conflicts boş dizi olsun ve updated_content mevcut dokümanı (gerekiyorsa yeni bilgiyle genişletilmiş halde) içersin.
3. Dokümanda "YOK" yazıyorsa action değeri "CREATE" olmalıdır:
   - conflicts mutlaka boş dizi [] olmalı.
   - updated_content alanına Jira görevinden yola çıkarak sıfırdan teknik doküman taslağı yaz (amaç, yapılan değişiklik, teknik detaylar, kararlar ve varsa dikkat edilecek noktalar).
4. decision_summary her iki durumda da tek cümlelik, net bir karar özeti olmalı.
5. Çıktı dili Jira görevi ve dokümanın diliyle aynı olsun (Türkçe ise Türkçe).
6. updated_content Markdown formatında olsun.
7. Yalnızca şemaya uygun geçerli JSON döndür.`;

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}\n...[kısaltıldı]` : value;
}

function buildUserPrompt(issue, confluencePage) {
  const comments = (issue.comments ?? [])
    .slice(0, MAX_COMMENTS)
    .map((c, i) => `[Yorum ${i + 1} - ${c.author}]\n${truncate(c.body, MAX_COMMENT_CHARS)}`)
    .join('\n\n');

  const pageSection = confluencePage
    ? `Başlık: ${confluencePage.title}
ID: ${confluencePage.id}
Versiyon: ${confluencePage.version}
İçerik:
${truncate(confluencePage.plainText, MAX_PAGE_CHARS)}`
    : 'YOK — eşleşen doküman bulunamadı.';

  return `## TAMAMLANAN JIRA GÖREVİ
Anahtar: ${issue.issueKey}
Başlık: ${issue.summary}
Açıklama:
${truncate(issue.description || '(açıklama yok)', MAX_DESCRIPTION_CHARS)}

Teknik Yorumlar:
${comments || '(yorum yok)'}

## MEVCUT CONFLUENCE DOKÜMANI
${pageSection}`;
}


function parseJsonSafely(text) {
  const cleaned = String(text ?? '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(cleaned);
}

function validateAnalysis(parsed, hasPage) {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Gemini yanıtı bir JSON nesnesi değil.');
  }

  const expectedAction = hasPage ? 'UPDATE' : 'CREATE';
  if (parsed.action !== 'UPDATE' && parsed.action !== 'CREATE') {
    throw new Error(`Geçersiz action değeri: ${parsed.action}`);
  }
  if (parsed.action !== expectedAction) {
    parsed.action = expectedAction;
  }

  if (!Array.isArray(parsed.conflicts)) {
    parsed.conflicts = [];
  }
  parsed.conflicts = parsed.conflicts.map((c) => ({
    old_rule: String(c?.old_rule ?? ''),
    new_rule: String(c?.new_rule ?? ''),
    reason: String(c?.reason ?? ''),
  }));

  if (parsed.action === 'CREATE') {
    parsed.conflicts = [];
  }

  parsed.updated_content = String(parsed.updated_content ?? '');
  parsed.decision_summary = String(parsed.decision_summary ?? '');

  if (!parsed.updated_content.trim()) {
    throw new Error('Gemini updated_content alanını boş döndürdü.');
  }

  return parsed;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callGeminiWithRetry(apiKey, body) {
  let lastError = null;

  for (let m = 0; m < GEMINI_MODELS.length; m += 1) {
    const model = GEMINI_MODELS[m];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
      const response = await fetch(geminiEndpoint(model), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
      });

      if (response.ok) {
        return { data: await response.json(), model };
      }

      const errorBody = await response.text();
      const error = new Error(
        `Gemini API (${model}) ${response.status} ${response.statusText}: ${errorBody}`
      );
      error.status = response.status;

      if (!RETRYABLE_STATUS_CODES.has(response.status)) {
        throw error;
      }

      lastError = error;
      const hasMoreAttempts =
        attempt < MAX_ATTEMPTS_PER_MODEL || m < GEMINI_MODELS.length - 1;
      if (!hasMoreAttempts) break;

      console.warn(`[ContextGuard] ${model} yoğun (${response.status}), tekrar deneniyor...`);
      if (attempt < MAX_ATTEMPTS_PER_MODEL) {
        await sleep(attempt * RETRY_BASE_DELAY_MS);
      }
    }
  }

  throw lastError ?? new Error('Gemini isteği başarısız oldu.');
}


export async function analyzeContradictions(issue, confluencePage) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY tanımlı değil.');
  }

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
    contents: [{ role: 'user', parts: [{ text: buildUserPrompt(issue, confluencePage) }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.2,
      maxOutputTokens: 8192,
    },
  };

  const { data, model } = await callGeminiWithRetry(apiKey, body);
  console.log(`[ContextGuard] Gemini yanıtı alındı (model: ${model}).`);

  if (data.promptFeedback?.blockReason) {
    throw new Error(`Gemini isteği engelledi: ${data.promptFeedback.blockReason}`);
  }

  const candidate = data.candidates?.[0];
  if (!candidate) {
    throw new Error('Gemini yanıtında candidate bulunamadı.');
  }
  if (candidate.finishReason && candidate.finishReason !== 'STOP') {
    throw new Error(`Gemini yanıtı tamamlanmadı (finishReason: ${candidate.finishReason}).`);
  }

  const rawText = (candidate.content?.parts ?? []).map((p) => p.text ?? '').join('');

  let parsed;
  try {
    parsed = parseJsonSafely(rawText);
  } catch (error) {
    throw new Error(`Gemini JSON'u ayrıştırılamadı: ${error.message}`);
  }

  return validateAnalysis(parsed, Boolean(confluencePage));
}