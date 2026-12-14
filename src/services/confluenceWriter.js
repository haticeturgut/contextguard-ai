import api, { route } from '@forge/api';

const MAX_TITLE_LENGTH = 200;
const JSON_HEADERS = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
};


function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}


function formatInline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*(?!\*)/g, '$1<em>$2</em>');
}

function codeMacro(code) {
  
  const safe = code.replace(/\]\]>/g, ']]]]><![CDATA[>');
  return (
    '<ac:structured-macro ac:name="code">' +
    `<ac:plain-text-body><![CDATA[${safe}]]></ac:plain-text-body>` +
    '</ac:structured-macro>'
  );
}

export function markdownToStorageHtml(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];

  let paragraph = [];
  let listType = null; 
  let inCode = false;
  let codeLines = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${formatInline(escapeHtml(paragraph.join(' ')))}</p>`);
      paragraph = [];
    }
  };
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  for (const line of lines) {
    
    if (/^\s*```/.test(line)) {
      if (inCode) {
        out.push(codeMacro(codeLines.join('\n')));
        inCode = false;
        codeLines = [];
      } else {
        flushParagraph();
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }

    
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${formatInline(escapeHtml(heading[2].trim()))}</h${level}>`);
      continue;
    }

    
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushParagraph();
      closeList();
      out.push('<hr />');
      continue;
    }

    
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushParagraph();
      const type = ul ? 'ul' : 'ol';
      if (listType !== type) {
        closeList();
        out.push(`<${type}>`);
        listType = type;
      }
      out.push(`<li>${formatInline(escapeHtml((ul ?? ol)[1].trim()))}</li>`);
      continue;
    }

    
    closeList();
    paragraph.push(line.trim());
  }

  if (inCode) out.push(codeMacro(codeLines.join('\n'))); 
  flushParagraph();
  closeList();

  return out.join('\n') || '<p></p>';
}


async function parseOrThrow(response, label) {
  if (!response.ok) {
    const errorBody = await response.text();
    const error = new Error(`${label} başarısız: ${response.status} ${response.statusText}: ${errorBody}`);
    error.status = response.status;
    error.body = errorBody;
    throw error;
  }
  return response.json();
}


function buildPageUrl(data) {
  const webui = data?._links?.webui;
  const base = data?._links?.base;
  if (!webui) return null;
  return base ? `${base}${webui}` : webui;
}

function buildTitle(issueKey, issueSummary) {
  return `${issueSummary} (${issueKey})`.slice(0, MAX_TITLE_LENGTH);
}


async function updatePage(confluencePage, analysis, issueKey) {
  const pageId = confluencePage.id;

  
  const currentResponse = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/pages/${pageId}`, { headers: JSON_HEADERS });
  const current = await parseOrThrow(currentResponse, 'Sayfa versiyonu okuma');

  const currentVersion = current.version?.number;
  if (typeof currentVersion !== 'number') {
    throw new Error(`Sayfa ${pageId} için versiyon numarası okunamadı.`);
  }

  
  if (typeof confluencePage.version === 'number' && currentVersion !== confluencePage.version) {
    throw new Error(
      `Sayfa ${pageId} analiz sırasında değişmiş (analiz v${confluencePage.version}, güncel v${currentVersion}). Üzerine yazılmadı.`
    );
  }

  const payload = {
    id: pageId,
    status: 'current',
    title: current.title ?? confluencePage.title,
    body: {
      representation: 'storage',
      value: markdownToStorageHtml(analysis.updated_content),
    },
    version: {
      number: currentVersion + 1,
      message: `ContextGuard AI: ${issueKey} görevi sonrası güncellendi`,
    },
  };

  const response = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/pages/${pageId}`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(payload),
    });
  const data = await parseOrThrow(response, 'Sayfa güncelleme');

  return {
    pageId: data.id ?? pageId,
    pageTitle: data.title ?? payload.title,
    pageUrl: buildPageUrl(data),
    version: data.version?.number ?? payload.version.number,
  };
}


async function findFirstSpaceId() {
  const response = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/spaces?limit=1`, { headers: JSON_HEADERS });
  const data = await parseOrThrow(response, 'Space listesi okuma');

  const spaceId = data.results?.[0]?.id;
  if (!spaceId) {
    throw new Error('Uygulamanın erişebildiği hiçbir Confluence space bulunamadı.');
  }
  return spaceId;
}

async function postPage(spaceId, title, html) {
  const response = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      spaceId,
      status: 'current',
      title,
      body: { representation: 'storage', value: html },
    }),
  });
  return parseOrThrow(response, 'Sayfa oluşturma');
}

async function createPage(analysis, issueKey, issueSummary) {
  const spaceId = await findFirstSpaceId();
  const html = markdownToStorageHtml(analysis.updated_content);
  let title = buildTitle(issueKey, issueSummary);

  let data;
  try {
    data = await postPage(spaceId, title, html);
  } catch (error) {
    
    if (error.status === 400 && /title/i.test(error.body ?? '')) {
      title = `${title.slice(0, MAX_TITLE_LENGTH - 25)} [${new Date().toISOString().slice(0, 16)}]`;
      console.warn(`[ContextGuard] Başlık çakıştı, yeni başlıkla deneniyor: ${title}`);
      data = await postPage(spaceId, title, html);
    } else {
      throw error;
    }
  }

  return {
    pageId: data.id,
    pageTitle: data.title ?? title,
    pageUrl: buildPageUrl(data),
    version: data.version?.number ?? 1,
  };
}



/**
 * @returns {Promise<{ pageId: string, pageTitle: string, pageUrl: string|null, version: number }>}
 */
export async function writeToConfluence({ analysis, confluencePage, issueKey, issueSummary }) {
  if (analysis?.action === 'UPDATE') {
    if (!confluencePage) {
      throw new Error('action=UPDATE ama güncellenecek Confluence sayfası yok.');
    }
    return updatePage(confluencePage, analysis, issueKey);
  }

  if (analysis?.action === 'CREATE') {
    return createPage(analysis, issueKey, issueSummary);
  }

  throw new Error(`Bilinmeyen action değeri: ${analysis?.action}`);
}