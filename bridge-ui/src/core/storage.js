// Browser storage that never throws. It holds selected ids and drafts, never history.

export function store(key, value) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, String(value));
  } catch (error) { /* private mode or a full quota: the page still works */ }
}

export function recall(key) {
  try { return window.localStorage.getItem(key); } catch (error) { return null; }
}
