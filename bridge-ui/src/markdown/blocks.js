// Block Markdown: fences, headings, lists, tables and quotes.

import { button, node, textNode } from '../core/dom.js';
import { text } from '../core/format.js';
import { highlightCode } from './highlight.js';
import { appendInline } from './inline.js';

/* Markdown arrives from a model, so it is parsed into DOM nodes and never
   assigned as HTML: every run of text goes through textContent or a text
   node, which keeps a hostile message inert. The one element built from
   message data that can carry an attribute is a link, and only after its
   target passed the http(s) allowlist. Nothing here loads a remote resource
   and image syntax never becomes an img element. */
const FENCE_OPEN = /^\s*```\s*([\w+#.-]*)\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING_LINE = /^(#{1,6})\s+(.*)$/;
const QUOTE_LINE = /^\s*>\s?(.*)$/;
const RULE_LINE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const BULLET_LINE = /^(\s*)[-*+]\s+(.*)$/;
const NUMBER_LINE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TASK_BOX = /^\[([ xX])\]\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/* One copy control, shared by the code blocks and the native-session rows. */
export function copyAction(target, value, idle, blocked) {
  target.onclick = async function () {
    try {
      await navigator.clipboard.writeText(value);
      target.textContent = 'Copied';
    } catch (error) {
      target.textContent = blocked;
    }
    setTimeout(function () { target.textContent = idle; }, 1800);
  };
  return target;
}

function codeBlock(lang, source) {
  const box = node('div', 'wf-code');
  const head = node('div', 'wf-code-head');
  head.appendChild(node('span', null, text(lang).trim() || 'code'));
  head.appendChild(copyAction(button('wf-link', 'Copy'), source, 'Copy', 'Copy blocked — select the block'));
  const pre = node('pre');
  const code = node('code');
  highlightCode(code, source);
  pre.appendChild(code);
  box.appendChild(head);
  box.appendChild(pre);
  return box;
}

function listMarkerOf(line) {
  let match = BULLET_LINE.exec(line);
  if (match) return { ordered: false, indent: match[1].length, body: match[2] };
  match = NUMBER_LINE.exec(line);
  if (match) return { ordered: true, indent: match[1].length, body: match[3] };
  return null;
}

function listBlock(items, ordered) {
  const list = node(ordered ? 'ol' : 'ul', 'wf-msg-body wf-md-list');
  let current = list;
  let nested = false;
  for (const item of items) {
    if (item.indent >= 2) {
      if (!nested && list.lastChild) {
        const inner = node('ul', 'wf-md-list');
        list.lastChild.appendChild(inner);
        current = inner;
        nested = true;
      }
    } else {
      current = list;
      nested = false;
    }
    const task = TASK_BOX.exec(item.body);
    const row = node('li');
    if (task) {
      row.className = 'wf-md-task';
      const box = document.createElement('input');
      box.setAttribute('type', 'checkbox');
      box.disabled = true;
      box.checked = task[1].toLowerCase() === 'x';
      row.appendChild(box);
      row.appendChild(textNode(' '));
    }
    appendInline(row, task ? task[2] : item.body);
    current.appendChild(row);
  }
  return list;
}

function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(function (cell) { return cell.trim(); });
}

/* A table only starts when the pipe row is followed by its divider, so a
   paragraph that merely contains a pipe stays one paragraph. */
function tableStartAt(lines, index) {
  return lines[index].indexOf('|') >= 0 && index + 1 < lines.length && TABLE_DIVIDER.test(lines[index + 1]);
}

function tableBlock(head, rows) {
  const table = node('table', 'wf-md-table');
  const header = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const cell of head) headRow.appendChild(node('th', null, cell));
  header.appendChild(headRow);
  table.appendChild(header);
  const body = document.createElement('tbody');
  for (const row of rows) {
    const line = document.createElement('tr');
    for (const value of row) line.appendChild(node('td', null, value));
    body.appendChild(line);
  }
  table.appendChild(body);
  return table;
}

/* The block loop: fenced code, headings, lists and task lists, tables,
   blockquotes, rules and paragraphs. A fence that never closes is still
   rendered as a code block, so a streaming answer never loses its tail. */
export function renderRich(container, value) {
  const lines = String(value === undefined || value === null ? '' : value).split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const body = [];
      index += 1;
      while (index < lines.length && !FENCE_CLOSE.test(lines[index])) { body.push(lines[index]); index += 1; }
      if (index < lines.length) index += 1;
      container.appendChild(codeBlock(fence[1], body.join('\n')));
      continue;
    }
    const heading = HEADING_LINE.exec(line);
    if (heading) {
      const depth = heading[1].length;
      const tag = depth <= 1 ? 'h3' : depth === 2 ? 'h4' : 'h5';
      const title = node(tag, 'wf-md-h');
      appendInline(title, heading[2]);
      container.appendChild(title);
      index += 1;
      continue;
    }
    if (tableStartAt(lines, index)) {
      const head = tableCells(line);
      const rows = [];
      index += 2;
      while (index < lines.length && lines[index].indexOf('|') >= 0 && !TABLE_DIVIDER.test(lines[index])) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      container.appendChild(tableBlock(head, rows));
      continue;
    }
    const marker = listMarkerOf(line);
    if (marker) {
      const items = [];
      while (index < lines.length) {
        const next = listMarkerOf(lines[index]);
        if (!next || next.ordered !== marker.ordered) break;
        items.push(next);
        index += 1;
      }
      container.appendChild(listBlock(items, marker.ordered));
      continue;
    }
    if (QUOTE_LINE.test(line)) {
      const quoted = [];
      while (index < lines.length && QUOTE_LINE.test(lines[index])) {
        quoted.push(QUOTE_LINE.exec(lines[index])[1]);
        index += 1;
      }
      const quote = node('blockquote', 'wf-md-quote');
      renderRich(quote, quoted.join('\n'));
      container.appendChild(quote);
      continue;
    }
    if (RULE_LINE.test(line)) {
      container.appendChild(document.createElement('hr'));
      index += 1;
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (index < lines.length && lines[index].trim()
      && !FENCE_OPEN.test(lines[index]) && !HEADING_LINE.test(lines[index])
      && !QUOTE_LINE.test(lines[index]) && !RULE_LINE.test(lines[index])
      && !listMarkerOf(lines[index]) && !tableStartAt(lines, index)) {
      paragraph.push(lines[index]);
      index += 1;
    }
    const bodyNode = node('p', 'wf-msg-body');
    appendInline(bodyNode, paragraph.join('\n'));
    container.appendChild(bodyNode);
  }
}
