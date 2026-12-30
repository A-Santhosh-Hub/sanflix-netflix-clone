const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../static/playback-queue.js"), "utf8");
const video = id => ({ id, file: `videos/${id}.mp4`, media_type: "video" });

function createQueue() {
  const storage = {};
  Object.defineProperties(storage, {
    getItem: { value: key => storage[key] ?? null },
    setItem: { value: (key, value) => { storage[key] = value; } },
    removeItem: { value: key => { delete storage[key]; } },
  });
  const window = { sessionStorage: storage };
  vm.runInNewContext(source, { window });
  return window.SanflixQueue;
}

test("a playback snapshot keeps the browser's order and excludes photos and duplicates", () => {
  const queue = createQueue();
  const key = queue.remember([
    video("third"), video("first"), { id: "photo", file: "photos/a.jpg" },
    video("third"), { id: "audio", file: "music/a.flac" },
  ], true);
  const snapshot = queue.recall(key);
  assert.deepEqual(Array.from(snapshot.ids), ["third", "first", "audio"]);
  assert.equal(snapshot.shuffled, true);
  assert.equal(queue.recall("unrelated"), null);
  assert.deepEqual(Array.from(snapshot.trail), []);
  queue.saveTrail(key, ["third", "first"]);
  assert.deepEqual(Array.from(queue.recall(key).trail), ["third", "first"]);
  assert.deepEqual(Array.from(queue.recall(key).ids), ["third", "first", "audio"]);
});

test("previous and next follow the snapshot through both ends", () => {
  const queue = createQueue();
  const titles = ["b", "a", "c"].map(video);
  assert.equal(queue.adjacent(titles, "b", 1).id, "a");
  assert.equal(queue.adjacent(titles, "b", -1).id, "c");
  assert.equal(queue.adjacent(titles, "c", 1).id, "b");
  assert.equal(queue.adjacent([video("b")], "b", 1), null);
});

test("shuffle skips audio, the current video and previously played videos until rollover", () => {
  const queue = createQueue();
  const titles = [video("a"), video("b"), video("c"), { id: "audio", file: "a.flac" }];
  const played = new Set(["a", "b"]);
  assert.equal(queue.random(titles, "b", played).id, "c");
  played.add("c");
  assert.ok(["a", "b"].includes(queue.random(titles, "c", played).id));
  assert.equal(played.size, 0);
  assert.equal(queue.random(titles.slice(3), ""), null);
});
