
export function createRequestGate() {
  let version = 0;
  let key = '';
  let controller = null;

  function abortCurrent() {
    if (!controller) return false;
    const current = controller;
    controller = null;
    try { current.abort(); } catch (e) {}
    return true;
  }

  return {
    begin(nextKey) {
      abortCurrent();
      version += 1;
      key = String(nextKey || '');
      controller = typeof AbortController === 'function' ? new AbortController() : null;
      return version;
    },
    current(candidate, expectedKey) {
      return candidate === version && key === String(expectedKey || '');
    },
    invalidate(expectedKey) {
      if (expectedKey !== undefined && key !== String(expectedKey || '')) return false;
      abortCurrent();
      version += 1;
      key = '';
      return true;
    },
    signal() {
      return controller ? controller.signal : null;
    },
    snapshot() {
      return { version, key };
    },
    abort() {
      return abortCurrent();
    },
  };
}
