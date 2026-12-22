// Arrow-key navigation shared by the popup menus.

/* Roving focus for both popups: ArrowUp / ArrowDown walk the menu items in a
   loop, Home and End jump to the ends. When a project chooser is nested
   inside, the same keys walk its options instead and Escape folds just the
   chooser and hands focus back to the item that opened it, so the parent
   menu never steals the keystroke the chooser owns. */
export function popupKeydown(event, root, closePopup, closePicker) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  const active = document.activeElement;
  if (!root || !active || typeof root.contains !== 'function' || !root.contains(active)) return;
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  const jump = event.key === 'Home' ? 'first' : event.key === 'End' ? 'last' : '';
  const picker = active.closest ? active.closest('.wf-project-picker') : null;
  if (picker) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePicker();
      return;
    }
    const options = Array.prototype.slice.call(picker.querySelectorAll('.wf-move-option'));
    if (!options.length) return;
    let at = options.indexOf(active);
    if (at < 0) at = step > 0 ? -1 : 0;
    let next = null;
    if (step) next = options[(at + step + options.length) % options.length];
    else if (jump) next = jump === 'first' ? options[0] : options[options.length - 1];
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof next.focus === 'function') next.focus();
    return;
  }
  if (!step && !jump) return; /* Escape and everything else stay with the page. */
  const items = Array.prototype.slice.call(root.querySelectorAll('.wf-menu-item'));
  if (!items.length) return;
  let index = items.indexOf(active);
  if (index < 0) index = step > 0 ? -1 : 0;
  let target = null;
  if (step) target = items[(index + step + items.length) % items.length];
  else target = jump === 'first' ? items[0] : items[items.length - 1];
  if (!target || typeof target.focus !== 'function') return;
  event.preventDefault();
  event.stopPropagation();
  target.focus();
}
