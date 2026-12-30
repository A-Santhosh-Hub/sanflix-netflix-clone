/* Keep the video element alive while the catalog is open in the same tab. */
(function (root) {
  "use strict";

  function create(video, getReturnUrl, selectTitle) {
    const button = document.getElementById("btn-pip");
    const layer = document.getElementById("pip-library");
    const frame = document.getElementById("pip-browse-frame");
    const player = document.getElementById("watch-screen");
    const returnButton = document.getElementById("pip-return");
    let supportedTitle = false;
    let requesting = false;
    let browseUrl;

    const native = () => document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function";
    const safari = () => typeof video.webkitSupportsPresentationMode === "function" &&
      video.webkitSupportsPresentationMode("picture-in-picture");
    const active = () => document.pictureInPictureElement === video ||
      video.webkitPresentationMode === "picture-in-picture";

    function updateButton() {
      button.classList.toggle("hidden", !native() && !safari());
      button.disabled = !supportedTitle || !video.readyState || requesting;
    }

    function browse() {
      if (!active()) return false;
      const url = new URL(getReturnUrl(), root.location.origin);
      const nextUrl = url.origin === root.location.origin && url.pathname === "/" ? url.href : "/";
      if (layer.hidden && browseUrl !== nextUrl) {
        frame.src = nextUrl;
        browseUrl = nextUrl;
      }
      player.inert = true;
      layer.hidden = false;
      try {
        frame.contentWindow?.dispatchEvent(new Event("sanflix:browse-resumed"));
      } catch (_) { /* A link may have navigated the browsing frame away. */ }
      returnButton.focus();
      return true;
    }

    function showPlayer(fullscreen = false) {
      if (!layer.hidden) {
        layer.hidden = true;
        player.inert = false;
        document.getElementById("player-wrapper").focus({ preventScroll: true });
      }
      if (document.pictureInPictureElement === video) {
        document.exitPictureInPicture().catch(() => {});
      } else if (video.webkitPresentationMode === "picture-in-picture") {
        video.webkitSetPresentationMode("inline");
      }
      if (fullscreen && !document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          document.documentElement.requestFullscreen().catch(() => {});
        } else if (video.webkitEnterFullscreen) {
          try { video.webkitEnterFullscreen(); } catch (_) { /* The in-tab player is already visible. */ }
        }
      }
    }

    async function enter() {
      if (requesting || !supportedTitle || !video.readyState) return;
      if (browse()) return;
      requesting = true;
      updateButton();
      try {
        if (native()) {
          if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
          await video.requestPictureInPicture();
        } else if (safari()) {
          video.webkitSetPresentationMode("picture-in-picture");
        }
        browse();
      } catch (_) {
        const status = document.getElementById("audio-status");
        status.textContent = "Picture-in-picture could not open.";
      } finally {
        requesting = false;
        updateButton();
      }
    }

    button.addEventListener("click", enter);
    returnButton.addEventListener("click", () => showPlayer(true));
    video.addEventListener("loadedmetadata", updateButton);
    video.addEventListener("enterpictureinpicture", browse);
    video.addEventListener("leavepictureinpicture", () => showPlayer());
    video.addEventListener("webkitpresentationmodechanged", () => {
      if (active()) browse();
      else if (!layer.hidden) showPlayer();
    });

    root.SanflixPip = {
      select(source, id, key, url, upscale = false) {
        if (layer.hidden || source !== frame.contentWindow) return false;
        selectTitle(id, key, url, upscale);
        showPlayer(true);
        return true;
      },
    };

    updateButton();
    return {
      browse,
      active,
      setAvailable(value) {
        supportedTitle = value;
        updateButton();
      },
    };
  }

  root.SanflixPipController = { create };
})(window);
