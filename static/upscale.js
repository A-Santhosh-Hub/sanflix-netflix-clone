/* One prepare-and-switch control shared by Details and the player. */
(function (root) {
  "use strict";

  function create(button, message) {
    if (!button || !message) return null;
    const label = button.querySelector("[data-upscale-label]");
    const compact = button.hasAttribute("data-compact");
    const busy = state => ["starting", "queued", "processing"].includes(state.status);
    let source, timer, active = false, generation = 0;
    let state = {};

    function paint() {
      button.classList.toggle("hidden", !source);
      const text = active ? "Switch to original" : state.playlist
        ? (source.original ? "Switch to upscaled 1080p" : "Play upscaled 1080p")
        : busy(state) ? "Preparing upscaled 1080p" : "Upscale to 1080p";
      label.textContent = compact ? "1080p" : text;
      button.dataset.upscaled = String(active);
      button.setAttribute("aria-label", text);
      button.title = text + (button.dataset.shortcut ? ` (${button.dataset.shortcut})` : "");
      button.disabled = busy(state) && !active;

      const status = state.status === "error" ? state.error
        : state.status === "queued" ? "Upscaling is queued."
        : state.status === "processing" ? "Preparing upscaled 1080p in the background."
        : state.status === "starting" ? "Starting upscaling…"
        : state.playlist && !active ? "Upscaled 1080p is ready." : "";
      message.textContent = source ? status || "" : "";
      message.classList.toggle("hidden", !message.textContent);
    }

    function reset() {
      ++generation;
      clearTimeout(timer);
      source = null;
      active = false;
      state = {};
      paint();
    }

    async function update(start = false) {
      const request = ++generation;
      clearTimeout(timer);
      const action = start ? "start" : "status";
      const { id, audio } = source;
      const query = new URLSearchParams({ upscale: "1080" });
      if (Number.isInteger(audio)) query.set("audio", String(audio));
      if (start) {
        state = { status: "starting" };
        paint();
      }
      try {
        const result = await root.Sanflix.requestJSON(`/api/hls/${action}/${encodeURIComponent(id)}?${query}`, start ? { method: "POST" } : undefined);
        if (request !== generation) return;
        state = result;
        if (busy(state)) timer = setTimeout(update, 2500);
      } catch (error) {
        if (request !== generation) return;
        if (start || busy(state)) state = { status: "error", error: error.message };
      }
      paint();
    }

    button.addEventListener("click", () => {
      if (!source) return;
      if (active) source.original();
      else if (state.playlist) source.play(state.playlist);
      else if (!busy(state)) update(true);
    });

    return {
      reset,
      set(next, playing = false) {
        reset();
        if (!next.variant) return;
        source = next;
        active = playing;
        state = { playlist: next.variant.playlist };
        paint();
        if (!state.playlist) update();
      },
      setActive(value) {
        active = value;
        paint();
      },
      showError(error) {
        state = { status: "error", error };
        paint();
      },
    };
  }

  root.SanflixUpscale = { create };
})(window);
