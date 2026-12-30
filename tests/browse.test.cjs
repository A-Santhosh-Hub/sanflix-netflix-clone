/* Real template + DOM integration checks. No server, browser or network required. */
process.env.SANFLIX_DEV = process.env.SANFLIX_DEV || "1"; // Templates are rendered by importing the app.
const PYTHON = require("./python-bin.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { JSDOM, VirtualConsole } = require("jsdom");
const root = path.resolve(__dirname, "..");
const html = execFileSync(
  PYTHON,
  [
    "-c",
    "from app import app; from flask import render_template\nwith app.test_request_context('/'):\n print(render_template('index.html'))",
  ],
  {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  },
);
const fixtures = [
  {
    id: "movie1",
    title: "Interstellar 2014 SDR HQ Tamil + Eng",
    filename: "Interstellar (2014).mkv",
    category: "movie",
    duration_seconds: 10140,
    resolution: "3840x2160",
    thumbnail: "thumbnails/movie.jpg",
  },
  {
    id: "ep2",
    title: "Second episode",
    show: "Example Show",
    category: "series",
    season: 1,
    episode: 2,
    duration_seconds: 1200,
  },
  {
    id: "ep1",
    title: "First episode",
    show: "Example Show",
    category: "series",
    season: 1,
    episode: 1,
    duration_seconds: 1100,
  },
  {
    id: "ep3",
    title: "A new season",
    show: "Example Show",
    category: "series",
    season: 2,
    episode: 1,
    duration_seconds: 1300,
  },
  {
    id: "music1",
    title: "Evening music",
    category: "music",
    media_type: "audio",
    duration_seconds: 220,
  },
];
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function setup(t, { items = fixtures, tags = [], channels = [], stored = {}, fail = false, modern = false } = {}) {
  const errors = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (error) => errors.push(error));
  const template = modern ? execFileSync(PYTHON, ["-c",
    "from app import app\nfrom modern_ui import render_page\napp.config['SANFLIX_UI'] = 'modern'\nwith app.test_request_context('/'):\n print(render_page('index'))",
  ], { cwd: root, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } }) : html;
  const dom = new JSDOM(template, {
    url: "http://localhost/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: console,
  });
  t.after(() => dom.window.close());
  const { window: w } = dom;
  const d = w.document;
  await new Promise((resolve) => {
    if (d.readyState === "complete") resolve();
    else w.addEventListener("load", resolve, { once: true });
  });
  w.scrollTo = () => {};
  w.matchMedia = () => ({ matches: modern, addEventListener() {} });
  let shouldFail = fail;
  w.fetch = async (url) => ({
    ok: !shouldFail,
    status: shouldFail ? 503 : 200,
    json: async () => (shouldFail ? { error: "Offline" } : url === "/api/media" ? items : url === "/api/tags" ? tags : url === "/api/channels" ? channels : []),
  });
  for (const [key, value] of Object.entries(stored))
    w.localStorage.setItem(key, JSON.stringify(value));
  const previews = modern ? ["playback-queue.js", "browse-previews.js"] : [];
  for (const file of ["common.js", "title-actions.js", "appearance.js", ...previews, "script.js", "admin.js"])
    w.eval(fs.readFileSync(path.join(root, "static", file), "utf8"));
  d.dispatchEvent(new w.Event("DOMContentLoaded"));
  await flush();
  assert.deepEqual(errors, [], "UI initializes without DOM errors");
  const click = (selector) => d.querySelector(selector).click();
  const input = (value) => {
    d.getElementById("search-input").value = value;
    d.getElementById("search-input").dispatchEvent(
      new w.Event("input", { bubbles: true }),
    );
  };
  return {
    w,
    d,
    click,
    input,
    recover: () => {
      shouldFail = false;
    },
    visible: (id) => !d.getElementById(id).classList.contains("hidden"),
  };
}
test("hover updates the feature and clicking opens details", async (t) => {
  const items = [
    { id: "first", title: "First Film", file: "media/movies/First.mp4", category: "movie" },
    { id: "second", title: "Second Film", file: "media/movies/Second.mp4", category: "movie" },
  ];
  const { w, d, visible } = await setup(t, { items, modern: true });
  const grid = d.getElementById("movies-grid");
  assert.equal(grid.className, "card-grid");
  const second = grid.querySelector('[data-id="second"] .card-open');
  const hover = new w.Event("pointerenter");
  Object.defineProperty(hover, "pointerType", { value: "mouse" });
  second.closest(".media-card").dispatchEvent(hover);
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(d.getElementById("hero-title").textContent, "Second Film");
  assert.ok(second.closest(".media-card").classList.contains("is-featured"));
  assert.equal(visible("detail-modal"), false);
  const first = grid.querySelector('[data-id="first"] .card-open');
  first.click();
  assert.equal(d.getElementById("hero-title").textContent, "Second Film");
  assert.equal(visible("hero-play"), true);
  assert.equal(d.getElementById("modal-title").textContent, "First Film");
  assert.equal(visible("detail-modal"), true);
});

test("creating a channel snapshots the filtered episodes in results order", async (t) => {
  const items = [
    { id: "first", title: "Coast Film", file: "First.mp4", category: "movie" },
    { id: "wrong", title: "Mountain Film", file: "Wrong.mp4", category: "movie" },
    { id: "ep1", title: "Coast Trip", file: "Episode1.mp4", show: "Weekend", season: 1, episode: 1, category: "series" },
    { id: "ep2", title: "Mountain Trip", file: "Episode2.mp4", show: "Weekend", season: 1, episode: 2, category: "series" },
    { id: "photo", title: "Coast Portrait", file: "Coast.jpg", media_type: "image" },
  ];
  const { w, d, input, click, visible } = await setup(t, { items, modern: true });
  const fetch = w.fetch;
  let body;
  w.fetch = async (url, options) => {
    if (url !== "/api/admin/channels") return fetch(url, options);
    assert.equal(options.method, "POST");
    body = JSON.parse(options.body);
    return { ok: true, json: async () => ({ id: "channel-id", name: body.name, items: body.item_ids, visible: true }) };
  };
  assert.equal(visible("create-search-channel"), false);
  input("Coast");
  assert.equal(visible("create-search-channel"), true);
  click("#create-search-channel");
  const dialog = d.querySelector('[aria-label="Add results to a channel"]');
  dialog.querySelector('[aria-label="Channel name"]').value = "Coast Night";
  dialog.querySelector("form").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await flush();
  assert.deepEqual(body, { name: "Coast Night", visible: true, item_ids: ["first", "ep1"] });
  assert.equal(d.getElementById("search-input").value, "Coast");
  assert.ok([...d.querySelectorAll("#channel-filter option")].some(option => option.textContent === "Coast Night"));
});

test("results can be added to an existing channel", async (t) => {
  const items = ["one", "two", "other"].map(id =>
    ({ id, title: id === "other" ? "Mountain" : `Coast ${id}`, file: `${id}.mp4`, category: "movie" }));
  const channels = [
    { id: "trips", name: "Trips", visible: true, items: ["other", "one"] },
    { id: "full", name: "Full", visible: true, items: ["one", "two"] },
  ];
  const { w, d, input, click } = await setup(t, { items, modern: true, channels });
  const fetch = w.fetch;
  let request;
  w.fetch = async (url, options) => {
    if (options?.method !== "PATCH") return fetch(url, options);
    request = { url, body: JSON.parse(options.body) };
    return { ok: true, json: async () => ({ success: true, items: ["other", "one", "two"] }) };
  };
  input("Coast");
  click("#create-search-channel");
  assert.equal(d.querySelector('[data-channel="full"]').disabled, true);
  click('[data-channel="trips"]');
  await flush();
  assert.deepEqual(request, { url: "/api/admin/channels/trips/items", body: { item_ids: ["one", "two"], mode: "add" } });
  assert.equal(d.querySelector(".title-action-popover"), null);
  assert.equal(d.getElementById("toast").textContent, "Added 1 item to Trips");
});

test("the resume setting hides old positions without deleting them", async (t) => {
  const day = 24 * 60 * 60 * 1000;
  const at = age => ({ time: 50, duration: 100, percent: 50, timestamp: Date.now() - age * day });
  const items = ["recent", "old"].map(id => ({ id, title: id, file: `${id}.mp4`, category: "movie" }));
  const { w, d } = await setup(t, { items, modern: true, stored: { sanflix_progress: { recent: at(1), old: at(30) } } });
  const shown = () => [...d.querySelectorAll("#continue-watching .media-card")].map(card => card.dataset.id);
  const choose = (id, value) => {
    d.getElementById(id).value = value;
    d.getElementById(id).dispatchEvent(new w.Event("change", { bubbles: true }));
  };
  assert.deepEqual(shown(), ["recent", "old"]);
  choose("resume-mode", "limited");
  choose("resume-amount", "2");
  assert.deepEqual(shown(), ["recent", "old"]);
  choose("resume-unit", "days");
  assert.deepEqual(shown(), ["recent"]);
  choose("resume-mode", "never");
  assert.deepEqual(shown(), []);
  choose("resume-mode", "always");
  assert.deepEqual(shown(), ["recent", "old"]);
});

test("the Details tag picker keeps both choices and focus after independent saves", async (t) => {
  const tags = [
    { id: "coast", name: "Coast", category: "Theme" },
    { id: "weekend", name: "Weekend", category: "Collection" },
  ];
  const items = [{ ...fixtures[0], file: "Movie.mp4", tags: [tags[0]] }];
  const { w, d, click } = await setup(t, { items, tags, modern: true });
  const fetch = w.fetch;
  const writes = [];
  w.fetch = async (url, options) => {
    if (url !== "/api/admin/tags/assign") return fetch(url, options);
    return new Promise(resolve => writes.push([JSON.parse(options.body), resolve]));
  };
  click("#hero-info");
  click("#browse-tag-reveal");
  const picker = d.querySelector(".tags-popover");
  const coast = picker.querySelector('input[value="coast"]');
  const weekend = picker.querySelector('input[value="weekend"]');
  assert.equal(coast.checked, true);
  assert.equal(weekend.checked, false);
  weekend.click();
  coast.click();
  assert.deepEqual(writes.map(([body]) => [body.mode, body.tag_ids[0]]), [["add", "weekend"], ["remove", "coast"]]);
  assert.ok(weekend.disabled && coast.disabled);
  const saved = { ok: true, json: async () => ({ success: true }) };
  writes[1][1](saved);
  writes[0][1](saved);
  await flush();
  assert.equal(picker.isConnected, true);
  assert.equal(weekend.checked, true);
  assert.equal(coast.checked, false);
  assert.equal(d.querySelector("#browse-tag-assigned .label-chip")?.firstChild.textContent, "Weekend");
  picker.querySelector(".destination-done").click();
  assert.equal(picker.isConnected, false);
  assert.equal(d.activeElement.id, "browse-tag-reveal");
});

test("Home starts with the newest video and rotates until paused", async (t) => {
  const items = [
    { id: "old", title: "Oldest Film", file: "media/movies/Old.mp4", category: "movie", added_at: 100 },
    { id: "new", title: "Newest Film", file: "media/movies/New.mp4", category: "movie", added_at: 300 },
    { id: "middle", title: "Another Film", file: "media/movies/Another.mp4", category: "movie", added_at: 200 },
    { id: "audio", title: "Newest Audio", file: "media/music/Audio.mp3", category: "music", added_at: 400 },
  ];
  const { d, w, input } = await setup(t, { items, modern: true });
  const title = () => d.getElementById("hero-title").textContent;
  assert.equal(title(), "Newest Film");

  const setTimeout = w.setTimeout.bind(w), clearTimeout = w.clearTimeout.bind(w);
  let advance;
  w.setTimeout = (fn, delay, ...args) => {
    if (delay !== 30_000) return setTimeout(fn, delay, ...args);
    advance = fn;
    return -1;
  };
  w.clearTimeout = id => {
    if (id === -1) advance = undefined;
    else clearTimeout(id);
  };

  d.getElementById("hero-play").focus();
  assert.equal(advance, undefined);
  d.getElementById("content").focus();
  await flush();
  assert.equal(typeof advance, "function");
  const scheduled = advance;
  w.dispatchEvent(new w.Event("storage"));
  assert.equal(advance, scheduled);
  advance();
  assert.equal(title(), "Another Film");

  const hero = d.getElementById("hero");
  for (const type of ["pointerenter", "pointerleave"]) {
    const pointer = new w.Event(type);
    Object.defineProperty(pointer, "pointerType", { value: "mouse" });
    hero.dispatchEvent(pointer);
    if (type === "pointerenter") assert.equal(advance, undefined);
  }
  advance();
  assert.equal(title(), "Oldest Film");
  advance();
  assert.equal(title(), "Newest Film");
  const rotation = d.getElementById("hero-rotation");
  rotation.click();
  assert.equal(rotation.getAttribute("aria-label"), "Resume featured rotation");
  assert.equal(advance, undefined);
  assert.deepEqual(JSON.parse(w.localStorage.getItem("sanflix_featured_rotation")), { paused: true });
  d.getElementById("hero-next").click();
  assert.equal(title(), "Another Film");
  assert.equal(advance, undefined);
  rotation.click();
  assert.equal(rotation.getAttribute("aria-label"), "Pause featured rotation");
  assert.equal(typeof advance, "function");
  input("Another");
  assert.equal(advance, undefined);
});

test("preview sound remembers the choice and falls back if audible autoplay is blocked", async (t) => {
  const dom = new JSDOM('<div id="hero"></div><button id="autoplay"></button><button id="hero-sound"></button><button id="detail-sound"></button>', {
    url: "http://localhost/", runScripts: "outside-only", pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const w = dom.window;
  const d = w.document;
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  const browserTimeout = w.setTimeout.bind(w);
  w.setTimeout = (callback, delay) => browserTimeout(callback, delay === 650 ? 0 : delay);
  let blocked = false;
  w.HTMLMediaElement.prototype.play = function () {
    return blocked && !this.muted
      ? Promise.reject(new w.DOMException("A gesture is required", "NotAllowedError")) : Promise.resolve();
  };
  w.HTMLMediaElement.prototype.pause = w.HTMLMediaElement.prototype.load = () => {};
  for (const file of ["common.js", "playback-queue.js", "browse-previews.js"])
    w.eval(fs.readFileSync(path.join(root, "static", file), "utf8"));
  const hero = d.getElementById("hero");
  const sound = d.getElementById("hero-sound");
  const controller = w.SanflixPreviews.create(hero, d.getElementById("autoplay"), sound, d.getElementById("detail-sound"));
  const feature = id => controller.feature({ id, file: `${id}.mp4` });
  const preview = () => hero.querySelector("video");
  const waitForPreview = () => new Promise(resolve => w.setTimeout(resolve, 10));

  feature("first");
  await waitForPreview();
  assert.equal(preview().muted, true);
  assert.equal(sound.getAttribute("aria-label"), "Unmute preview");
  sound.click();
  assert.equal(preview().muted, false);
  assert.deepEqual(JSON.parse(w.localStorage.getItem("sanflix_preview_sound")), { muted: false });

  feature("second");
  await waitForPreview();
  assert.equal(preview().muted, false);
  blocked = true;
  feature("third");
  await waitForPreview();
  assert.equal(preview().muted, true);
  assert.equal(sound.getAttribute("aria-label"), "Unmute preview");
  assert.deepEqual(JSON.parse(w.localStorage.getItem("sanflix_preview_sound")), { muted: false });
  blocked = false;
  sound.click();
  assert.equal(preview().muted, false);
  sound.click();
  assert.equal(preview().muted, true);
  assert.deepEqual(JSON.parse(w.localStorage.getItem("sanflix_preview_sound")), { muted: true });
});

test("thumbnail size is applied to the grid and remembered", async (t) => {
  const { d, w, click } = await setup(t, { modern: true, stored: { sanflix_grid_size: { size: "large" } } });
  assert.equal(d.getElementById("catalog").dataset.gridSize, "large");
  click('#grid-size-options input[value="extra-large"]');
  assert.equal(d.getElementById("catalog").dataset.gridSize, "extra-large");
  assert.deepEqual(JSON.parse(w.localStorage.getItem("sanflix_grid_size")), { size: "extra-large" });
});
test("series are grouped, episodes sort numerically, and source filenames remain intact", async (t) => {
  const { w, d, click } = await setup(t);
  assert.equal(d.querySelectorAll("#series-grid .media-card").length, 1);
  assert.equal(
    d.querySelector("#movies-grid .card-title").textContent,
    "Interstellar",
  );
  assert.equal(fixtures[0].filename, "Interstellar (2014).mkv");
  click("#series-grid .card-open");
  assert.equal(d.querySelectorAll("#season-select option").length, 2);
  assert.deepEqual(
    [...d.querySelectorAll(".episode-copy strong")].map((n) => n.textContent),
    ["First episode", "Second episode"],
  );
  d.getElementById("season-select").value = "2";
  d.getElementById("season-select").dispatchEvent(new w.Event("change"));
  assert.equal(
    d.querySelector(".episode-copy strong").textContent,
    "A new season",
  );
});
test("My List updates every shelf and removal produces a useful empty state", async (t) => {
  const { d, click, visible } = await setup(t);
  click("#movies-grid .card-fav");
  assert.equal(d.querySelectorAll("#favorites-grid .media-card").length, 1);
  assert.equal(
    d.querySelector("#movies-grid .card-fav").getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(d.querySelector('[data-destination="my-list"]').checked, true);
  click(".destination-done");
  click('.nav-links [data-filter="favorites"]');
  assert.equal(visible("movies-section"), false);
  click("#favorites-grid .card-fav");
  click('[data-destination="my-list"]');
  click(".destination-done");
  assert.equal(visible("empty-state"), true);
  assert.match(d.getElementById("empty-title").textContent, /favorites/);
  assert.equal(d.querySelectorAll("#favorites-grid .media-card").length, 0);
});
test("search hides hero, groups episode matches and category navigation clears search", async (t) => {
  const { d, click, input, visible } = await setup(t);
  click("#search-toggle");
  input("episode");
  assert.equal(visible("hero"), false);
  assert.equal(visible("search-results"), true);
  assert.equal(d.querySelectorAll("#search-grid .media-card").length, 1);
  click('.nav-links [data-filter="movie"]');
  assert.equal(d.getElementById("search-input").value, "");
  assert.equal(visible("search-results"), false);
  assert.equal(visible("movies-section"), true);
  assert.equal(visible("continue-watching-section"), false);
});
test("modal locks scroll, restores focus and reflects saved series progress", async (t) => {
  const { w, d, click, visible } = await setup(t, {
    stored: {
      sanflix_progress: {
        ep2: { time: 240, duration: 1200, percent: 20, timestamp: 50 },
      },
    },
  });
  const opener = d.querySelector("#series-grid .card-open");
  opener.focus();
  opener.click();
  assert.equal(d.activeElement.id, "modal-close");
  assert.equal(d.body.classList.contains("modal-open"), true);
  assert.match(d.getElementById("modal-play").textContent, /Resume/);
  d.dispatchEvent(
    new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  assert.equal(visible("detail-modal"), false);
  assert.equal(d.activeElement, opener);
  assert.equal(d.body.classList.contains("modal-open"), false);
});
test("stale progress does not leave an empty Continue Watching shelf", async (t) => {
  const { visible } = await setup(t, {
    stored: {
      sanflix_progress: { removed: { time: 20, duration: 100, percent: 20 } },
    },
  });
  assert.equal(visible("continue-watching-section"), false);
});
test("empty library, no matches and connection failures have distinct recoverable states", async (t) => {
  const empty = await setup(t, { items: [] });
  assert.match(empty.d.getElementById("empty-title").textContent, /cinema/);
  const search = await setup(t);
  search.input("nothing-matches");
  assert.match(
    search.d.getElementById("empty-title").textContent,
    /No matches/,
  );
  const error = await setup(t, { fail: true });
  assert.match(
    error.d.getElementById("empty-title").textContent,
    /couldn’t load/,
  );
  error.recover();
  error.click("#empty-action");
  await flush();
  assert.equal(error.visible("movies-section"), true);
  assert.equal(error.visible("empty-state"), false);
});
test("catalog strings render as text and title sorting changes actual card order", async (t) => {
  const items = [
    { id: "a", title: "Zebra <img src=x onerror=alert(1)>", category: "movie" },
    { id: "b", title: "Alpha", category: "movie" },
  ];
  const { d, w, click } = await setup(t, { items });
  click('.nav-links [data-filter="movie"]');
  d.getElementById("sort-select").value = "az";
  d.getElementById("sort-select").dispatchEvent(new w.Event("change"));
  assert.equal(
    d.querySelector("#movies-grid .card-title").textContent,
    "Alpha",
  );
  assert.equal(d.querySelectorAll("#movies-grid img").length, 0);
});
test("a favorite saved against a later episode can be removed from grouped show details", async (t) => {
  const { d, w, click } = await setup(t, {
    stored: {
      sanflix_favorites: ["ep2"],
      sanflix_progress: { ep1: { time: 220, duration: 1100, percent: 20 } },
    },
  });
  assert.equal(
    d
      .querySelector("#continue-watching .card-fav")
      .getAttribute("aria-pressed"),
    "true",
  );
  click("#series-grid .card-open");
  assert.equal(
    d.getElementById("modal-fav").getAttribute("aria-pressed"),
    "true",
  );
  click("#modal-fav");
  assert.deepEqual(JSON.parse(w.localStorage.getItem("sanflix_favorites")), []);
  assert.equal(
    d.querySelector("#series-grid .card-fav").getAttribute("aria-pressed"),
    "false",
  );
  assert.equal(
    d
      .querySelector("#continue-watching .card-fav")
      .getAttribute("aria-pressed"),
    "false",
  );
});
