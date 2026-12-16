export const RECOGNITION_PREVIEW_DELAY = 120;

export function isRecognitionStale(pending, revision) {
  return !pending || pending.stale || pending.revision !== revision;
}

export function previewNeedsRefresh(pending, threshold) {
  return Boolean(pending) && (!pending.layout || pending.threshold !== threshold);
}

export function createPreviewTimer({
  delay = RECOGNITION_PREVIEW_DELAY,
  set = setTimeout,
  clear = clearTimeout,
} = {}) {
  let handle = null;
  return {
    cancel() {
      if (handle !== null) {
        clear(handle);
        handle = null;
      }
    },
    schedule(callback) {
      this.cancel();
      handle = set(() => {
        handle = null;
        callback();
      }, delay);
    },
  };
}

// Единственная точка решения, можно ли применять текущий предпросмотр.
// Разметка под устаревший порог пересчитывается синхронно из кэшированного
// инференса до применения; устаревшая ревизия поля блокирует применение.
export function resolvePreviewForApply({ pending, revision, threshold, refresh }) {
  if (!pending) return { status: "none" };
  if (isRecognitionStale(pending, revision)) {
    pending.stale = true;
    return { status: "stale", pending };
  }
  let current = pending;
  if (previewNeedsRefresh(current, threshold)) {
    current = refresh(current, threshold);
  }
  if (!current) return { status: "failed" };
  if (isRecognitionStale(current, revision)) {
    current.stale = true;
    return { status: "stale", pending: current };
  }
  return { status: "ready", pending: current };
}
