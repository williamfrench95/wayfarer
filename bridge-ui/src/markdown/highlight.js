// Bounded syntax highlighting for fenced code.

import { node, textNode } from '../core/dom.js';
import { text } from '../core/format.js';

const HIGHLIGHT_LIMIT = 20000;

/* Lightweight, bounded highlighting: comments, strings, numbers and a
   keyword list. Each token is a span with its own textContent, so a code
   block is still inert even when the language guess is wrong. */
const KEYWORD_TOKEN = /^(?:abstract|and|as|assert|async|await|break|case|catch|class|const|continue|def|del|do|done|elif|else|elseif|end|enum|except|export|extends|false|fi|finally|fn|for|from|function|global|go|if|import|in|interface|is|lambda|let|local|match|module|namespace|new|nil|none|null|of|or|package|pass|print|private|protected|public|raise|readonly|return|self|static|struct|super|switch|then|this|throw|trait|true|try|type|typeof|unless|until|use|var|void|while|with|yield)$/i;
const NUMBER_TOKEN = /^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;
const WORD_TOKEN = /^[A-Za-z_$][A-Za-z0-9_$]*/;

export function highlightCode(target, source) {
  const value = text(source);
  if (value.length > HIGHLIGHT_LIMIT) { target.appendChild(textNode(value)); return; }
  let plain = '';
  let index = 0;
  let lineStart = true;
  function flush() { if (plain) { target.appendChild(textNode(plain)); plain = ''; } }
  function push(className, chunk) { flush(); target.appendChild(node('span', className, chunk)); }
  while (index < value.length) {
    const char = value.charAt(index);
    const pair = value.substr(index, 2);
    if (char === '\n') { plain += char; index += 1; lineStart = true; continue; }
    if (pair === '//' || (char === '#' && (lineStart || /\s/.test(value.charAt(index - 1))))) {
      let lineEnd = value.indexOf('\n', index);
      if (lineEnd < 0) lineEnd = value.length;
      push('wf-tok-c', value.slice(index, lineEnd));
      index = lineEnd;
      continue;
    }
    if (pair === '/*') {
      const close = value.indexOf('*/', index + 2);
      const stop = close < 0 ? value.length : close + 2;
      push('wf-tok-c', value.slice(index, stop));
      index = stop;
      lineStart = false;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      let cursor = index + 1;
      while (cursor < value.length) {
        const step = value.charAt(cursor);
        if (step === '\\') { cursor += 2; continue; }
        if (step === char) { cursor += 1; break; }
        if (step === '\n' && char !== '`') break;
        cursor += 1;
      }
      push('wf-tok-s', value.slice(index, cursor));
      index = cursor;
      lineStart = false;
      continue;
    }
    const number = NUMBER_TOKEN.exec(value.slice(index));
    if (number && !/[0-9A-Za-z_$]/.test(value.charAt(index - 1))) {
      push('wf-tok-n', number[0]);
      index += number[0].length;
      lineStart = false;
      continue;
    }
    const word = WORD_TOKEN.exec(value.slice(index));
    if (word) {
      if (KEYWORD_TOKEN.test(word[0])) push('wf-tok-k', word[0]);
      else plain += word[0];
      index += word[0].length;
      lineStart = false;
      continue;
    }
    plain += char;
    lineStart = false;
    index += 1;
  }
  flush();
}
