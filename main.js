'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const {
  Plugin,
  MarkdownView,
  MarkdownRenderer,
  Component,
  Notice, Menu, setIcon,
  PluginSettingTab,
  Setting,
  FuzzySuggestModal,
  Modal,
  requestUrl,
  parseYaml,
  stringifyYaml,
} = require('obsidian');

const DEFAULT_SETTINGS = {
  hideZoteroUnderline: true,
  keepCitation: true,
  pushMode: 'highlight', // 'highlight' | 'link'
  pullFolder: 'Zotero Notes',
  storeAnnotationMeta: true,
  zoteroPort: 23119,
  zoteroApiKey: '',
  zoteroServerId: '',
  zoteroUserId: '',
};

const BRIDGE_COMMENT_RE = /<!--zotero-bridge:(\{[\s\S]*?)-->/;
const ZOTERO_PAGE_LINK_RE = /^zotero:\/\/(?:open|open-pdf)\/(?:library\/items\/([A-Za-z0-9]+)|groups\/(\d+)\/items\/([A-Za-z0-9]+))(\?[^\s#]*)?$/i;

function decodeDataAttribute(value) {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('{')) return trimmed;
  try {
    return decodeURIComponent(value);
  } catch (_e) {
    return value;
  }
}

function buildZoteroOpenURL(attachmentUri, position, annotationKey, pageLabel) {
  if (typeof attachmentUri !== 'string' || !attachmentUri) return null;
  const parts = attachmentUri.replace(/\/+$/, '').split('/');
  const scopeIdx = parts.findIndex((p) => p === 'users' || p === 'groups');
  const key = parts[parts.length - 1];
  if (scopeIdx < 0 || !key) return null;

  let base;
  if (parts[scopeIdx] === 'groups' && /^\d+$/.test(parts[scopeIdx + 1] || '')) {
    base = `zotero://open/groups/${parts[scopeIdx + 1]}/items/${key}`;
  } else {
    base = `zotero://open/library/items/${key}`;
  }

  let query = '';
  const pageIndex = position && Number.isFinite(position.pageIndex) ? position.pageIndex : null;
  if (pageIndex !== null) {
    query = `?page=${pageIndex + 1}`;
  } else if (pageLabel && /^\d+$/.test(String(pageLabel))) {
    query = `?page=${pageLabel}`;
  }
  if (annotationKey) {
    query += `${query ? '&' : '?'}annotation=${encodeURIComponent(annotationKey)}`;
  }
  return base + query;
}

function formatOpenURLFromAnnotation(el) {
  const raw = el.getAttribute('data-annotation');
  const jsonText = decodeDataAttribute(raw);
  if (!jsonText) return null;
  try {
    const data = JSON.parse(jsonText);
    const uri = data.attachmentURI || data.uri;
    return buildZoteroOpenURL(uri, data.position, data.annotationKey, data.pageLabel);
  } catch (_e) {
    return null;
  }
}

function escapeLinkText(text) {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function makeMarkdownLink(label, url) {
  const cleanLabel = escapeLinkText(label).trim();
  if (!cleanLabel || !url) return label;
  const cleanUrl = String(url).trim();
  const href = /[\s()]/.test(cleanUrl) ? `<${cleanUrl}>` : cleanUrl;
  return `[${cleanLabel}](${href})`;
}

function isZoteroClipboardHTML(html) {
  if (!html || typeof html !== 'string') return false;
  return /data-annotation\s*=|data-citation\s*=|href\s*=\s*["']?zotero:\/\//i.test(html);
}

function hasInlineLinkChild(el) {
  return typeof el.querySelector === 'function' && !!el.querySelector('a[href^="zotero:"]');
}

function normalizeMarkdown(md) {
  return md
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n[ \t]+\n/g, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeInline(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function stripBridgeBlock(md) {
  const m = BRIDGE_COMMENT_RE.exec(md || '');
  let keep = { ann: {}, images: {} };
  if (m) {
    try {
      keep = JSON.parse(m[1]);
    } catch (_e) {
      // Ignore malformed hidden metadata.
    }
  }
  const body = (md || '').replace(BRIDGE_COMMENT_RE, '').trimEnd();
  return { body, keep };
}

function makeBridgeBlock(keep) {
  if (!keep || (!Object.keys(keep.ann || {}).length && !Object.keys(keep.images || {}).length)) {
    return '';
  }
  const json = JSON.stringify(keep).replace(/--/g, '\\u002d\\u002d');
  return `<!--zotero-bridge:${json}-->`;
}

function encodeZoteroJSON(obj) {
  return encodeURIComponent(JSON.stringify(obj));
}

function stripAnnotationItemData(data) {
  if (!data || typeof data !== 'object') return data;
  const copy = JSON.parse(JSON.stringify(data));
  if (copy.citationItem && copy.citationItem.itemData) {
    delete copy.citationItem.itemData;
  }
  return copy;
}

function cleanItemDataForStorage(itemData) {
  if (!itemData || typeof itemData !== 'object') return itemData;
  const copy = JSON.parse(JSON.stringify(itemData));
  delete copy.abstract;
  if (/ReadingFlow:/.test(copy.note || '')) {
    copy.note = copy.note.split(/\r?\n/).filter(line => !/^\s*ReadingFlow:/.test(line)).join('\n');
    if (!copy.note) delete copy.note;
  }
  return copy;
}

function pdfSelection(raw, text) {
  const marker = Buffer.from('zotero/annotation', 'utf16le');
  const at = raw.indexOf(marker);
  if (at < 0 || at + marker.length + 4 > raw.length) return null;
  const pos = at + marker.length;
  const size = raw.readUInt32BE(pos);
  if (!size || size > 2097152 || size % 2 || pos + 4 + size > raw.length) return null;
  let items;
  try { items = JSON.parse(raw.toString('utf16le', pos + 4, pos + 4 + size)); }
  catch { return null; }
  if (!Array.isArray(items) || items.length !== 1) return null;
  const a = items[0], p = a?.position;
  if (a?.type !== 'highlight' || a.id || typeof a.text !== 'string' || !text ||
      normalizeInline(a.text) !== normalizeInline(text) ||
      !Number.isSafeInteger(a.attachmentItemID) || a.attachmentItemID <= 0 ||
      !Number.isSafeInteger(p?.pageIndex) || p.pageIndex < 0 ||
      !Array.isArray(p.rects) || !p.rects.length ||
      !p.rects.every(r => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite))) return null;
  return a;
}

async function selectionSource(id) {
  // Zotero locks the active database. Query a disposable snapshot including recent WAL entries.
  const os = require('os'), io = fs.promises;
  const source = path.join(os.homedir(), 'Zotero', 'zotero.sqlite');
  const tmp = await io.mkdtemp(path.join(os.tmpdir(), 'zjp-selection-'));
  const dest = path.join(tmp, 'zotero.sqlite');
  let db;
  try {
    await io.copyFile(source, dest);
    try { await io.copyFile(source + '-wal', dest + '-wal'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    db = new (require('node:sqlite').DatabaseSync)(dest, {readOnly:true});
    const row = db.prepare(
      'SELECT a.key,l.type,g.groupID,v.value title FROM items a ' +
      'JOIN itemAttachments t ON t.itemID=a.itemID JOIN libraries l ON l.libraryID=a.libraryID ' +
      'LEFT JOIN groups g ON g.libraryID=a.libraryID ' +
      'LEFT JOIN itemData d ON d.itemID=coalesce(t.parentItemID,a.itemID) ' +
      "AND d.fieldID=(SELECT fieldID FROM fields WHERE fieldName='title') " +
      'LEFT JOIN itemDataValues v ON v.valueID=d.valueID ' +
      "WHERE a.itemID=? AND t.contentType='application/pdf' AND NOT EXISTS (SELECT 1 FROM deletedItems WHERE itemID=a.itemID)"
    ).get(id);
    if (!row || !/^[A-Z0-9]{8}$/.test(row.key) || (row.type !== 'user' && !row.groupID)) throw Error('找不到对应的 PDF');
    return row;
  } finally {
    try { db?.close(); } finally { await io.rm(tmp, {recursive:true, force:true}); }
  }
}

function textClips(html, text, keepCitation) {
  if (!text.includes('([pdf](zotero://') || text.includes('[image]')) return null;
  const pdf = /\(\[pdf\]\((zotero:\/\/open(?:-pdf)?\/(?:library|groups\/\d+)\/items\/[A-Z0-9]{8}\?page=\d+(?:&annotation=[A-Z0-9]{8})?)\)\)/g;
  const links = [...text.matchAll(pdf)];
  if (!links.length) return null;
  if (html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const marks = [...doc.querySelectorAll('span.highlight, span.underline')];
    if (marks.length && marks.length !== links.length) return null;
    if (marks.length) {
      for (const [i, mark] of marks.entries()) {
        const a = doc.createElement('a');
        a.setAttribute('href', links[i][1]);
        a.textContent = normalizeInline(mark.textContent);
        mark.replaceWith(a);
      }
      if (!keepCitation) doc.querySelectorAll('span.citation').forEach(c => c.remove());
      return new ZoteroHTMLConverter({keepCitation, storeAnnotationMeta:false}).convert(doc.body.innerHTML).markdown.trim();
    }
  }
  // Markdown-only Quick Copy: avoid assigning one page to several excerpts.
  if (links.length !== 1) {
    const rows=text.split(/\r?\n/).filter(row=>row.trim());
    if (rows.length!==links.length || rows.some(row=>[...row.matchAll(pdf)].length!==1)) return null;
    const parts=rows.map(row=>textClips('',row,keepCitation));
    return parts.every(Boolean) ? parts.join('\n\n') : null;
  }
  const [token, url] = links[0];
  const before = text.slice(0, links[0].index).trim();
  const citation = before.match(/\(\[([^\n]*?)\]\(zotero:\/\/select\/(?:library|groups\/\d+)\/items\/[A-Z0-9]{8}\)\)$/);
  const quote = (citation ? before.slice(0, citation.index) : before).trim();
  if (!quote || (!citation && !/^[“"「『]/.test(quote))) return null;
  return [makeMarkdownLink(normalizeInline(quote), url), keepCitation && citation && '(' + citation[1] + ')',
    text.slice(links[0].index + token.length).trim()].filter(Boolean).join(' ');
}

const PASTE_COMMANDS = { compact:'paste-linked-only', plain:'paste-without-links' };

function specialPasteMode(event, hotkeys, pluginId) {
  if (event.defaultPrevented || event.isComposing || !event.ctrlKey || event.metaKey ||
      event.altKey === event.shiftKey || event.key?.toLowerCase() !== 'v' ||
      event.getModifierState?.('AltGraph')) return null;
  const mode = event.altKey ? 'compact' : 'plain';
  // A registered default would consume even ordinary paste in search fields.
  if (hotkeys?.getHotkeys?.(pluginId+':'+PASTE_COMMANDS[mode])?.length) return null;
  hotkeys?.bake?.();
  const modifiers = event.altKey ? 'Alt' : 'Shift';
  if (hotkeys?.bakedHotkeys?.some(k=>k.key?.toUpperCase()==='V' &&
      k.modifiers.split(',').length===2 && k.modifiers.includes('Ctrl') && k.modifiers.includes(modifiers))) return null;
  return mode;
}

function cleanExcerpt(html, text, plain) {
  const quick = /\(\[pdf\]\(zotero:\/\/open(?:-pdf)?\/(?:library|groups\/\d+)\/items\/[A-Z0-9]{8}\?page=\d+(?:&annotation=[A-Z0-9]{8})?\)\)/g;
  const links = [...text.matchAll(quick)];
  if (html && (links.length || isZoteroClipboardHTML(html))) {
    const doc = new DOMParser().parseFromString(html,'text/html');
    const marks = doc.querySelectorAll('[data-annotation],a[href^="zotero://open"],span.highlight,span.underline');
    if (marks.length && (links.length || doc.querySelector('[data-annotation*="attachmentURI"],a[href^="zotero://open"]'))) {
      doc.querySelectorAll('.citation,[data-citation],a[href^="zotero://select"],script,style').forEach(el=>el.remove());
      for (const mark of marks) {
        const next=mark.nextSibling;
        if (next?.nodeType===3) next.nodeValue=next.nodeValue.replace(/^\s*[（(][^()（）\n]*(?:\bpp?\.\s*[\d-]+|第\s*\d+\s*页)[^()（）\n]*[）)]/i,'');
      }
      if (!plain) return doc.body.innerHTML;
      doc.querySelectorAll('br,p,div,li,blockquote').forEach(el=>el.after('\n'));
      const value=doc.body.textContent.replace(/[ \t\u00a0]+/g,' ').replace(/ *\n */g,'\n').trim();
      if (value && !value.includes('zotero://')) return value;
    }
  }
  if (!plain) return links.length ? html : '';
  if (!links.length || text.includes('[image]')) return null;
  const value=text.replace(quick,'').replace(/\(\[[^\n]*?\]\(zotero:\/\/select\/(?:library|groups\/\d+)\/items\/[A-Z0-9]{8}\)\)/g,'')
    .replace(/[ \t]+/g,' ').replace(/ *\r?\n */g,'\n').trim();
  return value && !value.includes('zotero://') ? value : null;
}

function areaOutput(clip,bytes,mode,keepCitation) {
  const name=mode==='plain' ? 'image-'+require('crypto').createHash('sha256').update(bytes).digest('hex').slice(0,20)+'.png' : clip.name;
  const dest='Zotero Notes/attachments/'+name;
  const label=keepCitation && clip.citation ? '('+clip.citation+')' : '↗ 返回框选';
  const link=mode==='default' ? '\n'+makeMarkdownLink(label,clip.url) : '';
  const comment=mode!=='plain' && clip.comment ? ' '+clip.comment : '';
  return {dest,markdown:imageMarkdown(dest,null)+link+comment};
}

function areaClips(text) {
  const pattern = /^\[image\]\s*\(\[pdf\]\((zotero:\/\/open(?:-pdf)?\/(library|groups\/\d+)\/items\/([A-Z0-9]{8})\?page=(\d+)&annotation=([A-Z0-9]{8}))\)\)/gm;
  const matches = [...text.matchAll(pattern)];
  if (!matches.length || matches[0].index || (text.match(/zotero:\/\/open(?:-pdf)?\//g) || []).length !== matches.length) return [];
  return matches.map(([head, url, scope, pdf, page, key], i) => {
    const tail = text.slice(matches[i].index + head.length, matches[i+1]?.index).trim();
    const cite = tail.match(/^\(\[(.*?)\]\(zotero:\/\/select\/(?:library|groups\/\d+)\/items\/[A-Z0-9]{8}\)\)/);
    const name = ['zjp',scope.split('/').pop(),pdf,page,key].join('-') + '.png';
    return {url,scope,pdf,page,key,name,citation:cite?.[1],comment:tail.slice(cite?.[0].length || 0).trim()};
  });
}

function areaTarget(name) {
  const m = /^zjp-(library|\d+)-([A-Z0-9]{8})-(\d+)-([A-Z0-9]{8})\.png$/.exec(name);
  if (!m) return null;
  const [,lib,pdf,page,key] = m;
  const scope = lib === 'library' ? lib : 'groups/' + lib;
  return {scope,pdf,page,key,url:'zotero://open-pdf/' + scope + '/items/' + pdf + '?page=' + page + '&annotation=' + key};
}

async function readAreaImage(clip) {
  const dir = path.join(require('os').homedir(),'Zotero','cache',clip.scope);
  let buf;
  try {
    buf = await fs.promises.readFile(path.join(dir,clip.key + '.png'));
  } catch (_) {
    // Firefox packages the custom Zotero payload as length-prefixed UTF-16LE.
    const raw = require('electron').clipboard.readBuffer('application/x-moz-custom-clipdata');
    const marker = Buffer.from('zotero/annotation','utf16le');
    const at = raw.indexOf(marker);
    if (at >= 0) {
      const pos = at + marker.length;
      const entries = JSON.parse(raw.subarray(pos+4,pos+4+raw.readUInt32BE(pos)).toString('utf16le'));
      const hit = entries.find(a => a.id === clip.key && a.type === 'image' && a.position?.pageIndex + 1 === Number(clip.page));
      if (hit?.image?.startsWith('data:image/png;base64,')) buf = Buffer.from(hit.image.slice(22),'base64');
    }
  }
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('未找到框选图，请等 Zotero 显示缩略图后重新复制。');
  return buf;
}


function imageMarkdown(relPath, data) {
  const name = relPath.split('/').pop();
  const url = encodeURI(relPath).replace(/#/g, '%23').replace(/\(/g, '%28').replace(/\)/g, '%29');
  const jump = data && buildZoteroOpenURL(data.attachmentURI || data.uri, data.position, data.annotationKey, data.pageLabel);
  return `![${name}](${url})` + (jump ? `\n[↗ 原文](${jump})` : '');
}

class ZoteroHTMLConverter {
  constructor(options = {}) {
    this.keepCitation = options.keepCitation !== false;
    this.storeMeta = options.storeAnnotationMeta !== false;
    this.keep = { ann: {}, images: {} };
    this.citationItems = [];
    this._annSeq = 0;
    this.onImage = options.onImage || null;
  }

  setCitationItems(list) {
    this.citationItems = [];
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (!entry || !Array.isArray(entry.uris)) continue;
        const clean = { uris: entry.uris, itemData: cleanItemDataForStorage(entry.itemData) };
        this.citationItems.push(clean);
      }
    }
    this.keep.citationItems = this.citationItems;
  }

  convert(html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html || '', 'text/html');
    const body = doc.body || doc;
    const rootEl = this._findRootContainer(body);
    if (rootEl && rootEl.hasAttribute('data-citation-items')) {
      try {
        this.setCitationItems(JSON.parse(decodeDataAttribute(rootEl.getAttribute('data-citation-items'))));
      } catch (_e) {
        // Ignore broken metadata list.
      }
    }
    const source = rootEl || body;
    const md = normalizeMarkdown(this.renderChildren(source));
    return {
      markdown: md,
      keep: this.keep,
    };
  }

  _findRootContainer(body) {
    const children = Array.from(body.children || []).filter((el) => el.tagName !== 'BR');
    if (children.length === 1 && children[0].tagName === 'DIV' && children[0].hasAttribute('data-schema-version')) {
      return children[0];
    }
    return body.querySelector('div[data-schema-version]') || null;
  }

  renderChildren(el) {
    let out = '';
    const children = el.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.nodeType === 3) {
        out += (child.nodeValue || '').replace(/\s+/g, ' ');
      } else if (child.nodeType === 1) {
        out += this.renderElement(child);
      }
    }
    return out;
  }

  renderList(el, ordered) {
    const items = Array.from(el.children || []).filter((c) => (c.tagName || '').toLowerCase() === 'li');
    if (!items.length) return '';
    const lines = items.map((li, index) => {
      const marker = ordered ? `${index + 1}. ` : '- ';
      const pad = ' '.repeat(marker.length);
      const inlineParts = [];
      const blockParts = [];
      for (const child of Array.from(li.childNodes || [])) {
        if (child.nodeType === 3) {
          const t = normalizeInline(child.nodeValue);
          if (t) inlineParts.push(t);
        } else if (child.nodeType === 1) {
          const tag = (child.tagName || '').toLowerCase();
          if (tag === 'ul' || tag === 'ol') {
            const sub = this.renderList(child, tag === 'ol').trim();
            if (sub) blockParts.push(sub);
          } else if (tag === 'p' || tag === 'div') {
            const t = normalizeInline(this.renderChildren(child));
            if (t) {
              if (!inlineParts.length) inlineParts.push(t);
              else blockParts.push(t);
            }
          } else {
            const t = normalizeInline(this.renderElement(child));
            if (t) inlineParts.push(t);
          }
        }
      }
      const head = `${marker}${inlineParts.join(' ')}`;
      const rest = blockParts
        .map((b) => b.split('\n').map((l) => (l ? pad + l : l)).join('\n'))
        .join(`\n\n`);
      return rest ? `${head}\n\n${rest}` : head;
    });
    return `\n\n${lines.join('\n')}\n\n`;
  }

  renderTable(el) {
    const rows = [];
    for (const tr of Array.from(el.querySelectorAll('tr') || [])) {
      const cells = Array.from(tr.children || [])
        .filter((c) => ['td', 'th'].includes((c.tagName || '').toLowerCase()))
        .map((c) => normalizeInline(this.renderChildren(c)).replace(/\|/g, '\\|').replace(/\n/g, '<br>'));
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    const cols = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => r.concat(Array(cols - r.length).fill('')));
    const header = norm[0];
    const sep = Array(cols).fill('---');
    const lines = [header, sep, ...norm.slice(1)].map((r) => `| ${r.join(' | ')} |`);
    return `\n\n${lines.join('\n')}\n\n`;
  }

  renderElement(el) {
    const tag = (el.tagName || '').toLowerCase();
    if (!tag) return '';
    if (tag === 'script' || tag === 'style' || tag === 'meta' || tag === 'link') return '';

    if (tag === 'img') {
      const attKey = el.getAttribute('data-attachment-key');
      const relPath = this.onImage ? this.onImage(attKey, el) : null;
      if (!relPath) return '';
      const baseName = relPath.split('/').pop();
      if (attKey || el.hasAttribute('data-annotation')) {
        const rawAnn = el.getAttribute('data-annotation');
        let annData = null;
        try {
          annData = rawAnn ? JSON.parse(decodeDataAttribute(rawAnn)) : null;
        } catch (_e) {
          annData = null;
        }
        this.keep.images[baseName] = {
          attachmentKey: attKey,
          width: el.getAttribute('width') || '',
          height: el.getAttribute('height') || '',
          data: stripAnnotationItemData(annData),
        };
      }
      return imageMarkdown(relPath, this.keep.images[baseName]?.data);
    }

    if (el.hasAttribute('data-citation') && el.classList.contains('citation')) {
      return this.keepCitation ? normalizeInline(el.textContent || '') : '';
    }

    if (tag === 'pre' && el.classList.contains('math')) {
      const t = (el.textContent || '').trim().replace(/^\$\$|\$\$$/g, '').trim();
      return `\n\n$$\n${t}\n$$\n\n`;
    }
    if ((tag === 'span' || tag === 'div') && el.classList.contains('math')) {
      return (el.textContent || '').trim();
    }

    if (el.hasAttribute('data-annotation') && !hasInlineLinkChild(el)) {
      const url = formatOpenURLFromAnnotation(el);
      const inner = normalizeInline(this.renderChildren(el));
      let finalUrl = url;
      if (this.storeMeta && url) {
        try {
          const parsed = JSON.parse(decodeDataAttribute(el.getAttribute('data-annotation')));
          const id = String(++this._annSeq);
          this.keep.ann[id] = {
            type: el.classList.contains('underline') ? 'underline' : 'highlight',
            data: stripAnnotationItemData(parsed),
          };
          finalUrl = `${url}#za${id}`;
        } catch (_e) {
          // Fall back to plain link URL.
        }
      }
      if (url) return makeMarkdownLink(inner, finalUrl);
      return inner;
    }

    if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      const inner = this.renderChildren(el);
      if (!href) return inner;
      return makeMarkdownLink(inner, href);
    }

    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n\n---\n\n';
    if (tag === 'table') return this.renderTable(el);
    if (tag === 'pre') {
      const code = (el.textContent || '').replace(/^\n+|\n+$/g, '');
      return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
    }

    const inner = this.renderChildren(el);

    if (tag === 'strong' || tag === 'b') return inner.trim() ? `**${inner.trim()}**` : inner;
    if (tag === 'em' || tag === 'i') return inner.trim() ? `*${inner.trim()}*` : inner;
    if (tag === 's' || tag === 'del' || tag === 'strike') return inner.trim() ? `~~${inner.trim()}~~` : inner;
    if (tag === 'code') return inner.trim() ? `\`${inner.trim()}\`` : inner;
    if (tag === 'sup') return inner.trim() ? `<sup>${inner.trim()}</sup>` : inner;
    if (tag === 'sub') return inner.trim() ? `<sub>${inner.trim()}</sub>` : inner;

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      return `\n\n${'#'.repeat(level)} ${inner.trim()}\n\n`;
    }
    if (tag === 'blockquote') {
      const body = inner.trim();
      if (!body) return '';
      return `\n\n${body.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')}\n\n`;
    }
    if (tag === 'ul' || tag === 'ol') return this.renderList(el, tag === 'ol');
    if (tag === 'li') return inner;
    if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'figure') {
      return `\n\n${inner}\n\n`;
    }
    return inner;
  }
}

function cleanAnchorAttrs(a) {
  const href = a.getAttribute('href') || '';
  for (const attr of Array.from(a.attributes || [])) a.removeAttribute(attr.name);
  a.setAttribute('href', href);
  a.setAttribute('rel', 'noopener noreferrer nofollow');
}

/**
 * Convert Obsidian-rendered DOM into Zotero native note HTML.
 */
function transformRenderedDomToNoteHtml(container, options = {}) {
  const keep = options.keep || { ann: {}, images: {} };
  const pushMode = options.pushMode || 'highlight';
  const doc = container.ownerDocument;
  const citationItems = Array.isArray(options.citationItems) ? options.citationItems.slice() : [];
  const uriSet = new Set();
  for (const entry of citationItems) {
    for (const u of entry.uris || []) uriSet.add(u);
  }
  const imageDataUris = options.imageDataUris || {};

  function ensureCitationEntry(itemData, uri) {
    if (!itemData || !uri || uriSet.has(uri)) return;
    uriSet.add(uri);
    citationItems.push({ uris: [uri], itemData });
  }

  function replaceEl(el, replacement) {
    if (el.parentNode) el.parentNode.replaceChild(replacement, el);
  }

  // 1. MathJax -> Zotero native math nodes.
  for (const el of Array.from(container.querySelectorAll('span.math, div.math'))) {
    const isBlock = el.classList.contains('math-block');
    const mathHolder = el.querySelector ? el.querySelector('mjx-math[data-latex]') : null;
    let latex = mathHolder ? mathHolder.getAttribute('data-latex') : (el.textContent || '').trim();
    if (!latex) continue;
    latex = latex.replace(/^\$+|\$+$/g, '').trim();
    if (!isBlock) {
      const span = doc.createElement('span');
      span.className = 'math';
      span.textContent = `$${latex}$`;
      replaceEl(el, span);
    } else {
      const pre = doc.createElement('pre');
      pre.className = 'math';
      pre.textContent = `$$${latex}$$`;
      if (el.parentNode && el.parentNode.tagName === 'P' && (el.parentNode.textContent || '') === (el.textContent || '')) {
        replaceEl(el.parentNode, pre);
      } else {
        replaceEl(el, pre);
      }
    }
  }

  // 2. Images.
  for (const embed of Array.from(container.querySelectorAll('.internal-embed[src]'))) {
    const src = embed.getAttribute('src');
    const name = src.split('/').pop();
    if (!keep.images?.[name] && !imageDataUris[name]) continue;
    const im = doc.createElement('img');
    im.setAttribute('alt', name);
    replaceEl(embed, im);
  }
  for (const img of Array.from(container.querySelectorAll('img'))) {
    const src = img.getAttribute('src') || '';
    const alt = img.getAttribute('alt') || '';
    const baseName = options.resolveImageKey ? options.resolveImageKey(img) : null;
    const meta = baseName && keep.images ? keep.images[baseName] : null;
    if (meta && meta.attachmentKey) {
      const cleanImg = doc.createElement('img');
      cleanImg.setAttribute('alt', '');
      if (meta.width) cleanImg.setAttribute('width', meta.width);
      if (meta.height) cleanImg.setAttribute('height', meta.height);
      cleanImg.setAttribute('data-attachment-key', meta.attachmentKey);
      if (meta.data) cleanImg.setAttribute('data-annotation', encodeZoteroJSON(meta.data));
      replaceEl(img, cleanImg);
    } else if (baseName && imageDataUris[baseName]) {
      const cleanImg = doc.createElement('img');
      cleanImg.setAttribute('src', imageDataUris[baseName]);
      if (meta?.data) {
        cleanImg.setAttribute('data-annotation', encodeZoteroJSON(meta.data));
        if (meta.width) cleanImg.setAttribute('width', meta.width);
        if (meta.height) cleanImg.setAttribute('height', meta.height);
      }
      cleanImg.setAttribute('alt', alt || '');
      replaceEl(img, cleanImg);
    } else {
      const link = doc.createElement('a');
      link.setAttribute('href', src.startsWith('http') ? src : '#');
      link.textContent = alt || 'image';
      replaceEl(img, link);
    }
  }

  // 3. Internal links.
  for (const a of Array.from(container.querySelectorAll('a.internal-link'))) {
    const mappedUrl = options.resolveInternalLink ? options.resolveInternalLink(a.getAttribute('data-href') || a.textContent || '') : null;
    if (mappedUrl) {
      const cleanA = doc.createElement('a');
      cleanA.setAttribute('href', mappedUrl);
      cleanA.textContent = a.textContent || '';
      replaceEl(a, cleanA);
    } else if (a.parentNode) {
      while (a.firstChild) a.parentNode.insertBefore(a.firstChild, a);
      a.parentNode.removeChild(a);
    }
  }

  // 4. Callouts, highlights, task checkboxes.
  for (const callout of Array.from(container.querySelectorAll('.callout'))) {
    const bq = doc.createElement('blockquote');
    const titleEl = callout.querySelector('.callout-title-inner') || callout.querySelector('.callout-title');
    if (titleEl && titleEl.textContent.trim()) {
      const p = doc.createElement('p');
      const strong = doc.createElement('strong');
      strong.textContent = titleEl.textContent.trim();
      p.appendChild(strong);
      bq.appendChild(p);
    }
    const content = callout.querySelector('.callout-content') || callout;
    while (content.firstChild) bq.appendChild(content.firstChild);
    replaceEl(callout, bq);
  }
  for (const mark of Array.from(container.querySelectorAll('mark'))) {
    const span = doc.createElement('span');
    span.setAttribute('style', 'background-color: #ffff99');
    while (mark.firstChild) span.appendChild(mark.firstChild);
    replaceEl(mark, span);
  }
  for (const input of Array.from(container.querySelectorAll('input[type="checkbox"]'))) {
    const checked = input.hasAttribute('checked') || input.getAttribute('aria-checked') === 'true';
    if (input.parentNode) {
      input.parentNode.insertBefore(doc.createTextNode(checked ? '[x] ' : '[ ] '), input);
      input.parentNode.removeChild(input);
    }
  }

  // 5. Zotero links -> native highlight spans or clean anchors.
  for (const a of Array.from(container.querySelectorAll('a[href^="zotero://"]'))) {
    const rawHref = a.getAttribute('href') || '';
    const hashMatch = rawHref.match(/#z(a\d+|s[a-f0-9]{16})$/);
    const cleanHref = hashMatch ? rawHref.slice(0, -hashMatch[0].length) : rawHref;
    const openMatch = cleanHref.match(ZOTERO_PAGE_LINK_RE);

    if (pushMode === 'link' || !openMatch || options.areaLinks?.has(cleanHref)) {
      cleanAnchorAttrs(a);
      a.setAttribute('href', cleanHref);
      continue;
    }

    const key = openMatch[1] || openMatch[3];
    const isGroup = !!openMatch[2];
    const groupId = openMatch[2] || null;
    let page = 1;
    const pageMatch = (openMatch[4] || '').match(/[?&]page=([^&]+)/);
    if (pageMatch) page = parseInt(pageMatch[1], 10) || 1;
    const annotMatch = (openMatch[4] || '').match(/[?&]annotation=([^&]+)/);

    let annData = null;
    let spanClass = 'highlight';
    const ref = hashMatch?.[1].replace(/^a/, '');
    if (ref && keep.ann?.[ref]) {
      const entry = keep.ann[ref];
      annData = JSON.parse(JSON.stringify(entry.data || entry));
      if (entry.type === 'underline') spanClass = 'underline';
    }

    const attachmentUri = isGroup
      ? `http://zotero.org/groups/${groupId}/items/${key}`
      : `http://zotero.org/users/${options.userId || '0'}/items/${key}`;

    if (!annData) {
      annData = {
        attachmentURI: attachmentUri,
        pageLabel: String(page),
        position: { pageIndex: Math.max(0, page - 1), rects: [] },
      };
      if (annotMatch) annData.annotationKey = decodeURIComponent(annotMatch[1]);
    }

    if (options.citationItemByAttachment && options.citationItemByAttachment[key]) {
      const cinfo = options.citationItemByAttachment[key];
      if (cinfo.uri) {
        if (!annData.citationItem) {
          annData.citationItem = { uris: [cinfo.uri], locator: String(annData.pageLabel || page) };
        }
        if (cinfo.itemData) ensureCitationEntry(cinfo.itemData, cinfo.uri);
      }
    }

    const span = doc.createElement('span');
    span.className = spanClass;
    span.setAttribute('data-annotation', encodeZoteroJSON(annData));
    while (a.firstChild) span.appendChild(a.firstChild);
    replaceEl(a, span);
  }

  for (const a of Array.from(container.querySelectorAll('a[href]'))) cleanAnchorAttrs(a);

  // Clean span attributes safely from a snapshot of saved values.
  for (const el of Array.from(container.querySelectorAll('span'))) {
    const cls = el.getAttribute('class') || '';
    const ann = el.getAttribute('data-annotation');
    const style = el.getAttribute('style') || '';
    const cleanCls = ann ? cls : (cls === 'math' ? 'math' : '');
    for (const attr of Array.from(el.attributes || [])) el.removeAttribute(attr.name);
    if (cleanCls) el.setAttribute('class', cleanCls);
    if (ann) el.setAttribute('data-annotation', ann);
    if (/background-color|color\s*:|line-through/.test(style)) el.setAttribute('style', style);
  }

  for (const el of Array.from(container.querySelectorAll('*'))) {
    const t = el.tagName.toLowerCase();
    if (t === 'span' || t === 'a') continue;
    const keepAttrs = [];
    if (t === 'img') keepAttrs.push('src', 'alt', 'width', 'height', 'data-attachment-key', 'data-annotation');
    if (t === 'pre' && el.classList.contains('math')) keepAttrs.push('class');
    if (t === 'td' || t === 'th') keepAttrs.push('colspan', 'rowspan');
    for (const attr of Array.from(el.attributes || [])) {
      if (!keepAttrs.includes(attr.name)) el.removeAttribute(attr.name);
    }
  }

  // Unwrap generic div wrappers and flatten pre > code.
  for (const div of Array.from(container.querySelectorAll('div'))) {
    if (div.parentNode) {
      while (div.firstChild) div.parentNode.insertBefore(div.firstChild, div);
      div.parentNode.removeChild(div);
    }
  }
  for (const pre of Array.from(container.querySelectorAll('pre:not(.math)'))) {
    pre.textContent = pre.textContent || '';
  }

  const allItems = citationItems.filter((entry) => Array.isArray(entry.uris) && entry.uris.length);
  const root = doc.createElement('div');
  root.setAttribute('data-schema-version', '10');
  if (allItems.length) root.setAttribute('data-citation-items', encodeZoteroJSON(allItems));
  while (container.firstChild) root.appendChild(container.firstChild);
  return root.outerHTML;
}

function parsePageLink(href) {
  const clean = href.replace(/#.*$/, '');
  const m = clean.match(ZOTERO_PAGE_LINK_RE);
  if (!m) return null;
  const pageMatch = (m[4] || '').match(/[?&]page=([^&]+)/);
  return {
    key: m[1] || m[3],
    isGroup: !!m[2],
    groupId: m[2] || null,
    page: pageMatch ? parseInt(pageMatch[1], 10) || 1 : 1,
  };
}

function extractPlainTitle(html) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  return titleFromDocument(doc);
}

function titleFromDocument(doc) {
  const first = doc.body.querySelector('h1, h2, h3, p, li');
  const text = (first ? (first.textContent || '').trim() : (doc.body.textContent || '').trim()).replace(/\s+/g, ' ');
  return (text.length > 80 ? text.slice(0, 80) : text) || 'Zotero 笔记';
}

function sanitizeFileName(name) {
  return (name || '笔记')
    .replace(/[\\/:*?"<>|#^[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || '笔记';
}

function getLibraryPrefix(item) {
  if (item && item.links && item.links.self && item.links.self.href) {
    try {
      const m = new URL(item.links.self.href).pathname.match(/^\/api\/((?:users\/\d+|groups\/\d+))\/items\//);
      if (m) return m[1];
    } catch (_e) {
      // fall through
    }
  }
  const lib = (item && item.library) || {};
  return lib.type === 'group' ? `groups/${lib.id}` : 'users/0';
}

function itemToItemData(item, userIdFallback) {
  if (!item || !item.data) return null;
  const d = item.data;
  const prefix = item.library && item.library.type === 'group'
    ? `groups/${item.library.id}`
    : `users/${item.library && item.library.id || userIdFallback || '0'}`;
  const uri = `http://zotero.org/${prefix}/items/${item.key}`;
  const data = { id: uri, type: mapZoteroTypeToCSL(d.itemType), title: d.title || '' };
  if (Array.isArray(d.creators) && d.creators.length) {
    const authors = [];
    for (const c of d.creators) {
      if (c.creatorType && c.creatorType !== 'author') continue;
      if (c.name) authors.push({ literal: c.name });
      else authors.push({ family: c.lastName || '', given: c.firstName || '' });
    }
    if (authors.length) data.author = authors;
  }
  if (d.date) {
    const y = String(d.date).match(/\d{4}/);
    if (y) data.issued = { 'date-parts': [[Number(y[0])]] };
  }
  if (d.publicationTitle) data['container-title'] = d.publicationTitle;
  if (d.publisher) data.publisher = d.publisher;
  if (d.DOI) data.DOI = d.DOI;
  if (d.ISBN) data.ISBN = d.ISBN;
  return data;
}

function mapZoteroTypeToCSL(t) {
  const map = {
    journalArticle: 'article-journal',
    book: 'book',
    bookSection: 'chapter',
    conferencePaper: 'paper-conference',
    thesis: 'thesis',
    report: 'report',
    webpage: 'webpage',
    preprint: 'manuscript',
  };
  return map[t] || 'document';
}

function splitFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { fm: {}, body: raw };
  let fm = {};
  try {
    fm = parseYaml(m[1]) || {};
  } catch (_e) {
    fm = {};
  }
  return { fm, body: raw.slice(m[0].length) };
}

class ZoteroLocalClient {
  constructor(plugin) {
    this.plugin = plugin;
  }

  get baseUrl() {
    const port = this.plugin.settings.zoteroPort || 23119;
    return `http://127.0.0.1:${port}/api`;
  }

  lowerHeaders(headers) {
    const out = {};
    for (const k of Object.keys(headers || {})) out[k.toLowerCase()] = headers[k];
    return out;
  }

  async rawRequest(pathname, { method = 'GET', headers = {}, body = undefined } = {}) {
    const opts = {
      url: `${this.baseUrl}${pathname}`,
      method,
      headers: {
        'Zotero-API-Version': '3',
        'Zotero-Allowed-Request': '1',
        'Cache-Control': 'no-cache',
        ...headers,
      },
      throw: false,
    };
    if (body !== undefined) {
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
      opts.headers['Content-Type'] = 'application/json';
    }
    return requestUrl(opts);
  }

  async probe() {
    const res = await this.rawRequest('/users/0/items?limit=1');
    if (res.status !== 200) {
      throw new Error(`无法连接 Zotero 本地接口（HTTP ${res.status}），请确认 Zotero 正在运行且已开启本地 API。`);
    }
    const h = this.lowerHeaders(res.headers);
    if (h['zotero-server-id']) this.plugin.settings.zoteroServerId = h['zotero-server-id'];
    try {
      const arr = res.json || JSON.parse(res.text);
      if (Array.isArray(arr) && arr[0] && arr[0].library && arr[0].library.id) {
        this.plugin.settings.zoteroUserId = String(arr[0].library.id);
      }
    } catch (_e) {
      // Optional.
    }
    await this.plugin.saveSettings();
    return { serverId: this.plugin.settings.zoteroServerId };
  }

  async authorize(force = false) {
    if (!force && this.plugin.settings.zoteroApiKey) return this.plugin.settings.zoteroApiKey;
    const serverId = this.plugin.settings.zoteroServerId || (await this.probe()).serverId;
    const res = await this.rawRequest('/local/authorize', {
      method: 'POST',
      headers: serverId ? { 'Zotero-Server-ID': serverId } : {},
      body: { appName: 'Zotero Jump Paste' },
    });
    if (res.status === 429) throw new Error('Zotero 授权请求过于频繁，请等约 1 分钟后再试。');
    if (res.status !== 200) {
      throw new Error(`Zotero 未授予写入权限（HTTP ${res.status}）。请在 Zotero 弹窗中选择“Always Allow”。`);
    }
    const data = res.json || JSON.parse(res.text);
    if (!data.key) throw new Error('Zotero 授权响应中缺少 key。');
    this.plugin.settings.zoteroApiKey = data.key;
    await this.plugin.saveSettings();
    return data.key;
  }

  async writeRequest(pathname, method, bodyObj, extraHeaders = {}, _retried = false) {
    if (!this.plugin.settings.zoteroServerId) await this.probe();
    const key = await this.authorize(_retried);
    const headers = {
      'Zotero-API-Key': key,
      'Zotero-Server-ID': this.plugin.settings.zoteroServerId,
      ...extraHeaders,
    };
    const res = await this.rawRequest(pathname, { method, headers, body: bodyObj });
    if (res.status === 401 && !_retried) {
      await this.authorize(true);
      return this.writeRequest(pathname, method, bodyObj, extraHeaders, true);
    }
    return res;
  }

  async noteManifest() {
    const out=[];
    for (let start=0;;start+=100) {
      const res=await this.rawRequest('/users/0/items?itemType=note&include=none&limit=100&sort=dateModified&direction=desc&start='+start);
      if(res.status!==200) throw new Error('无法读取笔记版本（HTTP '+res.status+'）');
      const items=res.json || JSON.parse(res.text);
      for(const item of items) {
        const up=item.links?.up?.href;
        out.push({key:item.key,version:item.version,
          parentItem:up?.match(/\/items\/([A-Z0-9]{8})/i)?.[1] || item.data?.parentItem || ''});
      }
      const total=Number(this.lowerHeaders(res.headers)['total-results']);
      if(items.length<100 || out.length>=total) break;
    }
    return out;
  }

  async indexBatch(keys,query) {
    const res=await this.rawRequest('/users/0/items'+query+'&limit=100&itemKey='+keys.join(','));
    if(res.status!==200) throw new Error('无法读取 Zotero 索引（HTTP '+res.status+'）');
    return res.json || JSON.parse(res.text);
  }

  async noteParents(keys, previous={}) {
    const parents={};
    for(let i=0;i<keys.length;i+=100) {
      const batch=keys.slice(i,i+100);
      try {
        const versions=await this.indexBatch(batch,'/top?format=versions');
        const changed=[];
        for(const key of batch) {
          if(!Object.hasOwn(versions,key)) continue;
          if(previous[key] && previous[key].version===versions[key]) parents[key]=previous[key];
          else changed.push(key);
        }
        if(!changed.length) continue;
        const items=await this.indexBatch(changed,'/top?format=json');
        for(const {key,version,data,meta} of items) {
          if(!changed.includes(key)) continue;
          const authors=(data.creators||[]).map(a=>a.name || [a.lastName,a.firstName].filter(Boolean).join(' '));
          parents[key]={
            version,title:data.title || data.shortTitle || '',
            author:(meta?.creatorSummary || authors[0] || '').replace(/[\u2066-\u2069]/g,''),
            names:authors.join(' ').slice(0,512),
            year:(meta?.parsedDate || data.date || '').match(/\d{4}/)?.[0] || '',
          };
        }
      } catch(error) {
        for(const key of batch) if(previous[key]) parents[key]=previous[key];
        console.warn('无法更新部分所属文献',error);
      }
    }
    // Preserve order even when Zotero returns the changed subset in a different order.
    return Object.fromEntries(keys.filter(key=>parents[key]).map(key=>[key,parents[key]]));
  }

  async buildIndex(previous) {
    const manifest=await this.noteManifest();
    const old=new Map((previous?.notes||[]).map((note,i)=>[note.key,{note,i}]));
    const changed=[];
    // A local edit can move an unsynced note to the front without changing its version.
    let earliest=Infinity;
    for(let i=manifest.length-1;i>=0;i--) {
      const entry=manifest[i], hit=old.get(entry.key);
      if(!hit || hit.note.version!==entry.version || hit.note.parentItem!==entry.parentItem ||
          hit.i>earliest || hit.note.dirty) changed.push(entry.key);
      if(hit) earliest=Math.min(earliest,hit.i);
    }
    const fresh=new Map();
    for(let i=0;i<changed.length;i+=100) {
      const batch=changed.slice(i,i+100);
      const items=await this.indexBatch(batch,'?itemType=note');
      for(const item of items) if(batch.includes(item.key)) fresh.set(item.key,noteSummary(item));
      if(batch.some(key=>!fresh.has(key))) throw new Error('笔记列表发生变化，请重新拉取。');
    }
    const notes=manifest.map(({key})=>fresh.get(key)||old.get(key).note);
    const keys=[...new Set(notes.map(n=>n.parentItem).filter(Boolean))];
    const parents=await this.noteParents(keys,previous?.parents);
    return {schema:1,notes,parents};
  }

  async getItem(key, libPrefix = 'users/0') {
    const res = await this.rawRequest(`/${libPrefix}/items/${key}`);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`读取 Zotero 条目 ${key} 失败（HTTP ${res.status}）`);
    return res.json || JSON.parse(res.text);
  }

  async patchNote({ libPrefix = 'users/0', key, noteHtml, expectedVersion }) {
    return this.writeRequest(`/${libPrefix}/items/${key}`, 'PATCH', {
      note: noteHtml,
      version: expectedVersion,
    });
  }

  async createNote(noteHtml, parentItemKey = null) {
    await this.probe();
    const versionRes = await this.rawRequest('/users/0/items?limit=1');
    const libVersion = Number(this.lowerHeaders(versionRes.headers)['last-modified-version'] || 0);
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    let token = '';
    for (let i = 0; i < 32; i++) token += alphabet[Math.floor(Math.random() * alphabet.length)];
    const payload = [{ itemType: 'note', note: noteHtml }];
    if (parentItemKey) payload[0].parentItem = parentItemKey;
    const res = await this.writeRequest('/users/0/items', 'POST', payload, {
      'If-Unmodified-Since-Version': String(libVersion),
      'Zotero-Write-Token': token,
    });
    if (res.status !== 200) {
      throw new Error(`新建 Zotero 笔记失败（HTTP ${res.status}）：${res.text || ''}`);
    }
    const json = res.json || JSON.parse(res.text);
    const failed = json.failed && (json.failed['0'] || json.failed[0]);
    if (failed) throw new Error(`Zotero 拒绝了新笔记：${failed.message || JSON.stringify(failed)}`);
    const success = json.successful && (json.successful['0'] || json.successful[0]);
    const key = (success && success.key) || (json.success && json.success['0']);
    if (!key) throw new Error('新建笔记成功但未返回 key。');
    const created = await this.getItem(key, 'users/0');
    return { key, version: created ? created.version : libVersion };
  }

  async getImageBinary(attachmentKey) {
    const port = this.plugin.settings.zoteroPort || 23119;
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/users/0/items/${attachmentKey}/file`,
          headers: { 'Zotero-API-Version': '3', 'Zotero-Allowed-Request': '1' },
        },
        (res) => {
          const status = res.statusCode || 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            try {
              const loc = res.headers.location;
              if (loc.startsWith('file:///')) {
                let p = decodeURIComponent(new URL(loc).pathname);
                if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
                const ext = (path.extname(p).slice(1) || 'png').toLowerCase();
                fs.readFile(p, (err, buf) => {
                  if (err) resolve(null);
                  else resolve({ buffer: buf, ext });
                });
              } else {
                resolve(null);
              }
            } catch (_e) {
              resolve(null);
            }
            return;
          }
          if (status === 200) {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const ct = String(res.headers['content-type'] || '');
              const ext = ct.includes('jpeg') ? 'jpg' : ct.includes('gif') ? 'gif' : 'png';
              resolve({ buffer: Buffer.concat(chunks), ext });
            });
            return;
          }
          res.resume();
          resolve(null);
        }
      );
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => {
        req.destroy();
        resolve(null);
      });
    });
  }
}

function bufferToBase64(buf) {
  return Buffer.from(buf).toString('base64');
}

function preparePushSource(source) {
  let fence = '', block = 0;
  const images = [];
  const body = source.split(/\r?\n/).map((line, i) => {
    if (fence) {
      if (line.trim().startsWith(fence) && /^`+$|^~+$/.test(line.trim())) fence = '';
      return line;
    }
    const start = line.match(/^\s*(`{3,}|~{3,})/);
    if (start && !block) { fence = start[1]; return line; }
    if (block) {
      if (/^\s*\$\$(?=\s*(?:[-*+]|\d+[.)])\s)/.test(line)) {
        line = line.replace(/^(\s*\$\$)\s*/, '$1\n\n');
      }
      if (/\$\$\s*$/.test(line) || /^\s*\$\$\n/.test(line)) block = 0;
      else return line;
    } else if (/^\s*\$\$/.test(line) && !/\$\$.*\$\$\s*$/.test(line)) {
      block = i + 1;
      return line;
    }
    const visible = line.replace(/(`+).*?\1/g, '');
    for (const m of visible.matchAll(/(?<!\\)!(?:\[\[([^|\]]+\.(?:png|jpe?g|gif|webp))(?:\|[^\]]*)?\]\]|\[[^\]]*\]\(([^)]+)\))/gi)) {
      images.push(m[1] || m[2].replace(/^<|>$/g, '').split(/\s+"/)[0]);
    }
    return line;
  }).join('\n');
  if (block) throw new Error('正文第 ' + block + ' 行的块公式未正确闭合，请将结束符 $$ 单独放一行。');
  return {body, images};
}

function mimeFromExt(ext) {
  const e = (ext || '').toLowerCase();
  if (e === 'jpg' || e === 'jpeg') return 'image/jpeg';
  if (e === 'gif') return 'image/gif';
  if (e === 'webp') return 'image/webp';
  return 'image/png';
}

class ChoiceModal extends Modal {
  constructor(app, title, messageLines, choices, onCancel) {
    super(app);
    this.modalTitle = title;
    this.messageLines = Array.isArray(messageLines) ? messageLines : [messageLines];
    this.choices = choices;
    this.onCancelCallback = onCancel;
    this.resolved = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: this.modalTitle });
    for (const line of this.messageLines) {
      if (line) contentEl.createEl('p', { text: line });
    }
    const btnRow = contentEl.createDiv({ attr: { style: 'display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end; margin-top:16px;' } });
    for (const c of this.choices) {
      const btn = btnRow.createEl('button', { text: c.label });
      if (c.primary) btn.addClass('mod-cta');
      btn.addEventListener('click', () => {
        this.resolved = true;
        this.close();
        c.onSelect();
      });
    }
  }

  onClose() {
    this.contentEl.empty();
    if (!this.resolved && this.onCancelCallback) this.onCancelCallback();
  }
}

function askChoice(app, title, messageLines, choices) {
  return new Promise((resolve) => {
    const modal = new ChoiceModal(app, title, messageLines, choices.map((c) => ({
      ...c,
      onSelect: () => resolve(c.value),
    })), () => resolve('cancel'));
    modal.open();
  });
}

function noteSummary(item) {
  const {note,parentItem,dateModified}=item.data;
  // Strip embedded image payloads before constructing the temporary preview DOM.
  const html=(note||'').replace(/data:image\/[^"'\s>]+/gi,'');
  const doc=new DOMParser().parseFromString(html,'text/html');
  const title=titleFromDocument(doc);
  const plain=doc.body.textContent.trim().replace(/\s+/g,' ');
  const preview=(plain.startsWith(title)?plain.slice(title.length):plain).trim().slice(0,65);
  return {key:item.key,version:item.version,parentItem:parentItem||'',dateModified,title,preview};
}

function noteRow(note, parents, local) {
  const {key,title,preview,parentItem,dateModified}=note;
  const parent=parents[parentItem];
  const source=parent?.title || (parentItem?'所属条目 '+parentItem:'独立笔记');
  const detail=[parent?.author,parent?.year,dateModified?.slice(0,10),key].filter(Boolean).join(' · ');
  const search=[title,source,detail,parent?.names,parentItem,preview,local?.basename].filter(Boolean).join(' ');
  return {key,title,source,detail,preview,search,local,parentTitle:parent?.title};
}

class ZoteroNotePickerModal extends FuzzySuggestModal {
  constructor(app, notes, onChoose) {
    super(app);
    this.notes = notes;
    this.onChooseCallback = onChoose;
    this.setPlaceholder('搜文献名、作者、年份、笔记标题或正文开头…');
  }

  onClose() {
    super.onClose();
    this.release?.();
  }

  replaceRows(rows) {
    this.notes=rows;
    this.inputEl.dispatchEvent(new Event('input',{bubbles:true}));
  }

  getItems() {
    return this.notes;
  }

  getItemText(row) {
    return row.search;
  }

  renderSuggestion({item: row}, el) {
    el.createEl('strong', {text: (row.local ? '已关联 · ' : '') + row.title});
    el.createDiv({text: row.source});
    el.createDiv({cls: 'suggestion-note', text: row.detail});
    if (row.preview) el.createDiv({cls: 'suggestion-note', text: row.preview});
  }

  onChooseItem(item) {
    this.onChooseCallback(item);
  }
}

function validPart(p) {
  return p && !/^[.]|[. ]$|[\\/:*?"<>|\x00-\x1f]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p);
}

function folderChoices(paths,recent,home,input) {
  const q=input.trim().replace(/\\/g,'/').replace(/(.+)\/+$/, '$1');
  const all=new Set(paths), rows=[];
  const needle=q.toLowerCase();
  for(const folder of new Set([home,...recent.filter(p=>all.has(p)),...paths])){
    const str=folder.toLowerCase();
    let pos=-1;
    if(![...needle].every(c=>(pos=str.indexOf(c,pos+1))>=0)) continue;
    const score=!q || str===needle ? 0 : str.includes(needle)?1:2;
    rows.push({folder,score,create:!all.has(folder)});
  }
  rows.sort((a,b)=>a.score-b.score);
  if(q && rows[0]?.score!==0 && q.split('/').every(validPart))
    rows.splice(rows.length?1:0,0,{folder:q,create:true});
  return rows;
}

function parentFolder(path) {
  return path.includes('/') && path!=='/' ? path.slice(0,path.lastIndexOf('/')) || '/' : '/';
}

function folderTree(paths, expanded) {
  const children=new Map();
  for (const path of paths) {
    if (path==='/') continue;
    const parent=parentFolder(path);
    if (!children.has(parent)) children.set(parent,[]);
    children.get(parent).push(path);
  }
  const rows=[];
  function visit(folder,depth) {
    const branch=children.get(folder);
    rows.push({folder,depth,branch:!!branch});
    if (branch && expanded.has(folder)) for (const child of branch) visit(child,depth+1);
  }
  visit('/',0);
  return rows;
}

class PullDestination extends Modal {
  constructor(app,home,recent,name,done,current=null) {
    super(app);
    Object.assign(this,{home,recent,name,done,current});
  }
  onOpen() {
    const el=this.contentEl, moving=this.current!==null;
    el.addClass('zjp-picker');
    this.setTitle(moving?'移动到其他目录':'拉取到 Obsidian');
    el.createEl('style',{text:[
      '.zjp-picker input[type=text]{width:100%;display:block;margin:5px 0 10px}',
      '.zjp-picker .zjp-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:8px 0}',
      '.zjp-picker .zjp-list{height:clamp(120px,31vh,340px);overflow:auto;border:1px solid var(--background-modifier-border);border-radius:8px;padding:4px}',
      '.zjp-picker .zjp-row{display:flex;gap:7px;align-items:center;cursor:pointer;padding:6px;border-radius:5px;font-size:var(--font-ui-small)}',
      '.zjp-picker .zjp-row:hover{background:var(--background-modifier-hover)}',
      '.zjp-picker .zjp-row.is-selected{background:var(--background-modifier-active-hover);color:var(--text-accent);font-weight:600}',
      '.zjp-picker .zjp-row svg{width:16px;height:16px;display:block}',
      '.zjp-picker .zjp-row .zjp-arrow{width:18px;flex:none}',
      '.zjp-picker .zjp-path{overflow-wrap:anywhere;margin:10px 0;font-size:var(--font-ui-small)}',
      '.zjp-picker .zjp-actions{justify-content:flex-end}'
    ].join('\n')});
    const paths=['/',...this.app.vault.getAllLoadedFiles().filter(f=>f.children && f.path!=='/')
      .map(f=>f.path).sort((a,b)=>a.localeCompare(b,'zh-CN',{numeric:true}))];
    const existing=new Set(paths), expanded=new Set(['/']);
    const label=p=>p==='/'?'仓库根目录':p;
    const button=(parent,text,click)=>{
      const b=parent.createEl('button',{text,type:'button'});
      b.onclick=click;
      return b;
    };
    const search=el.createEl('input',{type:'text',placeholder:'搜索文件夹，或输入仓库内路径'});
    search.setAttribute('aria-label','搜索文件夹');
    const quick=el.createDiv({cls:'zjp-bar'});
    const list=el.createDiv({cls:'zjp-list'});
    const destination=el.createDiv({cls:'zjp-path'});
    destination.setAttribute('aria-live','polite');
    const child=el.createEl('label',{text:'新建子文件夹'});
    const childInput=child.createEl('input',{type:'text',placeholder:'输入名称，也可以输入多级目录，如 教材/第一章'});
    child.hidden=true;
    const field=el.createEl('label',{text:'文件名'});
    const name=field.createEl('input',{type:'text'});
    name.value=this.name;
    const hint=el.createDiv({cls:'setting-item-description'});
    const actions=el.createDiv({cls:'zjp-bar zjp-actions'});
    const add=button(actions,'＋ 新建文件夹',()=>{
      child.hidden=!child.hidden;
      childInput.value='';
      add.setText(child.hidden?'＋ 新建文件夹':'取消新建');
      update();
      (child.hidden?search:childInput).focus();
    });
    add.style.marginRight='auto';
    button(actions,'取消',()=>this.close());
    const ok=button(actions,moving?'确认移动':'确认拉取',submit);
    ok.addClass('mod-cta');
    let rows=[],index=0,selected=this.current??this.home;
    const self=this;
    function value() {
      const sub=childInput.value.trim().replace(/\\/g,'/');
      const base=name.value.trim().replace(/\.md$/i,'').trim();
      const folder=child.hidden?selected:(selected==='/'?'':selected+'/')+sub;
      if (!selected) return {error:'请选择仓库中的文件夹'};
      if (!child.hidden && !sub.split('/').every(validPart)) return {error:'请填写有效的子文件夹名称'};
      if (folder!=='/' && !folder.split('/').every(validPart)) return {error:'路径无效，请选择其他目录'};
      if (!validPart(base)) return {error:'请修改文件名'};
      return {folder,base};
    }
    function update() {
      const v=value();
      ok.disabled=!!v.error;
      destination.setText('保存到　'+(selected?label(v.folder||selected):'未选择')+
        (v.folder && !existing.has(v.folder)?'（确认后新建）':''));
      hint.setText(v.error || (moving?'只移动本地文件，保留正文和 Zotero 关联。':'↑ ↓ 选择　← → 折叠或展开　Tab 改名　Enter 拉取'));
    }
    function submit() {
      const v=value();
      if (v.error) return update();
      self.result=v;
      self.close();
    }
    function reveal(folder) {
      search.value='';
      selected=folder;
      for(let p=parentFolder(folder);p!=='/';p=parentFolder(p)) expanded.add(p);
      expanded.add('/');
      render();
      search.focus();
    }
    function render() {
      const query=search.value.trim();
      rows=query?folderChoices(paths,self.recent,self.home,query):folderTree(paths,expanded);
      if (!query && !existing.has(self.home)) rows.unshift({folder:self.home,create:true});
      index=Math.max(0,rows.findIndex(r=>r.folder===selected));
      selected=rows[index]?.folder;
      list.replaceChildren();
      if (!rows.length) list.createDiv({text:'没有匹配的文件夹，请检查路径。'});
      rows.forEach(({folder,depth,branch,create},i)=>{
        const row=list.createDiv({cls:'zjp-row'});
        row.style.paddingLeft=(6+16*(depth||0))+'px';
        row.title=label(folder);
        const arrow=row.createSpan({cls:'zjp-arrow'});
        if (branch) setIcon(arrow,expanded.has(folder)?'chevron-down':'chevron-right');
        setIcon(row.createSpan(),folder==='/'?'vault':expanded.has(folder)?'folder-open':'folder');
        row.createSpan({text:query||create?label(folder):folder==='/'?self.app.vault.getName():folder.split('/').pop()}).style.overflowWrap='anywhere';
        const tag=create?'新建':folder===self.current?'当前位置':folder===self.home?'默认':'';
        if(tag) row.createSpan({text:tag,cls:'setting-item-description'}).style.marginLeft='auto';
        row.onclick=()=>{
          if (query && !create) return reveal(folder);
          selected=folder;
          if (branch) expanded.has(folder)?expanded.delete(folder):expanded.add(folder);
          render();
          search.focus();
        };
        if (i===index) row.addClass('is-selected');
      });
      list.querySelector('.is-selected')?.scrollIntoView({block:'nearest'});
      update();
    }
    button(quick,'默认目录',()=>reveal(this.home)).title=this.home;
    if (moving) button(quick,'当前位置',()=>reveal(this.current));
    const recent=this.recent.filter(p=>existing.has(p));
    if (recent.length) {
      const select=quick.createEl('select',{cls:'dropdown'});
      select.style.maxWidth='48%';
      select.createEl('option',{text:'最近使用',value:''});
      for(const p of recent) select.createEl('option',{text:label(p),value:p});
      select.onchange=()=>{if(select.value) reveal(select.value);select.value='';};
    }
    search.oninput=()=>{if(!search.value.trim()) return reveal(this.current??this.home);selected=null;render();};
    childInput.oninput=name.oninput=update;
    search.onkeydown=childInput.onkeydown=name.onkeydown=e=>{
      if (e.isComposing || e.keyCode===229) return;
      const row=rows[index];
      if(e.key==='Enter') submit();
      else if(e.target!==search) return;
      else if(e.key==='Tab' && !e.shiftKey) (child.hidden?name:childInput).focus();
      else if(row && ['ArrowDown','ArrowUp'].includes(e.key)) {
        selected=rows[Math.max(0,Math.min(rows.length-1,index+(e.key==='ArrowDown'?1:-1)))].folder;
        render();
      } else if(row && !search.value && e.key==='ArrowRight' && row.branch) {
        if(expanded.has(selected)) selected=rows[index+1].folder;
        else expanded.add(selected);
        render();
      } else if(row && !search.value && e.key==='ArrowLeft') {
        if(!expanded.delete(selected)) selected=parentFolder(selected);
        render();
      } else return;
      e.preventDefault();e.stopPropagation();
    };
    reveal(selected);
  }
  onClose(){this.contentEl.empty();this.done(this.result);}
}

// Keep comparisons local and bounded even for large imported notes.
function compareLines(remote, local) {
  const lines = text => stripBridgeBlock(text).body.replace(/\r\n?/g, '\n')
    .replace(/^\n+/, '').split('\n');
  const a = lines(remote), b = lines(local);
  let i = 0, j = 0, n = a.length, m = b.length;
  while (i < n && i < m && a[i] === b[i]) i++;
  j = i;
  while (n > i && m > j && a[n-1] === b[m-1]) { n--; m--; }
  const changes = [];
  const width = m-j+1, size = (n-i+1)*width;
  const pos = (x,y) => (n-x)*width + m-y;
  const dp = size <= 1000000 ? new Uint32Array(size) : null;
  if (dp) {
    for (let x=n-1; x>=i; x--) for (let y=m-1; y>=j; y--) {
      dp[pos(x,y)] = a[x] === b[y] ? 1+dp[pos(x+1,y+1)]
        : Math.max(dp[pos(x+1,y)],dp[pos(x,y+1)]);
    }
  }
  while (i<n || j<m) {
    if (i<n && j<m && a[i]===b[j]) { i++; j++; continue; }
    if (i<n && (j===m || !dp || dp[pos(i+1,j)]>=dp[pos(i,j+1)]))
      changes.push(['−',i+1,a[i++]]);
    else changes.push(['+',j+1,b[j++]]);
  }
  return {changes, coarse: !dp};
}

class NoteDifferences extends Modal {
  constructor(app, name, result) { super(app); this.name=name; this.result=result; }
  onOpen() {
    const {changes,coarse}=this.result;
    this.titleEl.setText('两端差异 · '+this.name);
    const el=this.contentEl;
    this.modalEl.style.width='min(840px, 90vw)';
    el.createEl('p',{text:changes.length ? '− Zotero　 + Obsidian　 数字为各自的正文行号' : '两端 Markdown 正文一致。'});
    el.createEl('small',{text:'只比较转换后的正文，不比较属性或图片二进制内容。'+(coarse?' 内容较长，按整段展示差异。':'')});
    let index=0;
    const rows=el.createDiv();
    const more=el.createEl('button',{text:'继续显示'});
    el.createEl('button',{text:'关闭'}).onclick=()=>this.close();
    const render=()=>{
      const stop=Math.min(index+150,changes.length);
      while(index<stop) {
        const [sign,line,value]=changes[index++];
        const row=rows.createDiv({text:sign+' '+line+'  '+value});
        Object.assign(row.style,{whiteSpace:'pre-wrap',overflowWrap:'anywhere',padding:'5px 8px',
          background:sign==='+'?'rgba(var(--color-green-rgb), .14)':'rgba(var(--color-red-rgb), .14)'});
      }
      if(index===changes.length) more.remove();
    };
    more.onclick=render;
    render();
  }
}

function itemUrl(lib, key, pdf=false) {
  if (!/^(users|groups)\/\d+$/.test(lib) || !/^[A-Z0-9]{8}$/.test(key)) throw new Error('Zotero 关联信息无效');
  return 'zotero://'+(pdf?'open-pdf':'select')+'/'+(lib.startsWith('groups/')?lib:'library')+'/items/'+key;
}

function excerptStyleExtension() {
  const {Decoration, MatchDecorator, ViewPlugin}=require('@codemirror/view');
  const matcher=new MatchDecorator({
    regexp:/\[(?:\\[^\n]|[^\[\]\\\n])+\](?=\(zotero:\/\/open(?:-pdf)?\/)/gi,
    decoration:Decoration.mark({class:'zjp-excerpt'}),
  });
  return ViewPlugin.fromClass(class {
    constructor(view) { this.decorations=matcher.createDeco(view); }
    update(update) { this.decorations=matcher.updateDeco(update,this.decorations); }
  },{decorations:plugin=>plugin.decorations});
}

class ZoteroJumpPastePlugin extends Plugin {
  updateExcerptStyle() {
    const enabled=this.settings.hideZoteroUnderline!==false;
    this.excerptExtensions.length=0;
    if (enabled) this.excerptExtensions.push(excerptStyleExtension());
    this.excerptStyle.textContent=enabled ? [
      '.markdown-rendered a:is([href^="zotero://open/"],[href^="zotero://open-pdf/"])',
      '.markdown-source-view .zjp-excerpt .cm-underline',
      '.markdown-source-view .cm-underline:has(.zjp-excerpt)',
      '.markdown-source-view .cm-underline.zjp-excerpt',
    ].join(',')+' { text-decoration-line: none !important; }' : '';
  }

  async onload() {
    await this.loadSettings();
    this.excerptStyle=document.head.createEl('style');
    this.register(()=>this.excerptStyle.remove());
    this.excerptExtensions=[];
    this.updateExcerptStyle();
    this.registerEditorExtension(this.excerptExtensions);
    this.client = new ZoteroLocalClient(this);
    this.noteActions=new Map();
    const refresh=()=>this.syncNoteActions();
    this.app.workspace.onLayoutReady(()=>{if(this.noteActions) refresh();});
    for(const event of ['layout-change','file-open','active-leaf-change'])
      this.registerEvent(this.app.workspace.on(event,refresh));
    this.registerEvent(this.app.metadataCache.on('changed',file=>{
      if(this.app.workspace.getLeavesOfType('markdown').some(l=>l.view.file===file)) this.syncNoteActions(file);
    }));

    this.registerDomEvent(window,'keydown',event=>{
      const mode=specialPasteMode(event,this.app.hotkeyManager,this.manifest.id);
      if (!mode) return;
      const view=this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view?.file || view.getMode()!=='source' || !view.editor ||
          !view.contentEl.contains(event.target) || !event.target.closest?.('.cm-content')) return;
      this.pendingPasteMode=mode;
      window.clearTimeout(this.pendingPasteTimer);
      this.pendingPasteTimer=window.setTimeout(()=>{this.pendingPasteMode=null;},800);
    },{capture:true});
    for (const [mode,id] of Object.entries(PASTE_COMMANDS)) {
      this.addCommand({
        id,
        name:mode==='compact'?'粘贴 Zotero 摘录（仅跳转，无条目后缀）':'粘贴 Zotero 纯文本或纯图片（无跳转）',
        editorCallback:()=>this.pasteShortcut(mode),
      });
    }
    this.registerDomEvent(document, 'paste', (event) => this.handlePaste(event), { capture: true });
    this.registerDomEvent(document, 'click', event => this.areaMenu(event), {capture: true});
    this.addRibbonIcon('book-open', '从 Zotero 拉取笔记（手动）', () => this.pullNotePicker());

    this.addCommand({
      id: 'pull-zotero-note',
      name: '从 Zotero 拉取整篇笔记到 Obsidian',
      callback: () => this.pullNotePicker(),
    });
    this.addCommand({
      id: 'rebuild-zotero-index',
      name: '重建 Zotero 笔记索引',
      callback: () => this.pullNotePicker(true),
    });
    this.addCommand({
      id: 'refresh-current-zotero-note',
      name: '从 Zotero 拉取最新内容覆盖当前笔记',
      callback: () => this.refreshCurrentFromZotero(),
    });
    this.addCommand({
      id: 'push-current-zotero-note',
      name: '将当前笔记推回 Zotero 原笔记',
      checkCallback: (checking) => {
        const file = this.getActiveFile();
        if (checking) return !!file;
        if (file) this.pushCurrentToZotero(file);
        return true;
      },
    });
    this.addCommand({
      id: 'push-current-as-new-zotero-note',
      name: '将当前笔记作为新笔记推送到 Zotero',
      checkCallback: (checking) => {
        const file = this.getActiveFile();
        if (checking) return !!file;
        if (file) this.pushAsNewZoteroNote(file);
        return true;
      },
    });
    this.addCommand({
      id: 'toggle-zotero-push-mode',
      name: '切换 Zotero 推回批注样式（原生高亮 / 普通超链接）',
      callback: async () => {
        this.settings.pushMode = this.settings.pushMode === 'highlight' ? 'link' : 'highlight';
        await this.saveSettings();
        new Notice(`推回样式已切换为：${this.settings.pushMode === 'highlight' ? '原生高亮块（带悬浮菜单）' : '普通超链接'}`);
      },
    });

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor, view) => {
        if (!view || !view.file) return;
        const file = view.file;
        const linkedKey = this.app.metadataCache.getFileCache(file)?.frontmatter?.zotero_note;
        if (linkedKey) {
          menu.addSeparator();
          menu.addItem((item) => {
            item.setTitle('推回 Zotero 原笔记')
              .setIcon('upload')
              .onClick(() => this.pushCurrentToZotero(file));
          });
          menu.addItem(item=>item.setTitle('移动到其他目录').setIcon('folder-input')
            .onClick(()=>this.moveLinked(file)));
          menu.addItem((item) => {
            item.setTitle('从 Zotero 重新拉取最新内容')
              .setIcon('download')
              .onClick(() => this.refreshCurrentFromZotero(file));
          });
        }
      })
    );

    this.addSettingTab(new ZoteroJumpPasteSettingTab(this.app, this));
  }

  syncNoteActions(changed) {
    const live=new Set();
    for (const {view} of this.app.workspace.getLeavesOfType('markdown')) {
      if (!(view instanceof MarkdownView)) continue;
      live.add(view);
      if (changed && view.file!==changed) continue;
      const button=this.noteActions.get(view);
      const linked=view.file && this.app.metadataCache.getFileCache(view.file)?.frontmatter?.zotero_note;
      if (linked && !button?.isConnected) {
        button?.remove();
        const action=view.addAction('book-open','Zotero · 笔记操作',event=>{
          const file=view.file;
          const fm=file && this.app.metadataCache.getFileCache(file)?.frontmatter;
          if (fm?.zotero_note) this.showNoteActions(file,fm,event);
        });
        action.setText('Z');
        action.addClass('zjp-note-action');
        Object.assign(action.style,{fontWeight:'800',fontFamily:'Georgia, serif',fontSize:'18px',color:'var(--text-error)'});
        this.noteActions.set(view,action);
      } else if (!linked && button) {
        button.remove();
        this.noteActions.delete(view);
      }
    }
    for (const [view,button] of this.noteActions) if (!live.has(view)) {
      button.remove();
      this.noteActions.delete(view);
    }
  }

  showNoteActions(file,fm,event) {
    const lib=String(fm.zotero_lib||'users/0'), key=String(fm.zotero_note);
    const parent=String(fm.zotero_parent||'');
    try { itemUrl(lib,key); if(parent) itemUrl(lib,parent); }
    catch(e) { new Notice(e.message); return; }
    const menu=new Menu();
    const label=text=>{
      let labelItem;
      menu.addItem(i=>{labelItem=i; i.setTitle(text).setDisabled(true);});
      return labelItem;
    };
    const add=(title,icon,fn)=>menu.addItem(i=>i.setTitle(title).setIcon(icon).onClick(async()=>{
      try {
        const now=this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (String(now?.zotero_note)!==key || String(now?.zotero_lib||'users/0')!==lib ||
            String(now?.zotero_parent||'')!==parent) throw new Error('笔记关联已变化，请重新打开菜单');
        await fn();
      } catch(e) { new Notice('Zotero 操作失败 · '+(e.message||e)); }
    }));
    if (parent) {
      const cached=lib==='users/0' && this.readIndex()?.parents[parent];
      const title=label(cached?.title || file.basename);
      const info=label([cached?.author,cached?.year].filter(Boolean).join(' · ') || '正在读取文献信息…');
      this.client.getItem(parent,lib).then(item=>{
        if (!item) return info.setTitle('未找到所属条目');
        const {data,meta}=item;
        title.setTitle(data.title || file.basename);
        const creator=data.creators?.[0];
        info.setTitle([meta?.creatorSummary || creator?.name || creator?.lastName,
          (meta?.parsedDate || data.date || '').match(/\d{4}/)?.[0]].filter(Boolean).join(' · ') || '暂无作者和年份');
      }).catch(()=>{if(!cached?.author && !cached?.year) info.setTitle('文献信息暂不可用');});
    } else label('独立笔记 · '+file.basename);
    menu.addSeparator();
    if (parent) add('打开原始 PDF','file-text',()=>this.openParentPdf(parent,lib));
    add(parent?'打开 Zotero 条目':'打开 Zotero 笔记','external-link',
      ()=>require('electron').shell.openExternal(itemUrl(lib,parent||key)));
    menu.addSeparator();
    add('推回当前笔记','upload',()=>this.pushCurrentToZotero(file));
    add('拉取最新笔记','download',()=>this.refreshCurrentFromZotero(file));
    add('查看两端差异','git-compare',()=>this.compareNote(file,key,lib));
    add('恢复历史版本','history',()=>{
      const recovery=this.app.internalPlugins?.getPluginById?.('file-recovery');
      if (!recovery?.enabled || !recovery.instance?.openModal)
        return new Notice('请在 Obsidian 核心插件中启用「文件恢复」，通过其设置查看快照。');
      recovery.instance.openModal(file.path);
    });
    menu.addSeparator();
    label('已关联 · '+key).setIcon('check');
    menu.showAtMouseEvent(event);
    return menu;
  }

  async openParentPdf(parent,lib) {
    const pdfs=[];
    for(let start=0;;start+=100) {
      const response=await this.client.rawRequest('/'+lib+'/items/'+parent+'/children?itemType=attachment&limit=100&start='+start);
      if(response.status!==200) throw new Error('无法读取附件 · HTTP '+response.status);
      const rows=response.json;
      pdfs.push(...rows.filter(({data})=>data.contentType==='application/pdf' || /\.pdf$/i.test(data.filename||'')));
      if(rows.length<100) break;
    }
    if(!pdfs.length) return new Notice('该条目没有 PDF 附件。');
    const key=pdfs.length===1 ? pdfs[0].key : await askChoice(this.app,'选择 PDF',[],
      pdfs.map(({key,data})=>({label:data.filename||data.title||key,value:key})));
    if(pdfs.some(pdf=>pdf.key===key)) await require('electron').shell.openExternal(itemUrl(lib,key,true));
  }

  async compareNote(file,key,lib) {
    const item=await this.client.getItem(key,lib);
    if(item?.data?.itemType!=='note') throw new Error('未找到关联的 Zotero 笔记');
    const converter=new ZoteroHTMLConverter({storeAnnotationMeta:this.settings.storeAnnotationMeta!==false,onImage:(id,img)=>{
      const folder='Zotero Notes/attachments/';
      if(id) {
        for(const ext of ['png','jpg','jpeg','gif','webp','svg']) {
          const path=folder+id+'.'+ext;
          if(this.app.vault.getAbstractFileByPath(path)) return path;
        }
        return folder+id+'.png';
      }
      const inline=/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(img.getAttribute('src'));
      if(!inline) return '未导入图片';
      return folder+'inline-'+require('crypto').createHash('sha256').update(Buffer.from(inline[2],'base64')).digest('hex').slice(0,20)+'.'+inline[1];
    }});
    const remote=converter.convert(item.data.note||'').markdown;
    const local=splitFrontmatter(await this.getLiveMarkdownText(file)).body;
    new NoteDifferences(this.app,file.basename,compareLines(remote,local)).open();
  }

  getActiveFile() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view && view.file ? view.file : null;
  }

  getLiveMarkdownText(file) {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const v = leaf.view;
      if (v?.file?.path !== file.path) continue;
      // The hidden editor in reading view may still contain the previous file revision.
      if (v.getMode?.() === 'source' && v.editor) return v.editor.getValue();
    }
    return this.app.vault.read(file);
  }

  async getFileMeta(file) {
    const cached = this.app.metadataCache.getFileCache(file);
    if (cached && cached.frontmatter) return cached.frontmatter;
    const raw = await this.getLiveMarkdownText(file);
    const { fm } = splitFrontmatter(raw);
    return fm || {};
  }

  convertClipboard(html, text = '', keepCitation=this.settings.keepCitation) {
    if (!/data-annotation\s*=|href\s*=\s*["']?zotero:\/\/open/i.test(html)) {
      const clips = textClips(html, text, keepCitation);
      if (clips) return clips;
    }
    if (isZoteroClipboardHTML(html)) {
      const converter = new ZoteroHTMLConverter({ keepCitation, storeAnnotationMeta: false });
      const result = converter.convert(html);
      if (result.markdown.trim()) return result.markdown.trim();
    }
    return null;
  }

  async pasteAreas(view, clips, mode='default') {
    const {editor, file} = view;
    const original = editor.getValue();
    const start = editor.getCursor('from'), end = editor.getCursor('to');
    const folder = 'Zotero Notes/attachments';
    const parts = [];
    for (const clip of clips) {
      const bytes = await readAreaImage(clip);
      await this.ensureFolder(folder);
      const {dest,markdown}=areaOutput(clip,bytes,mode,this.settings.keepCitation);
      const existing = this.app.vault.getAbstractFileByPath(dest);
      if (!existing) await this.app.vault.createBinary(dest, bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length));
      else if (!bytes.equals(Buffer.from(await this.app.vault.readBinary(existing)))) throw new Error('框选图已变化，同名图片已保留，请先重命名旧图。');
      parts.push(markdown);
    }
    if (view.file !== file || editor.getValue() !== original) throw new Error('编辑位置已变化，请再次粘贴。');
    const prefix = start.ch ? '\n' : '';
    const suffix = end.ch < editor.getLine(end.line).length ? '\n' : '';
    editor.replaceRange(prefix + parts.join('\n\n') + suffix, start, end);
  }

  areaMenu(event) {
    const img = event.target?.closest?.('.markdown-source-view img, .markdown-preview-view img');
    if (!img || event.button !== 0 || event.altKey || event.ctrlKey || event.shiftKey) return;
    const src = img.closest('.internal-embed')?.getAttribute('src') || img.getAttribute('src') || '';
    const clip = areaTarget(src.split('?')[0].split('/').pop());
    if (!clip) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu();
    menu.addItem(i => i.setTitle('转到 Zotero 原文框选位置').setIcon('external-link')
      .onClick(() => require('electron').shell.openExternal(clip.url)));
    menu.addItem(i => i.setTitle('复制原文链接').setIcon('link').onClick(() => navigator.clipboard.writeText(clip.url)));
    menu.showAtMouseEvent(event);
  }


  async selectionMarkdown(a,keepCitation=this.settings.keepCitation) {
    const id = a.attachmentItemID;
    if (this.lastSelectionSource?.id !== id) {
      this.lastSelectionSource = {id, row:await selectionSource(id)};
    }
    const {key,groupID,title} = this.lastSelectionSource.row;
    const page = a.position.pageIndex + 1;
    const label = String(a.pageLabel || page);
    const scope = groupID ? 'groups/' + groupID : 'library';
    let url = 'zotero://open-pdf/' + scope + '/items/' + key + '?page=' + page;
    if (this.settings.storeAnnotationMeta !== false) {
      const data = {position:a.position, pageLabel:label};
      const ref = await this.saveAnnotationData(key, {key, scope, ann:{selection:{type:'highlight',data}}, images:{}});
      url += '#zs' + ref.slice(9);
    }
    const citation = keepCitation && title ? '（' + normalizeInline(title) + '，第 ' + label + ' 页）' : '';
    return makeMarkdownLink(normalizeInline(a.text),url) + citation;
  }

  async pasteSelection(view, a, text, keepCitation) {
    const {editor,file} = view;
    const from = editor.getCursor('from'), to = editor.getCursor('to'), original = editor.getValue();
    let md = text;
    try { md = await this.selectionMarkdown(a,keepCitation); }
    catch (e) { new Notice('无法生成 Zotero 跳转，保留原文。' + e.message); }
    if (view.file !== file || editor.getValue() !== original) {
      new Notice('笔记已变化，请在目标位置重新粘贴。');
      return;
    }
    editor.replaceRange(md, from, to);
  }

  readPasteClipboard() {
    const clipboard=require('electron').clipboard;
    const raw=clipboard.readText();
    return {raw,html:raw.trimStart().startsWith('[image]') ? '' : clipboard.readHTML()};
  }

  pasteShortcut(mode, event) {
    const view=this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file || view.getMode()!=='source' || !view.editor) return false;
    if (event && (!view.contentEl.contains(event.target) || !event.target.closest?.('.cm-content'))) return false;
    try {
      const {raw,html}=this.readPasteClipboard();
      const handled=this.routePaste(view,raw,html,mode,true,()=>{
        event?.preventDefault();
        event?.stopImmediatePropagation();
      });
      if (!handled && !event) new Notice('剪贴板中未识别到 Zotero 摘录。');
      return handled;
    } catch (error) {
      new Notice('无法粘贴 Zotero 摘录 · '+error.message);
      return false;
    }
  }

  handlePaste(event) {
    if (!event?.clipboardData || event.defaultPrevented) return;
    const view=this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.editor || !view.contentEl.contains(event.target)) return;
    const mode=this.pendingPasteMode || 'default';
    this.pendingPasteMode=null;
    window.clearTimeout(this.pendingPasteTimer);
    const raw=event.clipboardData.getData('text/plain');
    const html=raw.trimStart().startsWith('[image]') ? '' : event.clipboardData.getData('text/html');
    const source=view.file && view.getMode()==='source' && event.target?.closest?.('.cm-editor');
    return this.routePaste(view,raw,html,mode,source,()=>{
      event.preventDefault();
      event.stopPropagation();
    });
  }

  routePaste(view,raw,html,mode,source,consume) {
    const text=raw.trim();
    const clips=text.startsWith('[image]') ? areaClips(text) : [];
    if (clips.length && source) {
      consume();
      this.pasteAreas(view,clips,mode).catch(err=>new Notice('框选粘贴失败：'+err.message));
      return true;
    }
    const citation=mode==='default' && this.settings.keepCitation!==false;
    let md;
    if (mode==='plain') md=cleanExcerpt(html,text,true);
    else {
      if (mode==='compact' && html) {
        html=cleanExcerpt(html,text,false);
        if (!html) return false;
      }
      md=this.convertClipboard(html,text,citation);
    }
    if (md) {
      consume();
      view.editor.replaceSelection(md);
      return true;
    }
    if (!source || !text || html) return false;
    let selection;
    try {
      const clipboard=require('electron').clipboard;
      selection=pdfSelection(clipboard.readBuffer('application/x-moz-custom-clipdata'),text);
    } catch { return false; }
    if (!selection) return false;
    consume();
    if (mode==='plain') view.editor.replaceSelection(raw);
    else this.pasteSelection(view,selection,raw,citation);
    return true;
  }

  // ---------- Pull ----------

  onunload() {
    for(const action of this.noteActions.values()) action.remove();
    this.noteActions=null;
    this.indexTask=null;
    this.picker?.close();
  }

  get indexKey() { return 'zotero-jump-paste:notes:v1:'+(this.settings.zoteroPort||23119); }

  readIndex() {
    try {
      const index=this.app.loadLocalStorage(this.indexKey);
      if(index?.schema===1 && index.parents && Array.isArray(index.notes) &&
        index.notes.every(n=>n && /^[A-Z0-9]{8}$/i.test(n.key) && typeof n.title==='string')) return index;
    } catch { /* A missing or damaged index is rebuilt on demand. */ }
    return null;
  }

  saveIndex(index) {
    try { this.app.saveLocalStorage(this.indexKey,index); }
    catch { new Notice('索引无法保存，本次仍可正常拉取。'); }
  }

  invalidateNote(key) {
    const index=this.readIndex();
    const note=index?.notes.find(n=>n.key===key);
    if(note) { note.dirty=true; this.saveIndex(index); }
    this.indexRevision=(this.indexRevision||0)+1;
  }

  indexRows(index) {
    const linked=new Map();
    for(const file of this.app.vault.getMarkdownFiles()) {
      const fm=this.app.metadataCache.getFileCache(file)?.frontmatter;
      if(fm?.zotero_note && (fm.zotero_lib||'users/0')==='users/0' && !linked.has(String(fm.zotero_note)))
        linked.set(String(fm.zotero_note),file);
    }
    return index.notes.map(n=>noteRow(n,index.parents,linked.get(n.key)));
  }

  async pullNotePicker(force=false) {
    if(this.picker?.inputEl?.isConnected) { this.picker.inputEl.focus(); return; }
    const cached=force?null:this.readIndex();
    if(this.indexTask && !cached?.notes.length && !force) return;
    const revision=this.indexRevision||0;
    const open=index=>{
      const picker=new ZoteroNotePickerModal(this.app,this.indexRows(index),row=>
        this.pullNoteItemToVault({key:row.key,summary:true,data:{title:row.title}},row.parentTitle));
      picker.release=()=>{if(this.picker===picker) this.picker=null;};
      this.picker=picker;
      picker.open();
      return picker;
    };
    const picker=cached?.notes.length?open(cached):null;
    const progress=picker?null:new Notice('正在建立 Zotero 笔记索引…',0);
    const task=(!force && this.indexTask) || this.client.buildIndex(cached);
    this.indexTask=task;
    try {
      const index=await task;
      if(this.indexTask!==task || revision!==(this.indexRevision||0)) return;
      if(JSON.stringify(index)===JSON.stringify(cached) && picker) return;
      this.saveIndex(index);
      if(!index.notes.length) {
        if(this.picker?.inputEl.isConnected) this.picker.close();
        new Notice('Zotero 文库中还没有笔记。');
      } else if(!picker) open(index);
      else if(this.picker?.inputEl.isConnected) this.picker.replaceRows(this.indexRows(index));
    } catch(e) {
      if(this.indexTask!==task) return;
      const reason=/ERR_CONNECTION_REFUSED|ECONNREFUSED/.test(e.message)?'无法连接 Zotero，请先启动 Zotero 并启用本地 API。':e.message;
      new Notice((picker?'当前为缓存列表，更新失败。':'')+reason);
    } finally {
      progress?.hide();
      if(this.indexTask===task) this.indexTask=null;
    }
  }

  async freshNote(item) {
    if(!item.summary) return item;
    const current=await this.client.getItem(item.key);
    if(!current || current.data?.itemType!=='note' || current.data.deleted)
      throw new Error('原笔记已删除或不可用，请重新打开笔记列表。');
    const cached=this.readIndex()?.notes.find(n=>n.key===item.key);
    if(cached && cached.dateModified!==current.data.dateModified) this.invalidateNote(item.key);
    return current;
  }

  chooseDestination(name,current=null) {
    const home=this.settings.pullFolder || 'Zotero Notes';
    return new Promise(resolve=>new PullDestination(this.app,home,this.settings.recentFolders || [],name,resolve,current).open());
  }

  availablePath(folder,base,source=null) {
    const stem=(folder==='/'?'':folder+'/')+base;
    for(let i=1;;i++) {
      const path=stem+(i===1?'':' ('+i+')')+'.md';
      const found=this.app.vault.getAbstractFileByPathInsensitive(path);
      if(!found || found===source) return path;
    }
  }

  async rememberFolder(folder) {
    this.settings.recentFolders=[...new Set([folder,...(this.settings.recentFolders||[])])].slice(0,5);
    await this.saveSettings();
  }

  async moveLinked(file) {
    const original=file.path;
    try {
      const dest=await this.chooseDestination(file.basename,parentFolder(original));
      if(!dest) return;
      if(file.path!==original || this.app.vault.getAbstractFileByPath(original)!==file)
        throw new Error('笔记位置已变化，请重新选择。');
      const {folder,base}=dest;
      await this.ensureFolder(folder);
      const target=this.availablePath(folder,base,file);
      if(target===original) return;
      await this.app.fileManager.renameFile(file,target);
      await this.rememberFolder(folder);
      new Notice('已移动到：'+file.path);
    } catch(e) { new Notice('移动失败：'+e.message); }
  }

  async ensureFolder(folderPath) {
    if (folderPath === '/') return;
    if (!folderPath.split('/').every(validPart)) throw new Error('无效的仓库目录');
    const parts = folderPath.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      const found=this.app.vault.getAbstractFileByPath(cur);
      if (!found) await this.app.vault.createFolder(cur);
      else if (!found.children) throw new Error('该路径已被文件占用：'+cur);
    }
  }

  async pullNoteItemToVault(item, parentTitle) {
    try {
      const noteKey = item.key;
      let existingLinked = null;
      for (const f of this.app.vault.getMarkdownFiles()) {
        const cached=this.app.metadataCache.getFileCache(f);
        const fm=cached ? cached.frontmatter || {} : await this.getFileMeta(f);
        if (fm.zotero_note && String(fm.zotero_note) === noteKey && String(fm.zotero_lib || "users/0") === getLibraryPrefix(item)) {
          existingLinked = f;
          break;
        }
      }

      if (existingLinked) {
        const choice = await askChoice(
          this.app,
          '该 Zotero 笔记已关联到 Vault 文件',
          [
            `关联文件：${existingLinked.path}`,
            '移动会保留本地修改。只有选择「覆盖本地文件」才会用 Zotero 正文替换本地内容。',
          ],
          [
            { label: '打开本地笔记', value: 'open', primary: true },
            { label: '移动到其他目录', value: 'move' },
            { label: '覆盖本地文件', value: 'overwrite' },
            { label: '取消', value: 'cancel' },
          ]
        );
        if (choice === 'cancel') return;
        if (choice === 'open') {
          await this.app.workspace.getLeaf(false).openFile(existingLinked);
          return;
        }
        if (choice === 'move') return this.moveLinked(existingLinked);
        if (choice === 'overwrite') {
          await this.writePulledNoteToFile(await this.freshNote(item), existingLinked, false);
          return;
        }
      }

      const title = item.summary ? item.data.title : extractPlainTitle(item.data.note);
      const suggested=sanitizeFileName(parentTitle && parentTitle!==title
        ? parentTitle.slice(0,65)+' - '+title : title);
      const dest=await this.chooseDestination(suggested);
      if (!dest) return;
      const {folder,base}=dest;
      item=await this.freshNote(item);
      await this.ensureFolder(folder);
      const target=this.availablePath(folder,base);
      const file=await this.app.vault.create(target,'');
      await this.writePulledNoteToFile(item,file,true);
      await this.rememberFolder(folder);
    } catch (e) {
      console.error(e);
      new Notice(/ERR_CONNECTION_REFUSED|ECONNREFUSED/.test(e.message)?'无法连接 Zotero，请先启动 Zotero 并启用本地 API。':`拉取失败：${e.message || e}`);
    }
  }

  async writePulledNoteToFile(item, file, isNewFile = false) {
    const baseFolder = 'Zotero Notes';
    if (item.library && item.library.type === 'user' && item.library.id) {
      this.settings.zoteroUserId = String(item.library.id);
    }

    const doc = new DOMParser().parseFromString(item.data.note || '', 'text/html');
    const imgKeys = Array.from(new Set(
      Array.from(doc.querySelectorAll('img[data-attachment-key]')).map((im) => im.getAttribute('data-attachment-key'))
    ));
    const pathByKey = new Map();
    for (const k of imgKeys) {
      const dl = await this.client.getImageBinary(k);
      if (!dl) throw new Error(`图片 ${k} 未能下载，请在 Zotero 打开原笔记并确认图片已同步后重试。`);
      if (dl) {
        const imgFolder = `${baseFolder}/attachments`;
        await this.ensureFolder(imgFolder);
        const relPath = `${imgFolder}/${k}.${dl.ext}`;
        const existing = this.app.vault.getAbstractFileByPath(relPath);
        if (!existing) {
          const ab = dl.buffer.buffer.slice(dl.buffer.byteOffset, dl.buffer.byteOffset + dl.buffer.byteLength);
          await this.app.vault.createBinary(relPath, ab);
        }
        pathByKey.set(k, relPath);
      }
    }

    const inlinePaths = new Map();
    for (const img of doc.querySelectorAll('img[src]:not([data-attachment-key])')) {
      const src = img.getAttribute('src');
      const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(src);
      if (!match) throw new Error('笔记含未导入的图片，请先在 Zotero 中打开笔记并确认图片已加载。');
      const bytes = Buffer.from(match[2], 'base64');
      const hash = require('crypto').createHash('sha256').update(bytes).digest('hex').slice(0, 20);
      const folder = baseFolder + '/attachments';
      const path = folder + '/inline-' + hash + '.' + match[1];
      if (!this.app.vault.getAbstractFileByPath(path)) {
        await this.ensureFolder(folder);
        await this.app.vault.createBinary(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
      }
      inlinePaths.set(src, path);
    }
    const converter = new ZoteroHTMLConverter({
      keepCitation: true,
      storeAnnotationMeta: this.settings.storeAnnotationMeta !== false,
      onImage: (attKey, img) => pathByKey.get(attKey) || inlinePaths.get(img.getAttribute('src')) || null,
    });
    const result = converter.convert(item.data.note || '');

    const currentText = isNewFile ? '' : await this.getLiveMarkdownText(file);
    const { fm: existingFm } = splitFrontmatter(currentText);
    const frontmatter = existingFm || {};
    frontmatter.zotero_note = item.key;
    frontmatter.zotero_version = item.version;
    frontmatter.zotero_lib = getLibraryPrefix(item);
    if (item.data.parentItem) frontmatter.zotero_parent = item.data.parentItem;
    else delete frontmatter.zotero_parent;

    const ref = await this.saveAnnotationData(item.key, result.keep);
    if (ref) frontmatter.zotero_meta = ref;
    else delete frontmatter.zotero_meta;
    const yaml = stringifyYaml(frontmatter).trimEnd();
    const body = result.markdown.trimEnd();
    await this.app.vault.modify(file, `---\n${yaml}\n---\n\n${body}\n`);
    await this.app.workspace.getLeaf(false).openFile(file);
    new Notice(`已从 Zotero 拉取到：${file.path}`);
  }

  async refreshCurrentFromZotero(file) {
    file = file || this.getActiveFile();
    if (!file) return;
    try {
      const fm = await this.getFileMeta(file);
      const key = fm.zotero_note ? String(fm.zotero_note) : null;
      if (!key) {
        new Notice('当前笔记未关联 Zotero 笔记（缺少 zotero_note 属性）。');
        return;
      }
      const libPrefix = fm.zotero_lib ? String(fm.zotero_lib) : 'users/0';
      const item = await this.client.getItem(key, libPrefix);
      if (!item) {
        new Notice(`未找到 Zotero 笔记 ${key}，请重新从列表拉取。`);
        return;
      }
      const choice = await askChoice(
        this.app,
        '从 Zotero 拉取最新内容',
        [`将用 Zotero 笔记 ${key} 覆盖当前文件 ${file.path}。`, '本地尚未推回的修改会被覆盖。'],
        [
          { label: '确认拉取覆盖', value: 'ok', primary: true },
          { label: '取消', value: 'cancel' },
        ]
      );
      if (choice !== 'ok') return;
      await this.writePulledNoteToFile(item, file, false);
    } catch (e) {
      console.error(e);
      new Notice(/ERR_CONNECTION_REFUSED|ECONNREFUSED/.test(e.message)?'无法连接 Zotero，请先启动 Zotero 并启用本地 API。':`拉取失败：${e.message || e}`);
    }
  }

  // ---------- Push ----------

  async saveAnnotationData(key, keep) {
    if (!Object.keys(keep.ann || {}).length && !Object.keys(keep.images || {}).length) return null;
    if (!/^[A-Z0-9]{8}$/.test(key)) throw new Error('无效的 Zotero 笔记编号');
    const dir = this.manifest.dir + '/metadata';
    const adapter = this.app.vault.adapter;
    if (!await adapter.exists(dir)) await adapter.mkdir(dir);
    const citationItems = (keep.citationItems || []).map(c => ({...c, itemData: cleanItemDataForStorage(c.itemData)}));
    const json = JSON.stringify({...keep, citationItems});
    // Never overwrite another copy's coordinate map, even if a pull fails halfway.
    const suffix = require('crypto').createHash('sha256').update(json).digest('hex').slice(0, 16);
    const ref = key + '-' + suffix;
    const dest = dir + '/' + ref + '.json';
    if (!await adapter.exists(dest)) await adapter.write(dest, json);
    if (await adapter.read(dest) !== json) throw new Error('批注数据保存校验失败，已停止写入笔记。');
    return ref;
  }

  async loadAnnotationData(ref) {
    try {
      if (!/^[A-Z0-9]{8}-[a-f0-9]{16}$/.test(ref)) throw new Error();
      const json = await this.app.vault.adapter.read(this.manifest.dir + '/metadata/' + ref + '.json');
      if (!ref.endsWith('-' + require('crypto').createHash('sha256').update(json).digest('hex').slice(0, 16))) throw new Error();
      const data = JSON.parse(json);
      if (!data.ann || !data.images) throw new Error();
      return data;
    } catch (_) {
      throw new Error('本地批注数据缺失或损坏，请从备份恢复。已停止推回。');
    }
  }

  async prepareMarkdownForPush(file) {
    if (!this.settings.zoteroUserId) {
      try { await this.client.probe(); } catch (_e) { /* continue */ }
    }
    const raw = await this.getLiveMarkdownText(file);
    const { body: rawNoFm, fm } = splitFrontmatter(raw);
    let { body: mdBody, keep } = stripBridgeBlock(rawNoFm);
    if (fm.zotero_meta) keep = await this.loadAnnotationData(fm.zotero_meta);
    else if (!BRIDGE_COMMENT_RE.test(rawNoFm) && (/#za\d+\)/.test(mdBody) || mdBody.includes('[↗ 原文](zotero://'))) {
      throw new Error('缺少 zotero_meta 属性，已停止推回以免丢失批注。');
    }
    for (const m of mdBody.matchAll(/zotero:\/\/open-pdf\/(library|groups\/\d+)\/items\/([A-Z0-9]{8})\?page=(\d+)#zs([a-f0-9]{16})/g)) {
      const [,scope,key,page,hash] = m;
      if (this.settings.pushMode === 'link') continue;
      const meta = await this.loadAnnotationData(key + '-' + hash);
      if (meta.key !== key || meta.scope !== scope) throw Error('选区来源与链接不符。');
      const entry = meta.ann.selection;
      if (entry?.data?.position?.pageIndex + 1 !== Number(page)) throw Error('选区页码与链接不符，请检查原文链接。');
      const library = scope === 'library' ? 'users/' + this.settings.zoteroUserId : scope;
      entry.data.attachmentURI = 'http://zotero.org/' + library + '/items/' + key;
      keep.ann['s' + hash] = entry;
    }
    // Repair legacy paths with spaces in memory. Native image annotations already carry the jump target.
    mdBody = mdBody.replace(/!\[([^\]\n]*)\]\(([^)\n]+)\)(?:\r?\n\[↗ 原文\]\((zotero:\/\/[^)\n]+)\))?/g,
      (full, alt, src, href) => {
        const meta = keep.images?.[src.split('/').pop()];
        if (!meta?.attachmentKey) return full;
        const data = meta.data;
        const jump = data && buildZoteroOpenURL(data.attachmentURI || data.uri, data.position, data.annotationKey, data.pageLabel);
        const fixed = full.replace(src, src.replace(/ /g, '%20'));
        return href && href === jump ? fixed.split(/\r?\n/)[0] : fixed;
      });

    const attachmentKeys = new Set();
    const urlRe = /zotero:\/\/(?:open|open-pdf)\/library\/items\/([A-Za-z0-9]+)/g;
    let um;
    while ((um = urlRe.exec(mdBody))) attachmentKeys.add(um[1]);

    const citationItemByAttachment = {};
    for (const k of Array.from(attachmentKeys).slice(0, 40)) {
      try {
        const att = await this.client.getItem(k, 'users/0');
        if (!att) continue;
        let itemData = null;
        let citeUri = '';
        if (att.data && att.data.parentItem) {
          const parent = await this.client.getItem(att.data.parentItem, getLibraryPrefix(att));
          if (parent) {
            itemData = itemToItemData(parent, this.settings.zoteroUserId);
            const pPrefix = getLibraryPrefix(parent);
            citeUri = pPrefix.startsWith('groups/')
              ? `http://zotero.org/${pPrefix}/items/${parent.key}`
              : `http://zotero.org/users/${parent.library && parent.library.id || this.settings.zoteroUserId}/items/${parent.key}`;
          }
        }
        citationItemByAttachment[k] = { uri: citeUri, itemData };
      } catch (e) {
        console.warn('Zotero Jump Paste: attachment metadata lookup failed', k, e);
      }
    }

    const imageDataUris = {};
    const areaLinks = new Set();
    const prepared = preparePushSource(mdBody);
    mdBody = prepared.body;
    const expectedImages = [];
    for (const srcRaw of prepared.images) {
      if (/^(?:https?:|data:)/i.test(srcRaw)) continue;
      expectedImages.push(srcRaw);
      if (keep.images?.[srcRaw.split('/').pop()]?.attachmentKey) continue;
      let decoded = srcRaw;
      try { decoded = decodeURIComponent(srcRaw); } catch (_) {}
      const tfile = this.app.metadataCache.getFirstLinkpathDest(decoded, file.path);
      if (!tfile) throw new Error('找不到图片 ' + decoded + '，已停止推回。');
      const clip = areaTarget(decoded.split('/').pop());
      if (clip) {
        areaLinks.add(clip.url);
        areaLinks.add(clip.url.replace('open-pdf/', 'open/'));
        const existing = Object.values(keep.images).find(i => i.attachmentKey && i.data?.annotationKey === clip.key && i.data?.attachmentURI?.endsWith('/' + clip.pdf));
        if (existing) {
          keep.images[tfile.name] = existing;
          continue;
        }
        const ann = await this.client.getItem(clip.key, clip.scope === 'library' ? 'users/0' : clip.scope);
        const d = ann?.data;
        if (d?.annotationType !== 'image' || d.parentItem !== clip.pdf) throw new Error('找不到原框选批注 ' + clip.key);
        const position = JSON.parse(d.annotationPosition);
        const [x,y,r,b] = position.rects[0];
        const lib = clip.scope === 'library' ? 'users/' + ann.library.id : clip.scope;
        keep.images[tfile.name] = {
          width: String(Math.round((r-x)*1.25)), height: String(Math.round((b-y)*1.25)),
          data: {attachmentURI: 'http://zotero.org/' + lib + '/items/' + clip.pdf,
            annotationKey: clip.key, color: d.annotationColor, pageLabel: d.annotationPageLabel, position},
        };
      }
      if (tfile) {
        const buf = await this.app.vault.readBinary(tfile);
        imageDataUris[tfile.name] = `data:${mimeFromExt(tfile.extension)};base64,${bufferToBase64(buf)}`;
      }
    }

    const container = document.createElement('div');
    const component = new Component();
    component.load();
    try {
      if (MarkdownRenderer.render) {
        await MarkdownRenderer.render(this.app, mdBody, container, file.path, component);
      } else {
        MarkdownRenderer.renderMarkdown(mdBody, container, file.path, component);
      }
    } finally {
      component.unload();
    }

    const noteHtml = transformRenderedDomToNoteHtml(container, {
      keep,
      pushMode: this.settings.pushMode || 'highlight',
      citationItems: (keep && keep.citationItems) || [],
      imageDataUris,
      areaLinks,
      userId: this.settings.zoteroUserId || '0',
      citationItemByAttachment,
      resolveImageKey: (imgEl) => {
        const alt = imgEl.getAttribute('alt') || '';
        if (keep.images && keep.images[alt]) return alt;
        const src = decodeURIComponent(imgEl.getAttribute('src') || '');
        for (const k of Object.keys(keep.images || {})) {
          if (src.includes(k)) return k;
        }
        const fileName = src.split('/').pop().split('?')[0];
        if (keep.images && keep.images[fileName]) return fileName;
        if (imageDataUris[fileName]) return fileName;
        if (alt && imageDataUris[alt]) return alt;
        return null;
      },
      resolveInternalLink: (target) => {
        const tfile = this.app.metadataCache.getFirstLinkpathDest(target || '', file.path);
        if (!tfile || tfile.path === file.path) return null;
        const cache = this.app.metadataCache.getFileCache(tfile);
        const zkey = cache && cache.frontmatter && cache.frontmatter.zotero_note;
        return zkey ? `zotero://select/library/items/${zkey}` : null;
      },
    });

    // Also convert internal links to Zotero notes when they are linked Zotero notes.
    // (Handled in DOM pass for zotero://select links if needed.)
    for (const [name, meta] of Object.entries(keep.images || {})) {
      if (meta.attachmentKey && mdBody.includes(name) && !noteHtml.includes(`data-attachment-key="${meta.attachmentKey}"`)) {
        throw new Error(`图片 ${name} 未能还原，已停止推回以免丢失批注。`);
      }
    }
    if ((noteHtml.match(/<img\b/g) || []).length < expectedImages.length) {
      throw new Error('有图片未能转换，已停止推回。请检查图片路径和公式分隔符。');
    }
    return { noteHtml, fm };
  }

  async pushCurrentToZotero(file, force = false) {
    file = file || this.getActiveFile();
    if (!file) return;
    try {
      const fm = await this.getFileMeta(file);
      const key = fm.zotero_note ? String(fm.zotero_note) : null;
      if (!key) {
        new Notice('当前笔记未关联 Zotero 原笔记。可改用“作为新笔记推送到 Zotero”。');
        return;
      }
      const libPrefix = fm.zotero_lib ? String(fm.zotero_lib) : 'users/0';
      const current = await this.client.getItem(key, libPrefix);
      if (!current) {
        new Notice(`Zotero 中找不到原笔记 ${key}（可能已删除），可改用“作为新笔记推送到 Zotero”。`);
        return;
      }

      if (!force && fm.zotero_version !== undefined && Number(fm.zotero_version) !== Number(current.version)) {
        const choice = await askChoice(
          this.app,
          'Zotero 端笔记在上次拉取后已被修改',
          [
            `本地记录的版本：${fm.zotero_version}，Zotero 当前版本：${current.version}。`,
            '直接推回会用 Obsidian 内容覆盖 Zotero 的新修改。为避免丢失，建议先拉取最新。',
          ],
          [
            { label: '先从 Zotero 拉取最新', value: 'pull', primary: true },
            { label: '仍用我的版本覆盖', value: 'force' },
            { label: '取消', value: 'cancel' },
          ]
        );
        if (choice === 'pull') {
          await this.refreshCurrentFromZotero(file);
          return;
        }
        if (choice !== 'force') return;
        force = true;
      }

      const { noteHtml } = await this.prepareMarkdownForPush(file);
      const expectedVersion = force
        ? ((await this.client.getItem(key, libPrefix)) || current).version
        : current.version;
      const res = await this.client.patchNote({
        libPrefix: getLibraryPrefix(current),
        key,
        noteHtml,
        expectedVersion,
      });

      if (res.status === 412) {
        new Notice('推回被拒绝：Zotero 笔记刚刚又有新改动，请先拉取最新再操作。');
        return;
      }
      if (res.status !== 204) {
        throw new Error(`推回失败（HTTP ${res.status}）：${res.text || ''}`);
      }
      this.invalidateNote(key);
      const newVersion = Number(this.client.lowerHeaders(res.headers)['last-modified-version'] || expectedVersion);
      await this.app.fileManager.processFrontMatter(file, (m) => {
        m.zotero_note = key;
        m.zotero_version = newVersion;
      });
      const modeLabel = this.settings.pushMode === 'highlight' ? '原生高亮' : '超链接';
      new Notice(`已推回 Zotero 原笔记（${modeLabel}模式）`);
    } catch (e) {
      console.error(e);
      new Notice(`推回失败：${e.message || e}`);
    }
  }

  async pushAsNewZoteroNote(file) {
    file = file || this.getActiveFile();
    if (!file) return;
    try {
      const { noteHtml, fm } = await this.prepareMarkdownForPush(file);
      const parentKey = fm && fm.zotero_parent ? String(fm.zotero_parent) : null;
      const created = await this.client.createNote(noteHtml, parentKey);
      await this.app.fileManager.processFrontMatter(file, (m) => {
        m.zotero_note = created.key;
        m.zotero_version = created.version;
      });
      new Notice(`已在 Zotero 新建笔记并关联到当前文件（key: ${created.key}）。`);
    } catch (e) {
      console.error(e);
      new Notice(`推送新笔记失败：${e.message || e}`);
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class ZoteroJumpPasteSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h3', { text: 'Zotero 拉取 / 推回（手动触发，无后台轮询）' });

    new Setting(containerEl)
      .setName('推回时的批注样式')
      .setDesc('原生高亮块会还原成 Zotero 的高亮节点，保留“转至指定页 / 断开链接”悬浮菜单；普通超链接则写入干净的 <a> 链接。')
      .addDropdown((dd) => {
        dd.addOption('highlight', '原生高亮块（默认）')
          .addOption('link', '普通超链接')
          .setValue(this.plugin.settings.pushMode || 'highlight')
          .onChange(async (value) => {
            this.plugin.settings.pushMode = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('保留文字批注选区坐标')
      .setDesc('开启后，拉取的文字批注通过 #za 编号关联到插件 metadata 目录。关闭后文字仅保留链接。图片关联数据始终单独保存。')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.storeAnnotationMeta !== false).onChange(async (v) => {
          this.plugin.settings.storeAnnotationMeta = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('默认拉取目录')
      .setDesc('从 Zotero 拉取的新笔记默认存放的 Vault 文件夹。')
      .addText((text) => {
        text.setPlaceholder('Zotero Notes')
          .setValue(this.plugin.settings.pullFolder || 'Zotero Notes')
          .onChange(async (v) => {
            this.plugin.settings.pullFolder = (v || 'Zotero Notes').trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName('授权 Zotero 本地写入')
      .setDesc('首次推回时会自动弹出 Zotero 授权框，选择“Always Allow”即可永久记住。这里可手动触发授权。')
      .addButton((btn) => {
        btn.setButtonText('请求授权')
          .setCta()
          .onClick(async () => {
            try {
              await this.plugin.client.authorize(true);
              new Notice('Zotero 写入授权成功，key 已保存。');
            } catch (e) {
              new Notice(String(e.message || e));
            }
          });
      });

    containerEl.createEl('h3', { text: '粘贴批注设置' });
    new Setting(containerEl)
      .setName('隐藏 Zotero 摘录下划线')
      .setDesc('在编辑和阅读时保留链接颜色及跳转，普通网页链接不受影响。')
      .addToggle(toggle=>toggle.setValue(this.plugin.settings.hideZoteroUnderline!==false)
        .onChange(async value=>{
          this.plugin.settings.hideZoteroUnderline=value;
          this.plugin.updateExcerptStyle();
          this.app.workspace.updateOptions();
          await this.plugin.saveSettings();
        }));
    new Setting(containerEl)
      .setName('常规粘贴时保留条目后缀')
      .setDesc('Ctrl+V 使用此设置。Ctrl+Alt+V 仅保留跳转，Ctrl+Shift+V 粘贴纯文本或纯图片。在快捷键中搜索「粘贴 Zotero」可改绑，改绑后对应默认组合失效。')
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.keepCitation !== false)
          .onChange(async (value) => {
            this.plugin.settings.keepCitation = value;
            await this.plugin.saveSettings();
          });
      });
  }
}

module.exports = ZoteroJumpPastePlugin;
module.exports._test = {
  areaOutput, cleanExcerpt, specialPasteMode,
  compareLines, itemUrl,
  folderChoices, folderTree, ZoteroLocalClient, noteSummary,
  pdfSelection,
  preparePushSource,
  textClips,
  areaClips, areaTarget, readAreaImage,
  imageMarkdown,
  buildZoteroOpenURL,
  decodeDataAttribute,
  makeMarkdownLink,
  isZoteroClipboardHTML,
  ZoteroHTMLConverter,
  transformRenderedDomToNoteHtml,
  stripBridgeBlock,
  makeBridgeBlock,
  parsePageLink,
};
