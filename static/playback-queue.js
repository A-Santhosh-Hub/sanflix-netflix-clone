/* The active browse results travel with playback inside the same browser tab. */
(function (root) {
  "use strict";

  const prefix = "sanflix_queue_";
  const maxQueues = 8;

  function isVideo(item) {
    return Boolean(item?.id && item.file &&
      !["image", "audio"].includes(item.media_type) &&
      item.category !== "photo" &&
      !/\.(mp3|m4a|aac|wav|flac|ogg|opus|jpe?g|png|gif|webp|bmp|tiff?|heic)$/i.test(item.file));
  }

  function isPlayable(item) {
    return isVideo(item) || Boolean(item?.id && item.file &&
      (item.media_type === "audio" || /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(item.file)));
  }

  function ordered(items) {
    const unique = new Map();
    for (const item of items) {
      if (isPlayable(item) && !unique.has(item.id)) unique.set(item.id, item);
    }
    return [...unique.values()];
  }

  function remember(items, shuffled) {
    const key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const queue = { ids: ordered(items).map(item => item.id), shuffled };
    if (shuffled) queue.trail = [];
    try {
      const storage = root.sessionStorage;
      const keys = Object.keys(storage).filter(name => name.startsWith(prefix)).sort();
      for (const name of keys.slice(0, Math.max(0, keys.length - maxQueues + 1))) {
        storage.removeItem(name);
      }
      storage.setItem(prefix + key, JSON.stringify(queue));
      return key;
    } catch (_) {
      return "";
    }
  }

  function recall(key) {
    if (!/^[a-z0-9]+-[a-z0-9]+$/.test(key || "")) return null;
    try {
      const queue = JSON.parse(root.sessionStorage.getItem(prefix + key));
      if (!Array.isArray(queue?.ids) || !queue.ids.every(id => typeof id === "string")) return null;
      const trail = Array.isArray(queue.trail) ? queue.trail.filter(id => typeof id === "string") : [];
      return { ids: [...new Set(queue.ids)], shuffled: queue.shuffled === true, trail };
    } catch (_) {
      return null;
    }
  }

  // The trail lists shuffled videos in the order they were watched. The player URL holds the position in it.
  function saveTrail(key, trail) {
    try {
      const queue = JSON.parse(root.sessionStorage.getItem(prefix + key));
      if (queue) root.sessionStorage.setItem(prefix + key, JSON.stringify({ ...queue, trail }));
    } catch (_) { /* Playback continues; only the shuffle history is lost on reload. */ }
  }

  function random(items, current, played = new Set()) {
    const alternatives = items.filter(item => isVideo(item) && item.id !== current);
    const remaining = alternatives.filter(item => !played.has(item.id));
    if (!remaining.length) played.clear();
    const pool = remaining.length ? remaining : alternatives;
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  }

  function adjacent(items, current, direction) {
    if (items.length < 2) return null;
    const index = items.findIndex(item => item.id === current);
    if (index < 0) return direction > 0 ? items[0] : items.at(-1);
    return items[(index + direction + items.length) % items.length];
  }

  root.SanflixQueue = { isVideo, isPlayable, ordered, remember, recall, saveTrail, random, adjacent };
})(window);
