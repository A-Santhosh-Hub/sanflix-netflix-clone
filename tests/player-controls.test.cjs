/* Player focus, shortcuts and browser history against the bundled player page. */
process.env.SANFLIX_DEV = process.env.SANFLIX_DEV || "1";
const PYTHON = require("./python-bin.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { JSDOM } = require("jsdom");
const root = path.resolve(__dirname, "..");
const html = execFileSync(PYTHON, ["-c",
  "from app import app\nfrom modern_ui import render_page\napp.config['SANFLIX_UI'] = 'modern'\nwith app.test_request_context('/'):\n print(render_page('player', media_id='a', return_to='/'))",
], { cwd: root, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
const library = ["a", "b", "c"].map(id => ({ id, title: id, file: `${id}.mp4`, category: "movie", duration_seconds: 1000 }));

async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check());
}

async function player(t, { shuffled = false, stored = {} } = {}) {
  const dom = new JSDOM(html, { url: "http://localhost/player/a?return_to=%2F", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const w = dom.window, d = w.document, video = d.getElementById("video");
  let paused = true;
  Object.defineProperties(video, { paused: { get: () => paused }, duration: { value: 1000 } });
  video.play = async () => { paused = false; };
  video.pause = () => { paused = true; };
  video.load = () => {};
  w.HTMLMediaElement.prototype.canPlayType = () => "";
  w.fetch = async url => {
    const id = url.split("/").at(-1);
    const data = url === "/api/media" ? library : url.startsWith("/api/media/") ? library.find(item => item.id === id)
      : url.startsWith("/api/stream-info/") ? { strategy: "direct", audio_tracks: [] } : [];
    return { ok: true, json: async () => data };
  };
  for (const [key, value] of Object.entries(stored)) w.localStorage.setItem(key, JSON.stringify(value));
  const load = name => w.eval(fs.readFileSync(path.join(root, "static", name), "utf8"));
  load("common.js");
  load("playback-queue.js");
  if (shuffled) {
    const key = w.SanflixQueue.remember(library, true);
    w.history.replaceState(null, "", `/player/a?return_to=%2F&queue=${key}`);
  }
  for (const name of ["title-actions.js", "player-pip.js", "player.js"]) load(name);
  await until(() => video.src.endsWith("/a.mp4"));
  const press = (key, target = d.activeElement) => {
    const event = new w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };
  return { w, d, video, press, surface: d.getElementById("player-wrapper"),
    pointerClick: id => {
      const button = d.getElementById(id);
      button.focus();
      button.dispatchEvent(new w.MouseEvent("click", { bubbles: true, detail: 1 }));
    } };
}

test("the player takes the keyboard on start, after a control click and after a popover closes", async t => {
  const { d, video, press, surface, pointerClick } = await player(t);
  assert.equal(d.activeElement, surface);
  pointerClick("btn-speed");
  assert.equal(d.activeElement, surface);
  for (const [key, label] of [["c", "Save to lists and channels"], ["t", "Tags"]]) {
    press(key);
    assert.equal(d.querySelector(".title-action-popover").getAttribute("aria-label"), label);
    press("m");
    assert.equal(video.muted, false, "typing in a popover is not a shortcut");
    press("Escape");
    assert.equal(d.querySelector(".title-action-popover"), null);
    assert.equal(d.activeElement, surface);
    press("m");
    assert.equal(video.muted, true);
    press("m");
  }
});

test("clicking the video to dismiss a popover does not pause it", async t => {
  const { w, d, video, press, surface } = await player(t);
  video.play();
  press("c");
  const click = () => surface.dispatchEvent(new w.MouseEvent("click", { bubbles: true, detail: 1 }));
  click();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(d.querySelector(".title-action-popover"), null);
  assert.equal(video.paused, false);
  click();
  await until(() => video.paused);
});

test("controls hide on their own, stay hidden, and return with Tab", async t => {
  const { w, d, video, press, surface } = await player(t);
  const controls = d.getElementById("player-controls");
  video.play();
  video.dispatchEvent(new w.Event("playing"));
  d.dispatchEvent(new w.Event("pointerdown", { bubbles: true }));
  d.getElementById("btn-speed").focus();
  await new Promise(resolve => setTimeout(resolve, 3200));
  assert.equal(controls.classList.contains("visible"), false);
  assert.equal(d.activeElement, surface);
  assert.equal(press("Tab").defaultPrevented, true);
  assert.equal(controls.classList.contains("visible"), true);
  assert.equal(d.activeElement.id, "btn-playpause");
});

test("shortcuts work beside a focused button without taking over typing or browser shortcuts", async t => {
  const { w, d, video, press } = await player(t);
  d.getElementById("btn-speed").focus();
  press("ArrowRight");
  assert.equal(video.currentTime, 10);
  assert.equal(press(" ").defaultPrevented, false, "Space still activates the focused button");
  press("i");
  const rename = d.getElementById("player-rename");
  rename.focus();
  press("m");
  assert.equal(video.muted, false);
  const browserShortcut = new w.KeyboardEvent("keydown", { key: "m", metaKey: true, bubbles: true });
  d.body.dispatchEvent(browserShortcut);
  assert.equal(video.muted, false);
  press("Escape");
  assert.equal(d.getElementById("metadata-panel").classList.contains("open"), false);
});

test("every shortcut is unique and shown in its control's tooltip", async t => {
  const { d } = await player(t);
  const controls = [...d.querySelectorAll("[data-shortcut]")];
  assert.ok(controls.length > 15);
  assert.equal(new Set(controls.map(button => button.dataset.shortcut)).size, controls.length);
  for (const button of controls.filter(button => button.id !== "player-upscale"))
    assert.ok(button.title.endsWith(`(${button.dataset.shortcut})`), button.id);
  assert.equal(d.getElementById("btn-player-save").title, "Save to lists and channels (C)");
});

test("Back and Forward follow the shuffled videos in the order they were watched", async t => {
  const { w, d, video, press } = await player(t, { shuffled: true });
  const current = () => w.location.pathname.split("/").at(-1);
  const playing = id => until(() => current() === id && video.src.endsWith(`/${id}.mp4`));
  assert.equal(d.getElementById("btn-previous-video").disabled, true);
  press("r");
  const second = current();
  await playing(second);
  press("r");
  const third = current();
  await playing(third);
  assert.deepEqual(["a", second, third].sort(), ["a", "b", "c"]);
  assert.equal(new URLSearchParams(w.location.search).get("shuffle"), "2");
  w.history.back();
  await playing(second);
  press("[");
  await playing("a");
  press("]");
  await playing(second);
  press("]");
  await playing(third);
});

test("expired and disabled resume positions start from the beginning", async t => {
  const position = { a: { time: 300, duration: 1000, percent: 30, timestamp: Date.now() - 3 * 24 * 60 * 60 * 1000 } };
  for (const [setting, expected] of [
    [undefined, 300], [{ mode: "limited", amount: 6, unit: "weeks" }, 300],
    [{ mode: "limited", amount: 2, unit: "days" }, 0], [{ mode: "never" }, 0],
  ]) {
    const { w, video } = await player(t, { stored: { sanflix_progress: position, ...(setting && { sanflix_resume_memory: setting }) } });
    video.dispatchEvent(new w.Event("loadedmetadata"));
    assert.equal(video.currentTime, expected);
    assert.ok(w.localStorage.getItem("sanflix_progress").includes('"time":300'));
  }
});
