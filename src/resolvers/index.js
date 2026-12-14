import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { analyzeContradictions } from '../services/gemini';
import { writeToConfluence } from '../services/confluenceWriter';
import {
  DECISION_STATUS,
  saveDecisionLog,
  getDecisionLogs,
  getIssueDecision,
  updateDecisionStatus,
} from '../services/storage';

const resolver = new Resolver();

const resolveIssueKey = (req) => req.context?.extension?.issue?.key ?? req.payload?.issueKey;


const DONE_STATUSES = ['done', 'tamamlandı'];
const TITLE_MATCH_WEIGHT = 5;
const BODY_MATCH_WEIGHT = 1;
const BODY_EXTRA_OCCURRENCE_WEIGHT = 0.25;
const BODY_MAX_EXTRA_OCCURRENCES = 4;
const MIN_RELEVANCE_SCORE = 1;
const MAX_KEYWORDS = 15;
const MIN_KEYWORD_LENGTH = 3;
const SUMMARY_KEYWORD_BOOST = 3;

const STOP_WORDS = new Set([
  'bir', 'bu', 'şu', 'ile', 'için', 'ama', 'fakat', 'veya', 'ya', 'da', 'de', 'ki', 'mi', 'mı',
  'mu', 'mü', 'gibi', 'daha', 'çok', 'en', 'olan', 'olarak', 'ise', 'her', 'tüm', 'hem', 'ne',
  'nasıl', 'neden', 'sonra', 'önce', 'kadar', 'göre', 'üzerinde', 'yapıldı', 'yapılacak',
  'görev', 'task', 'sorun', 'düzeltme',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'will', 'have',
  'has', 'had', 'not', 'but', 'can', 'should', 'would', 'could', 'into', 'about', 'when',
  'then', 'than', 'also', 'its', 'our', 'your', 'all', 'any', 'out', 'use', 'using', 'fix',
]);

const BLOCK_NODES = new Set([
  'paragraph', 'heading', 'codeBlock', 'blockquote', 'listItem', 'tableRow', 'panel', 'rule',
]);

function adfToPlainText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;

  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      return node.attrs?.text ?? '';
    case 'emoji':
      return node.attrs?.text ?? node.attrs?.shortName ?? '';
    case 'inlineCard':
      return node.attrs?.url ?? '';
    default:
      break;
  }

  const inner = Array.isArray(node.content)
    ? node.content.map(adfToPlainText).join('')
    : '';

  return BLOCK_NODES.has(node.type) ? `${inner}\n` : inner;
}

function cleanText(text) {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

async function fetchIssueContext(issueKey) {
  const response = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,comment`);

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Jira API ${response.status}: ${errorBody}`);
  }

  const data = await response.json();
  const fields = data.fields ?? {};

  const summary = fields.summary ?? '';
  const description = cleanText(adfToPlainText(fields.description));

  const rawComments = fields.comment?.comments ?? [];
  const comments = rawComments.map((c) => ({
    id: c.id,
    author: c.author?.displayName ?? 'Bilinmeyen',
    created: c.created,
    body: cleanText(adfToPlainText(c.body)),
  }));

  return { summary, description, comments };
}


async function postJiraComment(issueKey, analysis, confluencePage) {
  const targetText =
    analysis.action === 'UPDATE'
      ? `"${confluencePage?.title ?? 'İlgili doküman'}" sayfasında güncelleme`
      : 'yeni bir Confluence dokümanı oluşturma';

  const conflictInfo =
    analysis.conflicts.length > 0
      ? `${analysis.conflicts.length} adet çelişki tespit edildi. `
      : '';

  const message = `ContextGuard AI: ${conflictInfo}${targetText} önerisi hazırlandı (${analysis.decision_summary}). Onaylamak için sol menüdeki "ContextGuard AI" sekmesini veya kart içindeki paneli açın.`;

  const response = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: message }],
            },
          ],
        },
      }),
    });

  if (!response.ok) {
    const err = await response.text();
    console.warn(`[ContextGuard] ${issueKey} yorum eklenemedi (${response.status}): ${err}`);
  }
}


const HTML_ENTITIES = {
  '\u0026nbsp;': ' ',
  '\u0026amp;': '\u0026',
  '\u0026lt;': '\u003C',
  '\u0026gt;': '\u003E',
  '\u0026quot;': '"',
  '\u0026#39;': "'",
  '\u0026apos;': "'",
};

function htmlToPlainText(html) {
  if (!html) return '';
  return html
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<\/(p|div|h[1-6]|li|tr|pre|blockquote|ac:[a-z-]+)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m)
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeForMatch(text) {
  return String(text ?? '')
    .replace(/İ/g, 'i')
    .replace(/ı/g, 'i')
    .toLowerCase();
}

function extractKeywords(summary, description) {
  const counts = new Map();

  const addTokens = (text, weight) => {
    const tokens = normalizeForMatch(text).split(/[^\p{L}\p{N}]+/u);
    for (const token of tokens) {
      if (token.length < MIN_KEYWORD_LENGTH) continue;
      if (STOP_WORDS.has(token)) continue;
      if (/^\d+$/.test(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + weight);
    }
  };

  addTokens(summary, SUMMARY_KEYWORD_BOOST);
  addTokens(description, 1);

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_KEYWORDS)
    .map(([word]) => word);
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

function scorePage(keywords, normalizedTitle, normalizedBody) {
  let score = 0;
  for (const keyword of keywords) {
    if (normalizedTitle.includes(keyword)) {
      score += TITLE_MATCH_WEIGHT;
    }
    const occurrences = countOccurrences(normalizedBody, keyword);
    if (occurrences > 0) {
      const extra = Math.min(occurrences - 1, BODY_MAX_EXTRA_OCCURRENCES);
      score += BODY_MATCH_WEIGHT + extra * BODY_EXTRA_OCCURRENCE_WEIGHT;
    }
  }
  return score;
}

async function findRelevantConfluencePage(issueSummary, issueDescription) {
  const keywords = extractKeywords(issueSummary, issueDescription);
  if (keywords.length === 0) return null;

  const response = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/pages?body-format=storage&limit=25`);

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Confluence API ${response.status}: ${errorBody}`);
  }

  const data = await response.json();
  const pages = data.results ?? [];

  let best = null;
  for (const page of pages) {
    const plainText = htmlToPlainText(page.body?.storage?.value ?? '');
    const score = scorePage(
      keywords,
      normalizeForMatch(page.title),
      normalizeForMatch(plainText)
    );

    if (score >= MIN_RELEVANCE_SCORE && (!best || score > best.score)) {
      best = {
        score,
        id: page.id,
        title: page.title,
        spaceId: page.spaceId,
        version: page.version?.number ?? null,
        plainText,
      };
    }
  }

  if (!best) return null;
  const { id, title, spaceId, version, plainText } = best;
  return { id, title, spaceId, version, plainText };
}


async function runIssueAnalysis(issueKey) {
  if (!issueKey) {
    return { success: false, error: 'issueKey bulunamadı.' };
  }

  let issueSummary = '';
  try {
    const issueContext = await fetchIssueContext(issueKey);
    issueSummary = issueContext.summary;

    const confluencePage = await findRelevantConfluencePage(
      issueContext.summary,
      issueContext.description
    );

    console.log(`[ContextGuard] ${issueKey} için Gemini analizi başlatılıyor...`);
    const analysis = await analyzeContradictions(
      {
        issueKey,
        summary: issueContext.summary,
        description: issueContext.description,
        comments: issueContext.comments,
      },
      confluencePage
    );

    const status = DECISION_STATUS?.PENDING ?? 'PENDING';

    const savedEntry = await saveDecisionLog({
      issueKey,
      issueSummary: issueContext.summary,
      action: analysis.action,
      status,
      pageId: confluencePage?.id ?? null,
      pageTitle: confluencePage?.title ?? null,
      pageUrl: null,
      pageVersion: confluencePage?.version ?? null,
      conflicts: analysis.conflicts,
      decision_summary: analysis.decision_summary,
      updated_content: analysis.updated_content,
      errorMessage: null,
    });
    
    if (status === 'PENDING') {
      await postJiraComment(issueKey, analysis, confluencePage);
    }
    
    console.log(`[ContextGuard] ${issueKey} analizi tamamlandı -> durum: ${status}, işlem: ${analysis.action}`);
    return { success: true, decision: savedEntry };
  } catch (error) {
    const errMsg = error?.message ?? 'Bilinmeyen analiz hatası';
    console.error(`[ContextGuard] ${issueKey} analiz hatası:`, errMsg);

    let failedEntry = null;
    try {
      failedEntry = await saveDecisionLog({
        issueKey,
        issueSummary,
        action: 'UPDATE',
        status: 'FAILED',
        pageId: null,
        pageTitle: null,
        pageUrl: null,
        pageVersion: null,
        conflicts: [],
        decision_summary: 'Yapay zeka analizi tamamlanamadı.',
        updated_content: '',
        errorMessage: errMsg,
      });
    } catch (storageErr) {
      console.error('[ContextGuard] FAILED kaydı yazılırken hata:', storageErr?.message ?? storageErr);
    }

    return { success: false, error: errMsg, decision: failedEntry };
  }
}


resolver.define('getIssueDecision', async (req) => {
  const issueKey = resolveIssueKey(req);
  try {
    return await getIssueDecision(issueKey);
  } catch (error) {
    console.error('[ContextGuard] getIssueDecision hatası:', error?.message ?? error);
    throw new Error('Karar kaydı okunamadı.');
  }
});

resolver.define('getDecisionLogs', async (req) => {
  const includeContent = req.payload?.includeContent === true;
  try {
    const logs = await getDecisionLogs();
    return includeContent ? logs : logs.map(({ updated_content, ...rest }) => rest);
  } catch (error) {
    console.error('[ContextGuard] getDecisionLogs hatası:', error?.message ?? error);
    throw new Error('Decision log okunamadı.');
  }
});

resolver.define('reanalyzeIssue', async (req) => {
  const issueKey = resolveIssueKey(req);
  return await runIssueAnalysis(issueKey);
});

resolver.define('applyConfluenceUpdate', async (req) => {
  const issueKey = resolveIssueKey(req);
  const pendingStatus = DECISION_STATUS?.PENDING ?? 'PENDING';
  const appliedStatus = DECISION_STATUS?.APPLIED ?? 'APPLIED';

  try {
    const decision = await getIssueDecision(issueKey);
    if (!decision) {
      return { success: false, error: 'Bu görev için bekleyen bir analiz bulunamadı.' };
    }
    if (decision.status !== pendingStatus) {
      return { success: false, error: `Bu karar zaten işlenmiş (durum: ${decision.status}).` };
    }

    const confluencePage =
      decision.action === 'UPDATE'
        ? { id: decision.pageId, title: decision.pageTitle, version: decision.pageVersion }
        : null;

    const result = await writeToConfluence({
      analysis: { action: decision.action, updated_content: decision.updated_content },
      confluencePage,
      issueKey,
      issueSummary: decision.issueSummary,
    });

    const updated = await updateDecisionStatus(issueKey, appliedStatus, {
      pageUrl: result.pageUrl,
      pageId: result.pageId,
      pageTitle: result.pageTitle,
    });

    return { success: true, decision: updated };
  } catch (error) {
    console.error(`[ContextGuard] applyConfluenceUpdate(${issueKey}) hatası:`, error?.message ?? error);
    return { success: false, error: error?.message ?? 'Bilinmeyen hata' };
  }
});

resolver.define('rejectConfluenceUpdate', async (req) => {
  const issueKey = resolveIssueKey(req);
  const pendingStatus = DECISION_STATUS?.PENDING ?? 'PENDING';
  const rejectedStatus = DECISION_STATUS?.REJECTED ?? 'REJECTED';

  try {
    const decision = await getIssueDecision(issueKey);
    if (!decision) {
      return { success: false, error: 'Bu görev için bekleyen bir analiz bulunamadı.' };
    }
    if (decision.status !== pendingStatus) {
      return { success: false, error: `Bu karar zaten işlenmiş (durum: ${decision.status}).` };
    }

    const updated = await updateDecisionStatus(issueKey, rejectedStatus);
    return { success: true, decision: updated };
  } catch (error) {
    console.error(`[ContextGuard] rejectConfluenceUpdate(${issueKey}) hatası:`, error?.message ?? error);
    return { success: false, error: error?.message ?? 'Bilinmeyen hata' };
  }
});

export const handler = resolver.getDefinitions();


export async function onIssueUpdated(event) {
  const issueKey = event?.issue?.key;
  const items = event?.changelog?.items ?? [];
  const doneTransition = items.find(
    (item) =>
      item.field === 'status' &&
      DONE_STATUSES.includes(String(item.toString ?? '').trim().toLowerCase())
  );

  if (!doneTransition) {
    return;
  }

  console.log(`[ContextGuard] ${issueKey} Done durumuna geçti. Analiz başlatılıyor...`);
  return await runIssueAnalysis(issueKey);
}