// DOM construction. Text always becomes a text node, never markup.

const NS = 'http://www.w3.org/2000/svg';

export function node(tag, className, text) {
  const created = document.createElement(tag);
  if (className) created.className = className;
  if (text !== undefined && text !== null) created.textContent = String(text);
  return created;
}

export function icon(name) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'wf-icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', '#wf-i-' + name);
  svg.appendChild(use);
  return svg;
}

export function button(className, label, iconName) {
  const created = node('button', className);
  created.type = 'button';
  if (iconName) created.appendChild(icon(iconName));
  if (label) created.appendChild(node('span', null, label));
  return created;
}

export function clear(target) { while (target.firstChild) target.removeChild(target.firstChild); }

export function textNode(value) { return document.createTextNode(String(value)); }
