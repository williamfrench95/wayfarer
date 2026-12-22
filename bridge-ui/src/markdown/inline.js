// One row of inline Markdown: code, emphasis, links and bare URLs.

import { node, textNode } from '../core/dom.js';
import { text } from '../core/format.js';

const LINK_SYNTAX = /^\[([^\]\n]*)\]\(\s*([^()\s]+)\s*\)/;
const IMAGE_SYNTAX = /^!\[([^\]\n]*)\]\(\s*([^()\s]+)\s*\)/;
const SAFE_URL = /^https?:\/\/[^\s<>"'\\]+$/i;
const BARE_URL = /^https?:\/\/[^\s<>"'\\]+/i;

function safeHref(value) {
  const href = text(value).trim();
  return SAFE_URL.test(href) ? href : '';
}

/* Every reader below looks for one syntax at one position. It returns the
   element to append and the index after the syntax, or null when the text there
   is plain. */
function anchorTo(href, label) {
  const anchor = document.createElement('a');
  anchor.setAttribute('href', href);
  anchor.setAttribute('target', '_blank');
  anchor.setAttribute('rel', 'noopener noreferrer');
  appendInline(anchor, label || href, true);
  return anchor;
}

function readCode(value, index) {
  const close = value.indexOf('`', index + 1);
  if (close <= index + 1) return null;
  return { element: node('code', 'wf-md-code', value.slice(index + 1, close)), end: close + 1 };
}

/* Remote images are never fetched or embedded; the alt text survives. */
function readImage(value, index) {
  const image = IMAGE_SYNTAX.exec(value.slice(index));
  if (!image) return null;
  return {
    element: node('span', 'wf-md-muted', '[image not shown: ' + (image[1] || 'unlabelled') + ']'),
    end: index + image[0].length
  };
}

function readStrong(value, index, insideLink) {
  const mark = value.charAt(index);
  if (value.charAt(index + 1) !== mark) return null;
  const close = value.indexOf(mark + mark, index + 2);
  if (close <= index + 2) return null;
  const strong = node('strong');
  appendInline(strong, value.slice(index + 2, close), insideLink);
  return { element: strong, end: close + 2 };
}

function readEmphasis(value, index, insideLink) {
  const mark = value.charAt(index);
  const close = value.indexOf(mark, index + 1);
  const emphasis = close > index + 1 ? value.slice(index + 1, close) : '';
  const insideWord = mark === '_'
    && (/[0-9A-Za-z]/.test(value.charAt(index - 1)) || /[0-9A-Za-z]/.test(value.charAt(close + 1)));
  if (!emphasis || emphasis.indexOf('\n') >= 0 || insideWord) return null;
  const em = node('em');
  appendInline(em, emphasis, insideLink);
  return { element: em, end: close + 1 };
}

function readLink(value, index, insideLink) {
  const match = insideLink ? null : LINK_SYNTAX.exec(value.slice(index));
  if (!match) return null;
  const href = safeHref(match[2]);
  return {
    element: href ? anchorTo(href, match[1])
      : node('span', 'wf-md-muted', (match[1] || '') + ' (' + text(match[2]) + ')'),
    end: index + match[0].length
  };
}

function readBareUrl(value, index, insideLink) {
  if (insideLink || /[0-9A-Za-z_/]/.test(value.charAt(index - 1))) return null;
  const bare = BARE_URL.exec(value.slice(index));
  if (!bare) return null;
  const href = bare[0].replace(/[.,;:!?]+$/, '');
  return { element: anchorTo(href, href), end: index + href.length };
}

const INLINE_READERS = {
  '`': [readCode],
  '!': [readImage],
  '*': [readStrong, readEmphasis],
  '_': [readStrong, readEmphasis],
  '[': [readLink],
  'h': [readBareUrl]
};

function readInline(value, index, insideLink) {
  for (const read of INLINE_READERS[value.charAt(index)] || []) {
    const found = read(value, index, insideLink);
    if (found) return found;
  }
  return null;
}

/* One row of inline Markdown, appended as nodes: code, strong, emphasis,
   links and bare http(s) URLs. Anything the allowlist refuses keeps its
   original text and stays inert. */
export function appendInline(target, source, insideLink) {
  const value = text(source);
  let plain = '';
  let index = 0;
  function flush() {
    if (plain) { target.appendChild(textNode(plain)); plain = ''; }
  }
  while (index < value.length) {
    const found = readInline(value, index, insideLink);
    if (found) {
      flush();
      target.appendChild(found.element);
      index = found.end;
    } else {
      plain += value.charAt(index);
      index += 1;
    }
  }
  flush();
}
