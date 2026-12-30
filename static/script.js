/* Catalog presentation; streaming and administration stay in their own modules. */
(function () {
  "use strict";
  const {
    readStore,
    writeStore,
    readProgress,
    readResumeMemory,
    writeResumeMemory,
    requestJSON,
    pathURL,
    escapeHTML: esc,
    displayTitle,
    durationLabel,
    qualityLabel,
    groupTitles,
  } = Sanflix;
  const $ = (id) => document.getElementById(id);
  const modern = document.body.classList.contains("modern-ui");
  const queue = window.SanflixQueue;
  const titleActions = window.SanflixTitleActions;
  const detailUpscale = window.SanflixUpscale?.create($("detail-upscale"), $("detail-upscale-status"));
  let detailUpscaleRequest = 0;
  let browseQueue = [], previews, featuredChannel, lastSpotlight;
  let photoBrowser;
  const overlaySelector = ".modal-overlay:not(.hidden), .photo-gallery:not(.hidden), .pswp--open";
  let previewSelection = null, previewTitles = [];
  let featuredTimer = null, featuredHovered = false, featuredPaused = false;
  const featuredVisibilityKey = "sanflix_featured_visibility";
  let featuredHidden = readStore(featuredVisibilityKey, {}).hidden === true;
  const featuredInterval = 30_000;
  const featuredRotationKey = "sanflix_featured_rotation";
  const gridSelector = "[data-carousel-key], .card-slider, .card-grid";
  let mediaById = new Map();
  let media = [],
    photos = [],
    titles = [],
    favorites = [],
    progress = {},
    history = [],
    tags = [],
    channels = [];
  let filter = "all",
    query = "",
    sort = "default",
    selectedLibrary = "",
    selectedChannel = "",
    selectedTags = [],
    tagMatch = "any",
    featured = [],
    heroIndex = 0;
  let failed = false,
    modalItem = null,
    returnFocus = null,
    toastTimer;
  const browseReturnKey = "sanflix_browse_return_v1";
  let pendingBrowseRestore = null;
  let galleryItems = [], galleryIndex = 0, galleryScale = 1, galleryX = 0, galleryY = 0, galleryTimer = null, galleryActualSize = false, galleryPointer = {x:window.innerWidth/2,y:window.innerHeight/2};
  const names = {
    all: modern ? "Library" : "Your next great watch",
    movie: "Movies",
    series: modern ? "Series" : "TV Shows",
    music: "Music",
    video: "Videos",
    photo: "Photos",
    channels: "Channels",
    hub: "Collections",
    favorites: "My List",
  };
  const icon = (name) =>
    `<svg viewBox="0 0 24 24" aria-hidden="true">${{ play: '<path d="m8 4 13 8-13 8Z" fill="currentColor" stroke="none"/>', plus: '<path d="M12 5v14M5 12h14"/>', check: '<path d="m5 12 4 4L19 6"/>' }[name]}</svg>`;
  function titleFor(item) {
    return modern && item.episodes?.length ? displayTitle({ ...item, display_title: item.show }) : displayTitle(item);
  }
  function readState() {
    favorites = readStore("sanflix_favorites", []);
    progress = readProgress();
    history = readStore("sanflix_history", []);
  }
  function episodes(item) {
    return item.episodes || [item];
  }
  function listTitle(item) {
    return item.category === "series" && item.show
      ? titles.find(
          (title) => title.show?.toLowerCase() === item.show.toLowerCase(),
        ) || item
      : item;
  }
  function isPhoto(item) { return item?.media_type === "image" || item?.category === "photo" || /\.(jpe?g|png|gif|webp|bmp|tiff?|heic)$/i.test(item?.filename || item?.file || ""); }
  function saved(item) {
    return episodes(listTitle(item)).some((ep) => favorites.includes(ep.id));
  }
  function playable(item) {
    return (
      episodes(item)
        .filter(
          (ep) => progress[ep.id]?.percent > 2 && progress[ep.id]?.percent < 95,
        )
        .sort(
          (a, b) =>
            (progress[b.id].timestamp || 0) - (progress[a.id].timestamp || 0),
        )[0] || episodes(item)[0]
    );
  }
  function playLabel(item) {
    const p = progress[playable(item).id];
    return p?.percent > 2 && p?.percent < 95 ? "Resume" : "Play";
  }
  function inPlaybackScope(item, items) {
    const ids = new Set(episodes(item).map(episode => episode.id));
    return items.filter(entry => ids.has(entry.id));
  }
  function myListName() { return titleActions.listName(); }
  function play(item, items = browseQueue, shuffled = false, { upscale = false } = {}) {
    if (queue && isPhoto(item)) {
      openGallery(photoAlbum(item), item.id);
      return;
    }
    const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const browseState = {
      url: returnTo,
      filter,
      query,
      sort,
      selectedLibrary,
      selectedChannel,
      selectedTags,
      tagMatch,
      scrollY: window.scrollY,
      previewSelection,
      carouselScroll: Object.fromEntries([...carouselPositions()].filter(([, left]) => left > 0)),
      searchOpen: $("search-container").classList.contains("active"),
      savedAt: Date.now(),
    };
    try { sessionStorage.setItem(browseReturnKey, JSON.stringify(browseState)); } catch (_) {}
    const inScope = inPlaybackScope(item, items);
    const selected = playable(inScope.length ? { episodes: inScope } : item);
    const key = queue?.remember(inScope.length ? items : [selected, ...items], shuffled);
    if (queue) {
      stopFeaturedRotation();
      previews?.suspend(true);
      try {
        if (window.parent !== window && window.parent.SanflixPip?.select(window, selected.id, key, returnTo, upscale)) return;
      } catch (_) { /* An unrelated frame can still navigate to its own player. */ }
    }
    const queryString = `return_to=${encodeURIComponent(returnTo)}${key ? `&queue=${encodeURIComponent(key)}` : ""}${upscale ? "&upscale=1080" : ""}`;
    window.location.href = `/player/${encodeURIComponent(selected.id)}?${queryString}`;
  }
  function savedBrowseState() {
    try {
      const state = JSON.parse(sessionStorage.getItem(browseReturnKey) || "null");
      if (!state || state.url !== `${window.location.pathname}${window.location.search}${window.location.hash}` || Date.now() - state.savedAt > 60 * 60 * 1000) return null;
      return state;
    } catch (_) { return null; }
  }
  function applyBrowseState(state) {
    if (!state) return;
    filter = names[state.filter] ? state.filter : "all";
    query = String(state.query || "");
    sort = ["default", "az", "za", "short"].includes(state.sort) ? state.sort : "default";
    selectedLibrary = String(state.selectedLibrary || "");
    selectedChannel = String(state.selectedChannel || "");
    selectedTags = Array.isArray(state.selectedTags) ? state.selectedTags.map(String) : [];
    tagMatch = state.tagMatch === "all" ? "all" : "any";
    if (modern && typeof state.previewSelection?.id === "string") previewSelection = state.previewSelection;
    pendingBrowseRestore = state;
  }
  function restoreBrowsePosition() {
    if (!pendingBrowseRestore) return;
    const state = pendingBrowseRestore;
    pendingBrowseRestore = null;
    requestAnimationFrame(() => {
      updateSliders(new Map(Object.entries(state.carouselScroll || {}).filter(([, left]) => Number.isFinite(left))));
      window.scrollTo?.({ top: Math.max(0, Number(state.scrollY) || 0), behavior: "instant" });
      try { sessionStorage.removeItem(browseReturnKey); } catch (_) {}
    });
  }
  function runtimeLabel(item) {
    const count = item.episodes?.length;
    return count ? `${count} episode${count === 1 ? "" : "s"}` : durationLabel(item);
  }
  function metadata(item) {
    const fields = item.metadata || {};
    const embedded = item.embedded_metadata || {};
    const rawGenre = fields.genre || embedded.genre;
    const genres = Array.isArray(rawGenre) ? rawGenre.join(", ") : rawGenre;
    return [
      item.category === "series"
        ? modern ? "Series" : "TV Show"
        : item.category === "music"
          ? item.media_type === "audio"
            ? "Audio"
            : "Music video"
          : item.category === "video"
            ? "Video"
          : "Movie",
      fields.year || embedded.year || (modern ? item.year : ""),
      genres,
      runtimeLabel(item),
      qualityLabel(item),
    ].filter(Boolean);
  }
  function factsMarkup(facts) {
    return facts
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(String(value))}</dd></div>`)
      .join("");
  }
  function titleFacts(item) {
    const fields = item.metadata || {};
    const embedded = item.embedded_metadata || {};
    const first = (...values) => values.find((value) => value !== undefined && value !== null && value !== "");
    const list = (value) => Array.isArray(value) ? value.filter(Boolean).join(", ") : value;
    return [
      ["Release year", first(fields.year, embedded.year)],
      ["Original title", first(fields.original_title, item.original_title, embedded.original_title)],
      ["Genre", list(first(fields.genre, embedded.genre))],
      ["Director", fields.director],
      ["Cast", list(fields.cast)],
      ["Rating", fields.content_rating],
      ["Language", first(fields.language, embedded.language)],
      ["Library", item.library_name],
    ];
  }
  function technicalFacts(item) {
    const technical = item.technical || {};
    const tracks = (items) => (items || []).map((track) => [
      track.codec,
      track.language,
      track.channel_layout || (track.channels ? `${track.channels} channels` : ""),
      track.title,
      track.default ? "Default" : "",
    ].filter(Boolean).join(" · ")).filter(Boolean).map((track, index) => `${index + 1}. ${track}`).join("\n");
    const bitrate = Number(technical.bitrate);
    const bitrateLabel = bitrate
      ? bitrate >= 1000000 ? `${(bitrate / 1000000).toFixed(1)} Mbps` : `${Math.round(bitrate / 1000)} kbps`
      : item.bitrate;
    return [
      ["File", item.filename || item.title],
      ["File size", item.size],
      ["Duration", durationLabel(item)],
      ["Container", technical.container],
      ["Resolution", technical.resolution || item.resolution],
      ["Video codec", technical.video_codec || item.codec],
      ["Frame rate", technical.frame_rate ? `${technical.frame_rate} fps` : ""],
      ["Bitrate", bitrateLabel],
      ["Audio tracks", tracks(technical.audio_tracks)],
      ["Subtitle tracks", tracks(technical.subtitle_tracks)],
    ];
  }
  function sorted(items) {
    const result = [...items];
    if (sort === "az" || sort === "za")
      result.sort(
        (a, b) =>
          displayTitle(a).localeCompare(displayTitle(b)) *
          (sort === "az" ? 1 : -1),
      );
    if (sort === "short")
      result.sort(
        (a, b) =>
          (a.duration_seconds || Infinity) - (b.duration_seconds || Infinity),
      );
    return result;
  }
  function notify(message) {
    $("toast").textContent = message;
    $("toast").classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $("toast").classList.remove("visible"), 2600);
  }
  function toggleFavorite(item) {
    const remove = saved(item);
    setSaved(item, !remove);
    const cardId = document.activeElement?.closest(".media-card")?.dataset.id;
    render();
    if (!queue) renderHero();
    if (modalItem) updateModalFavorite();
    if (cardId && !modalItem) {
      const replacement = document.querySelector(
        `.media-card[data-id="${cardId}"] .card-fav`,
      );
      (replacement || $("content")).focus();
    }
    notify(`${remove ? "Removed from" : "Added to"} ${myListName()}`);
  }
  function setSaved(item, value) {
    const title = listTitle(item);
    const ids = new Set(episodes(title).map(episode => episode.id));
    favorites = favorites.filter(id => !ids.has(id));
    if (value) favorites.push(title.id);
    writeStore("sanflix_favorites", favorites);
  }
  function cardControl(anchor, selector, slider = anchor?.closest(gridSelector), id = anchor?.closest(".media-card")?.dataset.id) {
    const key = slider?.dataset.carouselKey;
    const host = key ? [...document.querySelectorAll("[data-carousel-key]")].find(node => node.dataset.carouselKey === key)
      : (slider?.id && $(slider.id)) || document;
    return [...host.querySelectorAll(".media-card")].find(card => card.dataset.id === id)?.querySelector(selector);
  }
  function openDestinationPicker(item, anchor) {
    const trigger = anchor;
    const origin = anchor.closest(gridSelector);
    const wasOpen = titleActions.isOpen(anchor);
    titleActions.close(false);
    if (wasOpen) return;
    if (!saved(item)) {
      setSaved(item, true);
      render();
      updateModalFavorite();
      notify(`Added to ${myListName()}`);
    }
    const fallbackFocus = () => cardControl(trigger, ".card-fav", origin) || $("content");
    if (!anchor.isConnected) anchor = cardControl(trigger, ".card-fav", origin);
    if (!anchor) return;
    titleActions.openDestinations(anchor, {
      trigger, fallbackFocus, ids: [...new Set(episodes(item).map(episode => episode.id))],
      getChannels: () => channels,
      getSaved: () => saved(item),
      setSaved(value) {
        setSaved(item, value);
        updateModalFavorite();
        if (modern) renderHero();
      },
      onNotice: notify,
      onChanged() {
        populateDiscoveryFilters();
        render();
        if (modern && modalItem) renderDetailChannels(modalItem);
      },
    });
  }
  function cardArt(item) {
    if (isPhoto(item)) return { src: item.thumbnail || (item.file ? `stream/${item.file}` : null), fit: true };
    if (item.backdrop) return { src: item.backdrop, fit: false };
    if (item.poster) return { src: item.poster, fit: true };
    return { src: item.thumbnail, fit: false };
  }
  function createCard(item, continuing = false, channel) {
    const items = channel?.items;
    const card = document.createElement("article");
    card.className = "media-card";
    card.dataset.id = item.id;
    const title = titleFor(item),
      pct = Math.max(0, Math.min(100, progress[item.id]?.percent || 0));
    const remaining = Math.max(
      0,
      Math.ceil(
        ((progress[item.id]?.duration || 0) - (progress[item.id]?.time || 0)) /
          60,
      ),
    );
    const info = modern
      ? [item.metadata?.year || item.embedded_metadata?.year || item.year, runtimeLabel(item)]
      : metadata(item).slice(0, 4);
    const subtitle = continuing
      ? `${item.episode ? `S${item.season || 1} · E${item.episode} · ` : ""}${remaining} min left`
      : info.filter(Boolean).join(" · ");
    const art = cardArt(item);
    const tagMarkup = (item.tags || []).slice(0, 3).map((tag) => `<span class="card-tag" style="--tag-color:${esc(tag.color || "#8b7cff")}">${esc(tag.name)}</span>`).join("");
    const cardSaved = saved(item);
    const quality = qualityLabel(item);
    card.innerHTML = `
      <div class="card-thumbnail${art.fit ? " poster-fit" : ""}"${art.fit ? ` style="--art:url('${pathURL("/", art.src)}')"` : ""}>
        <button class="card-open" aria-label="${isPhoto(item) ? "Open photo" : "More info about"} ${esc(title)}" ${modern && !isPhoto(item) ? 'aria-controls="detail-modal" aria-haspopup="dialog"' : ""}>
          <span class="placeholder-thumb">${item.media_type === "audio" ? "♫" : "S"}</span>
          ${art.src ? `<img src="${pathURL("/", art.src)}" alt="" loading="lazy" decoding="async">` : ""}
          <span class="card-shade"></span><span class="card-image-title">${esc(title)}</span>
        </button>
        ${quality ? `<span class="card-quality">${quality}</span>` : ""}
        ${continuing ? `<div class="card-progress" aria-label="${Math.round(pct)}% watched"><div style="width:${pct}%"></div></div>` : ""}
      </div>
      <div class="card-info">
        <div class="card-copy">
          <button class="card-title" title="${esc(title)}" ${modern ? 'tabindex="-1"' : ""}>${esc(title)}</button>
          <p class="card-meta">${esc(subtitle)}</p>
          ${tagMarkup ? `<div class="card-tags">${tagMarkup}</div>` : ""}
        </div>
        <div class="card-actions">
          <button class="card-play-btn" aria-label="${playLabel(item)} ${esc(title)}">${icon("play")}</button>
          <button class="card-fav${cardSaved ? " active" : ""}" aria-label="Save ${esc(title)} to lists and channels" aria-pressed="${cardSaved}" aria-haspopup="dialog" aria-expanded="false">${icon(cardSaved ? "check" : "plus")}</button>
        </div>
      </div>`;
    const open = card.querySelector(".card-open");
    if (modern && queue.isVideo(playable(item))) {
      let hoverTimer;
      const stopHover = () => {
        clearTimeout(hoverTimer);
        if (featuredHidden) previews?.thumbnail(open);
      };
      card.addEventListener("pointerenter", event => {
        if (event.pointerType !== "mouse" || !window.matchMedia("(any-hover: hover) and (any-pointer: fine)").matches) return;
        hoverTimer = setTimeout(() => {
          if (!card.isConnected || modalItem || titleActions.isOpen() || document.querySelector(overlaySelector)) return;
          if (featuredHidden) {
            const scoped = inPlaybackScope(item, channel ? queue.ordered(channelTitles(channel)) : browseQueue);
            previews?.thumbnail(open, playable(scoped.length ? { episodes: scoped } : item));
          } else selectPreview(item, channel);
        }, 280);
      });
      card.addEventListener("pointerleave", stopHover);
      card.addEventListener("click", stopHover, true);
    }
    const show = () => {
      if (isPhoto(item)) openGallery(photoAlbum(item), item.id);
      else openModal(item, items, open);
    };
    open.addEventListener("click", show);
    card
      .querySelector(".card-title")
      .addEventListener("click", () => modern ? show() : openModal(item, items));
    card
      .querySelector(".card-play-btn")
      .addEventListener("click", () => play(item, items));
    card
      .querySelector(".card-fav")
      .addEventListener("click", (event) => openDestinationPicker(item, event.currentTarget));
    if (isPhoto(item)) {
      card.querySelector(".card-play-btn").classList.add("hidden");
      card.querySelector(".card-fav").classList.add("hidden");
      card.querySelector(".card-image-title").classList.add("hidden");
      card.querySelector(".card-shade").classList.add("hidden");
    }
    card.querySelector("img")?.addEventListener("error", (e) => {
      e.target.style.display = "none";
    });
    return card;
  }
  function photoAlbum(item) {
    const folder = String(item.relative_path || item.filename || "").split("/").slice(0, -1).join("/");
    return media.filter(photo => isPhoto(photo) && photo.library_id === item.library_id && String(photo.relative_path || photo.filename || "").split("/").slice(0, -1).join("/") === folder).sort((a,b) => String(a.filename).localeCompare(String(b.filename)));
  }
  function resetPhotoTransform() { galleryScale = 1; galleryX = 0; galleryY = 0; galleryActualSize = false; }
  function zoomPhotoTo(scale, x=galleryPointer.x, y=galleryPointer.y) { const next=Math.max(1,Math.min(8,scale)); if(next===galleryScale)return; const cx=innerWidth/2, cy=innerHeight/2, imageX=(x-cx-galleryX)/galleryScale, imageY=(y-cy-galleryY)/galleryScale; galleryX=x-cx-imageX*next; galleryY=y-cy-imageY*next; galleryScale=next; galleryActualSize=true; renderGallery(); }
  function closeGallery() { $("photo-gallery").classList.add("hidden"); clearInterval(galleryTimer); galleryTimer = null; $("gallery-autoplay").textContent = "Play slideshow"; }
  function openGallery(items, id) { if (photoBrowser) return photoBrowser.open(items, id); galleryItems = items; galleryIndex = Math.max(0, items.findIndex(item => item.id === id)); resetPhotoTransform(); $("photo-gallery").classList.remove("hidden"); $("photo-gallery").focus(); renderGallery(); }
  function renderGallery() { const item = galleryItems[galleryIndex]; if (!item) return; const image = $("gallery-image"); image.src = Sanflix.streamURL(item.file); image.style.transform = `translate(${galleryX}px, ${galleryY}px) scale(${galleryScale})`; image.classList.toggle("zoomed", galleryScale > 1); image.classList.toggle("actual-size", galleryActualSize); $("gallery-caption").textContent = item.title || item.filename; $("gallery-count").textContent = `${galleryIndex + 1} / ${galleryItems.length}`; }
  function moveGallery(delta) { if (!galleryItems.length) return; galleryIndex = (galleryIndex + delta + galleryItems.length) % galleryItems.length; resetPhotoTransform(); renderGallery(); }
  function row(name, items, visible, continuing = false) {
    const section = $(`${name}-section`),
      grid = $(name === "continue-watching" ? name : `${name}-grid`);
    section.style.display = "";
    section.classList.toggle("hidden", !visible || !items.length);
    if (name === "favorites") section.querySelector(".row-title").textContent = names.favorites;
    grid.innerHTML = "";
    grid.classList.toggle("expanded-grid", !modern && filter !== "all");
    if (!visible) return;
    const fragment = document.createDocumentFragment();
    (filter === "all" ? items : sorted(items)).forEach((item) =>
      fragment.appendChild(createCard(item, continuing)),
    );
    grid.appendChild(fragment);
    if (modern) {
      section.querySelector(".shelf-link")?.classList.toggle("hidden", filter !== "all");
      section.querySelector(".row-title")?.classList.toggle("sr-only", filter !== "all");
      return;
    }
    section.querySelector(".row-count")?.remove();
    const count = document.createElement("span");
    count.className = "row-count";
    count.textContent = String(items.length);
    section.querySelector(".row-title").appendChild(count);
  }
  function empty(title, description, action) {
    $("empty-state").classList.remove("hidden");
    $("empty-title").textContent = title;
    $("empty-description").textContent = description;
    $("empty-action").classList.toggle("hidden", !action);
    $("empty-action").textContent = failed
      ? "Try again"
      : "Explore your library";
    $("empty-action").onclick = failed ? load : () => navigate("all");
  }
  function facetActive() {
    return Boolean(selectedLibrary || selectedChannel || selectedTags.length);
  }
  function searchableText(item) {
    const metadata = item.metadata || {};
    const custom = metadata.custom && typeof metadata.custom === "object"
      ? JSON.stringify(metadata.custom)
      : metadata.custom || "";
    const genre = Array.isArray(metadata.genre) ? metadata.genre.join(" ") : metadata.genre;
    return [
      displayTitle(item), item.title, item.filename, item.file, item.description,
      item.show, item.original_title, item.embedded_metadata?.description,
      metadata.description, metadata.original_title, genre, metadata.director, metadata.cast,
      item.tags?.map((tag) => tag.name).join(" "), custom,
    ].filter(Boolean).join(" ").toLocaleLowerCase();
  }
  function episodeMatchesFilters(item) {
    if (selectedLibrary && item.library_id !== selectedLibrary) return false;
    if (selectedChannel && !channels.some(channel => channel.id === selectedChannel && channel.items?.includes(item.id))) return false;
    if (selectedTags.length) {
      const itemTags = new Set((item.tags || []).map((tag) => tag.id));
      const matching = selectedTags.filter((tagId) => itemTags.has(tagId)).length;
      if (tagMatch === "all" ? matching !== selectedTags.length : matching === 0) return false;
    }
    if (query && !searchableText(item).includes(query.toLocaleLowerCase())) return false;
    return true;
  }
  function matchesDiscovery(item) {
    return episodes(item).some(episodeMatchesFilters);
  }
  function renderActiveTagFilters() {
    const container = $("active-tag-filters");
    if (!container) return;
    container.replaceChildren();
    selectedTags.forEach((tagId) => {
      const tag = tags.find((candidate) => candidate.id === tagId);
      if (!tag) return;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "active-filter-chip";
      chip.style.setProperty("--tag-color", tag.color || "#8b7cff");
      chip.setAttribute("aria-label", `Remove ${tag.name} tag filter`);
      chip.textContent = `${tag.name} ×`;
      chip.addEventListener("click", () => {
        selectedTags = selectedTags.filter((id) => id !== tagId);
        renderActiveTagFilters();
        render();
      });
      container.appendChild(chip);
    });
  }
  function populateDiscoveryFilters() {
    const librarySelect = $("library-filter");
    const channelSelect = $("channel-filter");
    const tagOptions = $("tag-filter-options");
    if (!librarySelect || !channelSelect || !tagOptions) return;
    const libraries = new Map();
    media.forEach((item) => libraries.set(item.library_id || "managed", item.library_name || "Managed media"));
    librarySelect.innerHTML = '<option value="">All libraries</option>' +
      [...libraries].map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join("");
    channelSelect.innerHTML = '<option value="">All channels</option>' +
      channels.filter((channel) => channel.visible).map((channel) => `<option value="${esc(channel.id)}">${esc(channel.name)}</option>`).join("");
    const shortcuts = $("channel-shortcuts");
    const visibleChannels = channels.filter((channel) => channel.visible);
    shortcuts.classList.toggle("hidden", !visibleChannels.length);
    shortcuts.innerHTML = visibleChannels.map((channel) => `<button type="button" class="channel-shortcut${selectedChannel === channel.id ? " active" : ""}" data-channel-shortcut="${esc(channel.id)}">${esc(channel.name)}</button>`).join("");
    tagOptions.innerHTML = tags.map((tag) => `<option value="${esc(tag.name)}"></option>`).join("");
    librarySelect.value = selectedLibrary;
    channelSelect.value = selectedChannel;
    $("tag-match").value = tagMatch;
    renderActiveTagFilters();
  }
  function channelTitles(channel) {
    return (channel.items || []).map(id => mediaById.get(id)).filter(Boolean);
  }

  function spotlightChannel(channel) {
    previewSelection = null;
    filter = "channels";
    selectedChannel = channel.id;
    window.history.replaceState(null, "", "#channels");
    populateDiscoveryFilters();
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function selectPreview(item, channel) {
    previewSelection = { id: item.id, grouped: Boolean(item.episodes), channelId: channel?.id };
    syncSelectedCards();
    renderHero();
  }

  function syncSelectedCards() {
    document.querySelectorAll(".media-card").forEach(card =>
      card.classList.toggle("is-featured", !featuredHidden && card.dataset.id === previewSelection?.id));
  }

  function carouselPositions() {
    return new Map([...document.querySelectorAll(".card-slider")]
      .map(slider => [slider.dataset.carouselKey || slider.id, slider.scrollLeft]));
  }
  function render() {
    if (featuredHidden) previews?.thumbnail(null);
    const positions = modern ? null : carouselPositions();
    const photoTab = Boolean(photoBrowser && filter === "photo");
    const searching = query.length > 0 || (!photoTab && facetActive()),
      home = filter === "all" && !searching;
    document.body.classList.toggle(
      "browse-mode",
      !home || failed || !titles.length,
    );
    const channelView = modern && !query && !selectedLibrary && !selectedTags.length &&
      (filter === "channels" || (filter === "all" && selectedChannel));
    const channel = channelView && channels.find(entry => entry.visible && (!selectedChannel || entry.id === selectedChannel)
      && channelTitles(entry).some(queue.isVideo));
    if (modern && channel !== featuredChannel) {
      featuredChannel = channel;
      heroIndex = 0;
    }
    if (!modern) $("hero").classList.toggle("hidden", failed || !home || !titles.length);
    if (modern) {
      document.body.classList.toggle("home-catalog", home);
      for (const id of ["hero-manage", "hero-connect"]) $(id).classList.toggle("hidden", Boolean(media.length));
      $("filter-menu").classList.toggle("hidden", photoTab || failed || !media.length);
      $("active-tag-filters").classList.toggle("hidden", photoTab);
      $("filter-menu").classList.toggle("has-filters", facetActive());
      $("browse-heading").classList.toggle("hidden", home && !failed);
      $("channel-shortcuts").classList.toggle("hidden", filter !== "channels" || !channels.some(channel => channel.visible));
    }
    $("sort-control").classList.toggle(
      "hidden",
      photoTab || home || failed || !titles.length,
    );
    $("browse-title").textContent = photoTab ? names.photo : searching
      ? (query ? `Results for “${query}”` : (modern && channel?.name) || "Filtered library")
      : names[filter];
    if ($("browse-eyebrow")) $("browse-eyebrow").textContent = searching
      ? "FIND SOMETHING GREAT"
      : filter === "favorites"
        ? "SAVED FOR A GOOD NIGHT"
        : home
          ? "MAKE YOURSELF AT HOME"
          : "EXPLORE YOUR LIBRARY";
    $("empty-state").classList.add("hidden");
    $("search-results").classList.toggle("hidden", photoTab || !searching);
    const continuing = Object.keys(progress)
      .sort(
        (a, b) => (progress[b].timestamp || 0) - (progress[a].timestamp || 0),
      )
      .filter((id) => progress[id].percent > 2 && progress[id].percent < 95)
      .map((id) => media.find((m) => m.id === id))
      .filter(Boolean);
    row("continue-watching", continuing, home, true);
    const list = titles.filter(saved);
    row("favorites", list, !searching && (home || filter === "favorites"));
    for (const [name, category] of [
      ["movies", "movie"],
      ["series", "series"],
      ["music", "music"],
      ["videos", "video"],
      ["collections", "hub"],
    ])
      row(
        name,
        titles.filter((m) => m.category === category),
        !searching && (home || filter === category),
      );
    if (photoBrowser) {
      if (photoTab || (home && photos.length)) {
        const needle = query.toLocaleLowerCase();
        photoBrowser.render(photos, {
          overview: home,
          search: query,
          route: photoTab ? photoBrowser.route() : null,
          matches: needle ? item => searchableText(item).includes(needle) : undefined,
        });
      }
      $("photo-overview-heading").classList.toggle("hidden", !home);
    } else {
      const photoHost = $("photos-albums"); photoHost.innerHTML = "";
      if (photos.length) {
        const libraries = [...new Map(photos.map(photo => [photo.library_id, photo.library_name || "Photos"])).entries()];
        photoHost.innerHTML = `<div class="photo-management"><label>Library <select id="photo-library-select">${libraries.map(([id,name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join("")}</select></label><input id="photo-folder-name" class="form-input" placeholder="New folder name"><button id="photo-create-folder" class="btn-info" type="button">Create folder</button><input id="photo-destination" class="form-input" placeholder="Destination folder (for selected photos)"><button id="photo-move-selected" class="btn-info" type="button">Move selected</button><span id="photo-manage-status" role="status"></span></div>`;
        $("photo-create-folder").onclick = async () => { const libraryId=$("photo-library-select").value, name=$("photo-folder-name").value.trim(); if(!name)return; try { await requestJSON(`/api/admin/libraries/${encodeURIComponent(libraryId)}/create-directory`,{method:"POST",body:{name}}); $("photo-manage-status").textContent=`Created ${name}. Rescan the library to see the empty folder.`; $("photo-folder-name").value=""; } catch(error){$("photo-manage-status").textContent=error.message;} };
        $("photo-move-selected").onclick = async () => { const selected=[...document.querySelectorAll(".photo-select:checked")].map(input=>media.find(photo=>photo.id===input.value)).filter(Boolean); if(!selected.length){$("photo-manage-status").textContent="Select photos to move.";return;} const libraryId=$("photo-library-select").value; if(selected.some(photo=>photo.library_id!==libraryId)){ $("photo-manage-status").textContent="Selected photos must belong to the chosen library.";return;} const directory=$("photo-destination").value.trim(); try { for(const photo of selected) await requestJSON(`/api/admin/media/${encodeURIComponent(photo.id)}/move`,{method:"POST",body:{directory}}); $("photo-manage-status").textContent=`Moved ${selected.length} photo${selected.length===1?"":"s"}.`; await load(); } catch(error){$("photo-manage-status").textContent=error.message;} };
      }
      const albums = new Map();
      photos.forEach(item => { const key = `${item.library_name || "Photos"}/${String(item.relative_path || item.filename).split("/").slice(0,-1).join("/")}`; if (!albums.has(key)) albums.set(key, []); albums.get(key).push(item); });
      for (const [name, items] of albums) {
        const group = document.createElement("section");
        group.className = "photo-album";
        group.innerHTML = `<header><h3>${esc(name.split("/").filter(Boolean).pop() || "Library root")}</h3><button type="button" class="btn-info">Open album (${items.length})</button></header><div class="${modern ? "card-grid" : "photo-grid"}"></div>`;
        group.querySelector("button").onclick = () => {
          const first = items[0];
          const folder = String(first.relative_path || first.filename).split("/").slice(0, -1).join("/");
          const recursive = photos.filter(photo => photo.library_id === first.library_id &&
            (!folder || String(photo.relative_path || photo.filename).startsWith(folder + "/")))
            .sort((a,b) => String(a.relative_path || a.filename).localeCompare(String(b.relative_path || b.filename)));
          openGallery(recursive, first.id);
        };
        const slider = group.querySelector("div");
        slider.dataset.carouselKey = `album:${name}`;
        for (const item of items) {
          const card = createCard(item);
          const check = document.createElement("input");
          check.type = "checkbox";
          check.className = "photo-select";
          check.value = item.id;
          check.setAttribute("aria-label", `Select ${item.filename} to move`);
          card.querySelector(".card-thumbnail").appendChild(check);
          slider.appendChild(card);
        }
        photoHost.appendChild(group);
      }
    }
    $("photos-section").classList.toggle("hidden", photoBrowser
      ? failed || (!photoTab && (!home || !photos.length))
      : !photos.length || (modern && searching) || (filter !== "all" && filter !== "photo"));
    const channelHost = $("channels-page"); channelHost.innerHTML = "";
    channels.filter(channel => channel.visible).forEach(channel => {
      const items = channelTitles(channel);
      if (!items.length) return;
      const section = document.createElement("section"); section.className = "channel-preview";
      section.innerHTML = `<header><div><h3>${esc(channel.name)}</h3><p>${esc(channel.description || "")}</p></div>${modern ? '<button class="shelf-link channel-link" type="button">View channel</button>' : ""}</header><div class="${modern ? "card-grid" : "channel-preview-row"}"></div>`;
      const slider = section.querySelector(modern ? ".card-grid" : ".channel-preview-row");
      slider.dataset.carouselKey = `channel:${channel.id}`;
      const scope = modern ? { id: channel.id, items: queue.ordered(items) } : undefined;
      for (const item of items) slider.appendChild(createCard(item, false, scope));
      section.querySelector(".channel-link")?.addEventListener("click", () => spotlightChannel(channel));
      channelHost.appendChild(section);
    });
    $("channels-section").classList.toggle("hidden", !channels.length || (modern && searching) || (filter !== "all" && filter !== "channels"));
    row(
      "history",
      history
        .map((h) => media.find((m) => m.id === h.id))
        .filter(Boolean)
        .slice(0, 20),
      home,
    );
    let visible =
      filter === "favorites"
        ? list
        : filter === "all"
          ? modern && searching && !selectedTags.length ? [...titles, ...photos] : titles
          : filter === "photo" ? photos : filter === "channels" ? channels.flatMap(channelTitles) : titles.filter((m) => m.category === filter);
    if (queue && selectedChannel && !photoTab) {
      const selected = channels.find(entry => entry.visible && entry.id === selectedChannel);
      const allowed = new Set(visible.flatMap(episodes).map(item => item.id));
      if (selected) visible = channelTitles(selected).filter(item => allowed.has(item.id));
    }
    if (photoTab && query) {
      visible = visible.filter(item => searchableText(item).includes(query.toLocaleLowerCase()));
    } else if (searching) {
      visible = visible.filter(matchesDiscovery);
      $("search-grid").innerHTML = "";
      sorted(visible).forEach((item) =>
        $("search-grid").appendChild(createCard(item)),
      );
    }
    if (queue) {
      const homeOrder = ["movie", "series", "music", "video", "hub"];
      const orderedTitles = home
        ? [...visible].sort((a, b) => homeOrder.indexOf(a.category) - homeOrder.indexOf(b.category))
        : sorted(visible);
      const results = orderedTitles.flatMap(item => episodes(item).filter(entry => !searching || episodeMatchesFilters(entry)));
      browseQueue = queue.ordered(results);
      $("create-search-channel")?.classList.toggle("hidden", failed || !searching || photoTab || !browseQueue.length);
      $("browse-shuffle").classList.toggle("hidden", photoTab || !browseQueue.some(queue.isVideo));
      previewTitles = (home ? featured : orderedTitles).filter(item => episodes(item).some(queue.isPlayable));
      if (!browseQueue.some(item => item.id === previewSelection?.id) &&
          !orderedTitles.some(item => item.id === previewSelection?.id)) previewSelection = null;
      syncSelectedCards();
      renderHero();
    }
    if (!modern) updateSliders(positions);
    $("browse-count").textContent = photoTab
      ? `${visible.length} ${visible.length === 1 ? "photo" : "photos"}`
      : `${visible.length} ${modern && searching ? (visible.length === 1 ? "result" : "results") : (visible.length === 1 ? "title" : "titles")}${home && !modern ? " in your collection" : ""}`;
    if (failed)
      empty(
        "Your library couldn’t load",
        "Check your connection and try again.",
        true,
      );
    else if (photoTab || (modern && !media.length && home))
      return setActiveNavigation(searching);
    else if (modern && !visible.length)
      empty(
        searching ? "No results" : filter === "favorites" ? "My List is empty" : `No ${names[filter].toLowerCase()} yet`,
        searching ? "Try another search or clear a filter." : filter === "favorites" ? "Save titles using the + button." : "",
        true,
      );
    else if (!modern && !titles.length)
      empty(
        "Your cinema starts with you",
        "Add your first movie, show or song using Manage library below.",
        false,
      );
    else if (!visible.length)
      empty(
        searching
          ? "No matches this time"
          : filter === "favorites"
            ? "Make room for your favorites"
            : "More good things to come",
        searching
          ? "Try another title, filename, description, genre, tag or channel."
          : filter === "favorites"
            ? "Tap + on any title to save it here for later."
            : "There are no titles in this category yet.",
        true,
      );
    setActiveNavigation(searching && !photoTab);
  }
  function setActiveNavigation(searching) {
    document.querySelectorAll(".nav-link[data-filter]").forEach((link) => {
      const active = !searching && link.dataset.filter === filter;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    $("mobile-search").classList.toggle("active", searching);
  }
  function tabFromURL() {
    return photoBrowser?.route() ? "photo" : window.location.hash.slice(1);
  }

  function navigate(next, { fromHistory = false, route } = {}) {
    const wasPhotos = Boolean(photoBrowser && filter === "photo");
    const toPhotos = Boolean(photoBrowser && next === "photo");
    if (toPhotos && fromHistory && wasPhotos && route) {
      const current = photoBrowser.locationState();
      if (current.folder === route.folder && current.tag === route.tag && current.search === route.search) {
        photoBrowser.syncViewer();
        return;
      }
    }
    if (wasPhotos && !window.SanflixPhotoViewer?.isOpen()) photoBrowser.rememberPosition();
    if (wasPhotos && fromHistory) window.SanflixPhotoViewer?.close();
    previewSelection = null;
    heroIndex = 0;
    filter = names[next] ? next : "all";
    if (toPhotos && fromHistory && !route) {
      route = { search: "" };
      photoBrowser.writeRoute(route, { replace: true });
    }
    if (!fromHistory) {
      if (toPhotos) {
        route ||= photoBrowser.locationState();
        photoBrowser.writeRoute(route);
      } else if (wasPhotos) {
        const url = photoBrowser.routeURL(window.location.href, null);
        url.hash = filter;
        window.history.pushState(null, "", url);
        window.history.scrollRestoration = "auto";
      } else window.history?.replaceState?.(null, "", "#" + filter);
    }
    query = toPhotos ? route?.search || "" : "";
    $("search-input").value = query;
    if (queue && filter !== "channels" && selectedChannel) {
      selectedChannel = "";
      populateDiscoveryFilters();
    }
    setSearch(Boolean(query), false);
    render();
    if (toPhotos) {
      window.history.scrollRestoration = "manual";
      photoBrowser.restorePosition(fromHistory);
      photoBrowser.syncViewer();
    } else window.scrollTo?.({ top: 0, behavior: "instant" });
  }

  function renderSearch() {
    const state = filter === "photo" && photoBrowser?.route();
    if (state) photoBrowser.writeRoute({ ...state, search: query }, { replace: true });
    render();
  }
  function setSearch(open, focus = true) {
    $("search-container").classList.toggle("active", open);
    $("search-toggle").setAttribute("aria-expanded", String(open));
    $("search-input").tabIndex = open ? 0 : -1;
    if (open && focus) $("search-input").focus();
  }
  function heroOptions() {
    if (featuredChannel) return channelTitles(featuredChannel).filter(queue.isVideo);
    return modern ? previewTitles : featured;
  }

  function moveFeatured(direction, automatic = false) {
    const items = heroOptions();
    if (items.length < 2) return;
    if (previewSelection) {
      const index = items.findIndex(item => episodes(item).some(episode => episode.id === previewSelection.id));
      if (index >= 0) heroIndex = index;
      previewSelection = null;
      syncSelectedCards();
    }
    heroIndex = (heroIndex + direction + items.length) % items.length;
    renderHero(automatic);
  }

  function stopFeaturedRotation() {
    clearTimeout(featuredTimer);
    featuredTimer = null;
  }

  function setFeaturedPaused(paused) {
    featuredPaused = paused;
    const button = $("hero-rotation");
    const label = paused ? "Resume featured rotation" : "Pause featured rotation";
    button.dataset.paused = String(paused);
    button.setAttribute("aria-label", label);
    button.title = label;
    scheduleFeaturedRotation();
  }

  function scheduleFeaturedRotation(restart = false) {
    if (!modern || document.hidden || failed || featuredHidden || featuredPaused || !document.body.classList.contains("home-catalog") ||
        previewTitles.length < 2 || featuredHovered || $("hero").contains(document.activeElement)) {
      stopFeaturedRotation();
      return;
    }
    if (featuredTimer !== null && !restart) return;
    stopFeaturedRotation();

    featuredTimer = setTimeout(() => {
      featuredTimer = null;
      if (titleActions.isOpen() || document.querySelector(overlaySelector)) {
        scheduleFeaturedRotation();
        return;
      }
      moveFeatured(1, true);
    }, featuredInterval);
  }

  function renderHero(automatic = false) {
    const selectedFile = previewSelection && mediaById.get(previewSelection.id);
    const selected = selectedFile && (previewSelection.grouped ? listTitle(selectedFile) : selectedFile);
    const channel = selected ? channels.find(entry => entry.id === previewSelection.channelId) : featuredChannel;
    const items = heroOptions();
    if (heroIndex >= items.length) heroIndex = 0;
    const item = selected || items[heroIndex];
    const channelQueue = channel ? queue.ordered(channelTitles(channel)) : undefined;
    const scoped = item && inPlaybackScope(item, channelQueue || browseQueue);
    const target = item && playable(scoped.length ? { episodes: scoped } : item);
    const hero = $("hero");
    let spotlightChanged = false;
    if (modern) {
      hero.classList.toggle("hidden", failed || (featuredHidden && Boolean(item)) ||
        (!item && (Boolean(media.length) || filter !== "all" || Boolean(query))));
      $("featured-reveal")?.classList.toggle("hidden", failed || !featuredHidden || !item);
    }
    previews?.feature(featuredHidden ? null : target, Boolean(selected));
    if (!item) {
      if (modern) {
        lastSpotlight = null;
        hero.classList.remove("has-feature");
        $("hero-bg").style.backgroundImage = "";
        $("hero-title").textContent = media.length ? "Library" : "Your library is empty";
        $("hero-kicker").classList.add("hidden");
        $("hero-meta").replaceChildren();
        $("hero-description").textContent = media.length ? "" : "Add a file or connect a folder on this server.";
        for (const id of ["hero-play", "hero-info", "hero-save", "hero-tags", "hero-pagination", "hero-channel"]) $(id).classList.add("hidden");
      }
      if (modern) scheduleFeaturedRotation();
      return;
    }
    if (modern) {
      hero.classList.add("has-feature");
      $("hero-title").parentElement.setAttribute("aria-live", automatic ? "off" : "polite");
      $("hero-kicker").classList.remove("hidden");
      $("hero-play").classList.remove("hidden");
      const save = $("hero-save");
      const tagButton = $("hero-tags");
      save.classList.remove("hidden");
      tagButton.classList.remove("hidden");
      save.innerHTML = icon(saved(item) ? "check" : "plus") + "<span>Save to</span>";
      save.setAttribute("aria-pressed", String(saved(item)));
      save.onclick = event => openDestinationPicker(item, event.currentTarget);
      tagButton.onclick = () => titleActions.toggleTags(tagButton, target, browseTagOptions(item, target));
      $("hero-info").classList.toggle("hidden", Boolean(!selected && channel && !selectedChannel));
      $("hero-channel").classList.toggle("hidden", Boolean(selected) || !channel || Boolean(selectedChannel));
      $("hero-channel").onclick = () => spotlightChannel(channel);
      const spotlight = `${selected ? "preview" : channel?.id || ""}:${target.id}`;
      if (spotlight !== lastSpotlight) {
        spotlightChanged = true;
        lastSpotlight = spotlight;
        const copy = $("hero-title").parentElement;
        copy.getAnimations?.().forEach(animation => animation.cancel());
        if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
          copy.animate?.([{ opacity: 0.58, transform: "translateY(5px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 240, easing: "ease-out" });
      }
    }
    const art = target.backdrop || item.backdrop || target.thumbnail || item.thumbnail || item.poster;
    $("hero-bg").style.backgroundImage = art ? `url("${pathURL("/", art)}")` : "";
    const channelSpotlight = !selected && channel;
    $("hero-title").textContent = channelSpotlight?.name || titleFor(item);
    $("hero-badge").textContent =
      modern ? (selected ? "Preview" : channelSpotlight ? "Featured channel" : "Featured") : item.category === "series"
        ? "SERIES SPOTLIGHT"
        : item.category === "music"
          ? "TURN IT UP"
          : "TONIGHT’S SPOTLIGHT";
    $("hero-meta").innerHTML = (channelSpotlight ? [titleFor(item), ...metadata(item)] : metadata(item))
      .map((t) => `<span>${esc(t)}</span>`)
      .join("");
    $("hero-description").textContent =
      channelSpotlight?.description || item.description || (modern ? item.metadata?.description || item.embedded_metadata?.description || "" :
      (item.category === "series"
        ? "Find your next obsession. Settle in and let the story unfold."
        : item.category === "music"
          ? "A little louder. A little closer. Your soundtrack starts here."
          : "The big-screen feeling, right where you are. Make tonight a movie night."));
    $("hero-play").innerHTML = icon("play") + playLabel(target);
    $("hero-play").disabled = false;
    $("hero-info").disabled = false;
    $("hero-play").onclick = () => play(item, channelQueue);
    $("hero-info").onclick = event => openModal(item, channelQueue, event.currentTarget);
    $("hero-position").textContent =
      `${String(heroIndex + 1).padStart(2, "0")} / ${String(items.length).padStart(2, "0")}`;
    const hideNavigation = Boolean(selected) || items.length < 2;
    if (modern) {
      $("hero-pagination").classList.remove("hidden");
      for (const id of ["hero-position", "hero-prev", "hero-next"]) $(id).classList.toggle("hidden", hideNavigation);
      $("hero-rotation").classList.toggle("hidden", !document.body.classList.contains("home-catalog") || previewTitles.length < 2);
      scheduleFeaturedRotation(spotlightChanged);
    } else $("hero-pagination").classList.toggle("hidden", hideNavigation);
  }
  function updateModalFavorite() {
    if (!modalItem) return;
    const selected = saved(modalItem);
    $("modal-fav").innerHTML = icon(selected ? "check" : "plus") + esc(myListName());
    $("modal-fav").setAttribute("aria-pressed", String(selected));
    $("modal-fav").setAttribute("aria-label", modern ? "Save to lists and channels" :
      `${selected ? "Remove from" : "Add to"} ${myListName()}`);
  }
  function renderDetailChannels(item) {
    const ids = new Set(episodes(item).map(episode => episode.id));
    const assigned = channels.filter(channel => channel.visible && channel.items?.some(id => ids.has(id)));
    $("detail-channels").classList.toggle("hidden", !assigned.length);
    $("modal-tags").innerHTML = assigned.map(channel => `<button type="button" class="modal-tag-chip" data-detail-channel="${esc(channel.id)}">${esc(channel.name)}</button>`).join("");
    $("modal-tags").onclick = event => {
      const button = event.target.closest("[data-detail-channel]");
      const channel = assigned.find(entry => entry.id === button?.dataset.detailChannel);
      if (channel) {
        closeModal(false);
        spotlightChannel(channel);
        ($("hero").classList.contains("hidden") ? $("content") : $("hero-info")).focus();
      }
    };
  }
  function retainRenamedState(oldId, newId) {
    if (oldId === newId) return;
    readState();
    favorites = [...new Set(favorites.map(id => id === oldId ? newId : id))];
    // Write back every stored position, including ones the resume setting currently hides.
    const positions = readStore("sanflix_progress", {});
    if (positions[oldId]) {
      positions[newId] = positions[oldId];
      delete positions[oldId];
    }
    history = history.map(entry => entry.id === oldId ? { ...entry, id: newId } : entry);
    writeStore("sanflix_favorites", favorites);
    writeStore("sanflix_progress", positions);
    progress = readProgress();
    writeStore("sanflix_history", history);
  }
  function setupFilename(item, target, items) {
    const reveal = $("browse-rename-reveal");
    const form = $("browse-rename-form");
    const field = $("browse-filename");
    const cancel = $("browse-rename-cancel");
    const submit = form.querySelector('[type="submit"]');
    const status = $("browse-rename-status");
    const filename = target.filename || target.file?.split("/").at(-1) || "";
    reveal.disabled = target.library_writable === false || !filename;
    reveal.title = target.library_writable === false ? "This library is read-only" : "Rename file";
    reveal.setAttribute("aria-label", reveal.disabled ? filename : `Rename file ${filename}`);
    $("browse-filename-value").textContent = filename;
    status.textContent = "";
    field.disabled = cancel.disabled = submit.disabled = false;
    const edit = (editing, focus = true) => {
      form.classList.toggle("hidden", !editing);
      reveal.classList.toggle("hidden", editing);
      field.value = filename;
      if (!focus) return;
      if (editing) {
        field.focus();
        const dot = filename.lastIndexOf(".");
        field.setSelectionRange(0, dot > 0 ? dot : filename.length);
      } else reveal.focus({ preventScroll: true });
    };
    edit(false, false);
    reveal.onclick = () => { status.textContent = ""; edit(true); };
    cancel.onclick = () => edit(false);
    form.onkeydown = event => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!submit.disabled) edit(false);
      }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const nextName = field.value.trim();
      if (submit.disabled || !nextName) return;
      if (nextName === filename) return edit(false);
      status.textContent = "";
      field.disabled = cancel.disabled = submit.disabled = true;
      try {
        const updated = await requestJSON(`/api/admin/media/${encodeURIComponent(target.id)}/rename`, {
          method: "POST", body: { filename: nextName },
        });
        retainRenamedState(target.id, updated.id);
        if (previewSelection?.id === target.id) previewSelection.id = updated.id;
        await load();
        if (modalItem === item) {
          const file = mediaById.get(updated.id) || updated;
          const title = item.episodes ? listTitle(file) : file;
          const scope = items?.map(entry => entry.id === target.id ? file : entry);
          if (returnFocus?.id === item.id) returnFocus.id = title.id;
          renderModal(title, scope);
          $("browse-rename-status").textContent = "File renamed.";
          reveal.focus({ preventScroll: true });
        }
      } catch (error) {
        if (modalItem === item) {
          status.textContent = error.message;
          field.disabled = cancel.disabled = submit.disabled = false;
          field.focus();
        }
      }
    };
  }
  function browseTagOptions(item, target) {
    return {
      getTags: () => tags,
      onChanged() {
        if (item.id === target.id) item.tags = target.tags;
        const file = mediaById.get(target.id);
        if (file) file.tags = target.tags;
      },
      onCommit() {
        populateDiscoveryFilters();
        if (modern) render();
      },
    };
  }

  function setupDetailTags(item, target) {
    titleActions.bindTagSummary({
      row: $("browse-tag-assigned"), reveal: $("browse-tag-reveal"),
      status: $("browse-manage-status"),
    }, target, {
      ...browseTagOptions(item, target),
      active: () => modalItem === item,
      onPaint: modern ? undefined : assigned => {
        const chips = assigned.map(tag => `<span class="modal-tag-chip">${esc(tag.name)}</span>`);
        chips.push(...(item.channels || []).map(channel => `<span class="modal-tag-chip channel">${esc(channel.name)}</span>`));
        $("modal-tags").innerHTML = chips.join("");
        $("modal-tags").classList.toggle("hidden", !chips.length);
      },
    });
  }
  async function setupDetailUpscale(target, items) {
    if (!detailUpscale) return;
    const request = ++detailUpscaleRequest;
    detailUpscale.reset();
    if (isPhoto(target) || target.media_type === "audio" || !target.file) return;
    try {
      const endpoint = `/api/stream-info/${encodeURIComponent(target.id)}`;
      let info = await requestJSON(endpoint);
      const saved = readStore("sanflix_audio_tracks", {})[target.id];
      if (info.audio_tracks?.some(track => track.index === saved) && saved !== info.selected_audio_index) {
        info = await requestJSON(`${endpoint}?audio=${saved}`).catch(() => info);
      }
      if (request !== detailUpscaleRequest) return;
      detailUpscale.set({
        id: target.id, audio: info.selected_audio_index, variant: info.upscale_1080,
        play: () => play(target, items, false, { upscale: true }),
      });
    } catch (_) { /* Details remains usable when stream metadata is unavailable. */ }
  }

  function openModal(item, items, origin = document.activeElement) {
    returnFocus = { node: origin, id: origin?.closest(".media-card")?.dataset.id,
      slider: origin?.closest(gridSelector) };
    titleActions.close(false);
    $("detail-modal").classList.remove("hidden");
    $("detail-modal").scrollTop = 0;
    document.body.classList.add("modal-open");
    $("browse-surface")?.setAttribute("inert", "");
    renderModal(item, items);
    $("modal-close").focus({ preventScroll: true });
  }
  function renderModal(item, items) {
    modalItem = item;
    const scope = inPlaybackScope(item, items || browseQueue);
    const target = modern ? playable(scope.length ? { episodes: scope } : item) : item;
    setupDetailUpscale(playable(target), items);
    previews?.detail($("modal-backdrop"), target);
    $("modal-technical-details").open = !modern;
    $("modal-title").textContent = titleFor(item);
    $("modal-category").textContent = modern
      ? ({ movie: "Movie", series: "Series", music: "Music", photo: "Photo", hub: "Collection" }[item.category] || "Video")
      : item.category === "series" ? "A LITTLE MORE TO LOOK FORWARD TO" : "IN YOUR COLLECTION";
    const art = target.backdrop || item.backdrop || target.thumbnail || item.thumbnail || item.poster;
    const backdrop = $("modal-backdrop");
    backdrop.style.backgroundImage = art ? `url("${pathURL("/", art)}")` : "";
    const poster = $("modal-poster");
    if (poster) {
      poster.classList.toggle("hidden", !item.poster);
      $("modal-body").classList.toggle("has-poster", Boolean(item.poster));
      if (item.poster) poster.src = pathURL("/", item.poster);
    }
    $("modal-meta").textContent = metadata(item).join(" · ");
    $("modal-description").textContent = item.description || item.metadata?.description || item.embedded_metadata?.description ||
      (modern ? "" : item.episodes ? `${item.episodes.length} episodes in your library. Choose a season below, or continue where you left off.`
        : "Ready when you are. Play now or save this title to My List.");
    $("modal-facts").innerHTML = factsMarkup(titleFacts(item));
    setupDetailTags(item, target);
    const titleField = $("modal-title");
    if (modern) {
      renderDetailChannels(item);
      setupFilename(item, target, items);
    }
    else {
    titleField.contentEditable = "true"; titleField.title = "Edit filename, then press Enter";
    titleField.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); titleField.blur(); } };
    titleField.onblur = async () => { const typed = titleField.textContent.trim(); if (!typed || typed === displayTitle(item)) return; const ext = (item.filename || "").match(/\.[^.]+$/)?.[0] || ""; const filename = typed.endsWith(ext) ? typed : typed + ext; try { await requestJSON(`/api/admin/media/${encodeURIComponent(item.id)}/rename`, {method:"POST",headers:Sanflix.csrfHeaders(),body:{filename}}); item.filename = filename; item.title = typed.replace(/\.[^.]+$/, ""); item.display_title = item.title; await load(); titleField.textContent = item.title; $("browse-manage-status").textContent = "Filename updated."; } catch(error) { titleField.textContent = displayTitle(item); $("browse-manage-status").textContent = error.message; } };
    }
    const technical = technicalFacts(target);
    $("modal-technical").innerHTML = factsMarkup(modern ? technical.slice(1) : technical);
    $("modal-play").innerHTML = icon("play") + playLabel(target);
    $("modal-play").onclick = () => play(item, items);
    $("modal-fav").onclick = event => modern ? openDestinationPicker(item, event.currentTarget) : toggleFavorite(item);
    updateModalFavorite();
    $("modal-download").onclick = () => {
      window.location.href = `/download/${encodeURIComponent(playable(target).id)}`;
    };
    $("modal-share").onclick = () => window.SanflixShare?.open(playable(target));
    const show = item.category === "series" && item.show;
    $("modal-episodes").classList.toggle("hidden", !show);
    if (show) {
      const full =
        titles.find((m) => m.show?.toLowerCase() === item.show.toLowerCase()) ||
        item;
      const seasons = [
        ...new Set(episodes(full).map((ep) => ep.season || 1)),
      ].sort((a, b) => a - b);
      $("season-select").innerHTML = seasons
        .map((n) => `<option value="${Number(n)}">Season ${Number(n)}</option>`)
        .join("");
      $("season-select").value = String(playable(target).season || seasons[0]);
      $("season-select").onchange = () => renderEpisodes(full, items);
      renderEpisodes(full, items);
    }
  }
  function renderEpisodes(item, items) {
    $("episode-list").innerHTML = "";
    episodes(item)
      .filter((ep) => String(ep.season || 1) === $("season-select").value)
      .forEach((ep) => {
        const button = document.createElement("button");
        button.className = "episode-item";
        const pct = Math.max(0, Math.min(100, progress[ep.id]?.percent || 0));
        button.innerHTML = `<span class="episode-number">${ep.episode || "–"}</span><span class="episode-art">${ep.thumbnail ? `<img src="${pathURL("/", ep.thumbnail)}" alt="" loading="lazy">` : ""}${icon("play")}</span><span class="episode-copy"><strong>${esc(ep.display_title || ep.title)}</strong><span>${esc(durationLabel(ep))}${pct > 2 ? " · Continue watching" : ""}</span>${pct > 2 ? `<span class="episode-progress"><span style="width:${pct}%"></span></span>` : ""}</span>`;
        button.addEventListener("click", () => play(ep, items));
        $("episode-list").appendChild(button);
      });
  }
  function closeModal(restore = true) {
    ++detailUpscaleRequest;
    detailUpscale?.reset();
    previews?.detail(null);
    titleActions.close(false);
    $("detail-modal").classList.add("hidden");
    document.body.classList.remove("modal-open");
    $("browse-surface")?.removeAttribute("inert");
    modalItem = null;
    if (restore) {
      const { node, id, slider } = returnFocus || {};
      (node?.isConnected ? node : cardControl(node, ".card-open", slider, id) || $("content")).focus({ preventScroll: true });
    }
  }
  const sliderControls = new WeakMap();
  function updateSliders(positions) {
    document.querySelectorAll(".card-slider").forEach(slider => {
      const key = slider.dataset.carouselKey || slider.id;
      if (positions?.has(key)) slider.scrollLeft = positions.get(key);
      let update = sliderControls.get(slider);
      if (!update) {
        const controls = document.createElement("div");
        controls.className = "row-controls";
        controls.innerHTML = '<button type="button" aria-label="Previous titles"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><button type="button" aria-label="Next titles"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>';
        const [prev, next] = controls.querySelectorAll("button");
        const move = (direction) => slider.scrollBy?.({
          left: direction * slider.clientWidth * 0.88,
          behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
        });
        prev.onclick = () => move(-1);
        next.onclick = () => move(1);
        update = () => {
          prev.disabled = slider.scrollLeft < 2;
          next.disabled = slider.scrollLeft >= slider.scrollWidth - slider.clientWidth - 2;
          controls.classList.toggle("hidden", prev.disabled && next.disabled);
        };
        slider.addEventListener("scroll", update, { passive: true });
        slider.after(controls);
        sliderControls.set(slider, update);
      }
      update();
    });
  }
  function recentFeatures() {
    const videos = titles.filter(item => episodes(item).some(queue.isVideo));
    const items = videos.length ? videos : titles;
    return items.map(item => {
      const files = episodes(item);
      const modified = Math.max(0, ...files.map(file => Number(file.mtime_ns) / 1e9 || 0));
      const added = Math.max(0, ...files.map(file => Number(file.added_at) || Number(file.mtime_ns) / 1e9 || 0));
      return { item, added, modified };
    }).sort((a, b) => b.added - a.added || b.modified - a.modified).map(({ item }) => item);
  }

  async function load() {
    failed = false;
    $("loading-skeleton").classList.remove("hidden");
    try {
      const data = await requestJSON("/api/media");
      if (!Array.isArray(data)) throw new Error("Invalid library");
      media = data.map(item => isPhoto(item) ? {...item, media_type:"image", category:"photo"} : item);
      photos = media.filter(isPhoto);
      mediaById = new Map(media.map(item => [item.id, item]));
      [tags, channels] = await Promise.all([
        requestJSON("/api/tags").catch(() => []),
        requestJSON("/api/channels").catch(() => []),
      ]);
      if (!Array.isArray(tags)) tags = [];
      if (!Array.isArray(channels)) channels = [];
      populateDiscoveryFilters();
      titles = groupTitles(media.filter(item => !isPhoto(item)));
      readState();
      featured = modern ? recentFeatures() : [...titles]
        .sort(
          (a, b) =>
            Number(Boolean(b.backdrop || b.thumbnail)) -
              Number(Boolean(a.backdrop || a.thumbnail)) ||
            Number(b.category === "movie") - Number(a.category === "movie") ||
            (b.duration_seconds || 0) - (a.duration_seconds || 0),
        )
        .slice(0, 6);
      heroIndex = 0;
      if (!queue) renderHero();
    } catch (_) {
      failed = true;
    }
    $("loading-skeleton").classList.add("hidden");
    $("content").style.display = "";
    if (modern) document.body.classList.add("catalog-ready");
    render();
    if (!failed && filter === "photo") photoBrowser?.syncViewer();
  }
  async function showNetworkLink() {
    const box = $("network-link");
    try {
      const { urls } = await requestJSON("/api/network");
      if (!Array.isArray(urls) || !urls.length) return;
      box.textContent = "On the same Wi-Fi, open ";
      urls.forEach((url, index) => {
        if (index) box.append(" or ");
        const link = document.createElement("a");
        link.href = url;
        link.textContent = url;
        box.append(link);
      });
      box.classList.remove("hidden");
    } catch (_) {}
  }
  function setupResumeSettings() {
    const mode = $("resume-mode");
    const amount = $("resume-amount");
    const unit = $("resume-unit");
    const showSettings = () => {
      const saved = readResumeMemory();
      mode.value = saved.mode;
      amount.value = String(saved.amount);
      unit.value = saved.unit;
      $("resume-limit").classList.toggle("hidden", saved.mode !== "limited");
    };
    const save = () => {
      if (!amount.reportValidity()) return;
      writeResumeMemory({ mode: mode.value, amount: Number(amount.value), unit: unit.value });
      showSettings();
      readState();
      render();
      if (!queue) renderHero();
    };
    mode.addEventListener("change", () => {
      // A half-typed duration should not block choosing Always or Never.
      if (!amount.checkValidity()) amount.value = String(readResumeMemory().amount);
      save();
    });
    amount.addEventListener("change", save);
    unit.addEventListener("change", save);
    showSettings();

    const modal = $("playback-settings-modal");
    if (!modal) return;
    $("playback-settings-button").onclick = () => {
      showSettings();
      modal.classList.remove("hidden");
      mode.focus();
    };
    $("playback-settings-close").onclick = closePlaybackSettings;
    modal.addEventListener("click", event => {
      if (event.target === modal) closePlaybackSettings();
    });
  }
  function closePlaybackSettings() {
    $("playback-settings-modal").classList.add("hidden");
    $("playback-settings-button").closest("details")?.querySelector("summary")?.focus();
  }
  document.addEventListener("DOMContentLoaded", () => {
    if (modern) {
      const gridKey = "sanflix_grid_size";
      const sizeOptions = $("grid-size-options");
      const applyGridSize = () => {
        const stored = readStore(gridKey, {}).size;
        const option = [...sizeOptions.elements].find(input => input.value === stored);
        const size = option?.value || "standard";
        $("catalog").dataset.gridSize = size;
        sizeOptions.querySelector(`[value="${size}"]`).checked = true;
      };
      sizeOptions.addEventListener("change", event => {
        writeStore(gridKey, { size: event.target.value });
        applyGridSize();
      });
      window.addEventListener("storage", event => {
        if (event.key === gridKey || event.key === null) applyGridSize();
        if (event.key === featuredRotationKey || event.key === null) {
          setFeaturedPaused(readStore(featuredRotationKey, {}).paused === true);
        }
        if (event.key === featuredVisibilityKey || event.key === null) {
          featuredHidden = readStore(featuredVisibilityKey, {}).hidden === true;
          if (!featuredHidden) previews?.thumbnail(null);
          syncSelectedCards();
          renderHero();
        }
      });
      for (const id of ["hide-featured", "show-featured"]) {
        $(id)?.addEventListener("click", () => {
          featuredHidden = id === "hide-featured";
          featuredHovered = false;
          writeStore(featuredVisibilityKey, { hidden: featuredHidden });
          if (!featuredHidden) previews?.thumbnail(null);
          syncSelectedCards();
          renderHero();
          $(featuredHidden ? "show-featured" : "hide-featured")?.focus({ preventScroll: true });
        });
      }
      applyGridSize();
      $("hero-rotation").addEventListener("click", () => {
        const paused = !featuredPaused;
        writeStore(featuredRotationKey, { paused });
        setFeaturedPaused(paused);
      });
      setFeaturedPaused(readStore(featuredRotationKey, {}).paused === true);
      previews = window.SanflixPreviews.create(
        $("hero-bg"), $("autoplay-previews"), $("hero-preview-sound"), $("detail-preview-sound"),
      );
      const hero = $("hero");
      const setFeaturedHovered = value => event => {
        if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
        featuredHovered = value;
        scheduleFeaturedRotation();
      };
      hero.addEventListener("pointerenter", setFeaturedHovered(true));
      hero.addEventListener("pointerleave", setFeaturedHovered(false));
      hero.addEventListener("focusin", () => scheduleFeaturedRotation());
      hero.addEventListener("focusout", () => queueMicrotask(scheduleFeaturedRotation));
      document.addEventListener("visibilitychange", () => scheduleFeaturedRotation());
      window.addEventListener("pagehide", stopFeaturedRotation);
      window.addEventListener("pageshow", () => scheduleFeaturedRotation());
      window.addEventListener("sanflix:browse-resumed", () => {
        previews.suspend(false);
        scheduleFeaturedRotation();
      });
      window.addEventListener("sanflix:photo-viewer-open", () => {
        previews.suspend(true);
        stopFeaturedRotation();
      });
      window.addEventListener("sanflix:photo-viewer-close", () => {
        previews.suspend(false);
        scheduleFeaturedRotation();
      });
      $("browse-shuffle").onclick = () => {
        const item = queue.random(browseQueue);
        if (item) play(item, browseQueue, true);
      };
      $("create-search-channel")?.addEventListener("click", event => {
        const anchor = event.currentTarget;
        const alreadyOpen = titleActions.isOpen(anchor);
        titleActions.close(false);
        if (alreadyOpen || !browseQueue.length) return;
        titleActions.openChannelFromResults(anchor, {
          ids: browseQueue.map(item => item.id),
          defaultName: query,
          getChannels: () => channels,
          onAdded(channel, count) {
            populateDiscoveryFilters();
            render();
            notify(`Added ${count} ${count === 1 ? "item" : "items"} to ${channel.name}`);
          },
          onCreated(channel) {
            channels = [...channels.filter(entry => entry.id !== channel.id), channel]
              .sort((a, b) => a.name.localeCompare(b.name));
            populateDiscoveryFilters();
            render();
            notify(`Created ${channel.name}`);
          },
        });
      });
      window.addEventListener("sanflix:catalog-changed", () => {
        photoBrowser?.invalidateTags();
        load();
      });
      $("hero-manage").onclick = () => $("admin-login-link").click();
      $("hero-connect").onclick = () => {
        $("admin-login-link").click();
        document.querySelector('[data-manager-tab="libraries"]')?.click();
      };
      document.addEventListener("keydown", (event) => {
        if (event.key === "/" && !event.ctrlKey && !event.metaKey && event.target instanceof Element &&
            !event.target.closest("input, textarea, select, [contenteditable=true], .modal-overlay") &&
            !document.querySelector(overlaySelector)) {
          event.preventDefault();
          setSearch(true);
        }
      });
    }
    const tabPrefsKey = "sanflix_visible_tabs_v2";
    const tabLinks = [...new Map([...document.querySelectorAll(".nav-link[data-filter],.nav-link[data-tab-key]")].map(link => [link.dataset.filter || link.dataset.tabKey, link])).values()];
    let tabPrefs = {}; try { tabPrefs = JSON.parse(localStorage.getItem(tabPrefsKey) || "{}"); } catch (_) {}
    const tabNamesKey = "sanflix_tab_names_v1";
    let tabNames = {}; try { tabNames = JSON.parse(localStorage.getItem(tabNamesKey) || "{}"); } catch (_) {}
    const options = $("tab-settings-options");
    const setTabLabel = (node, value) => { const label = node.querySelector("span"); if (label) label.textContent = value; else node.textContent = value; };
    tabLinks.forEach(link => {
      const key = link.dataset.filter || link.dataset.tabKey, isRoute = Boolean(link.dataset.filter), defaultName = link.textContent.trim(), links = isRoute ? [...document.querySelectorAll(`.nav-link[data-filter="${key}"]`)] : [...document.querySelectorAll(`.nav-link[data-tab-key="${key}"]`)];
      if (tabNames[key]) links.forEach(node => setTabLabel(node, tabNames[key]));
      const row = document.createElement("div"); row.className = "tab-setting-option";
      row.innerHTML = `<label><input type="checkbox" ${tabPrefs[key] === false ? "" : "checked"}> Show</label><input class="form-input tab-name-input" aria-label="${esc(defaultName)} tab name" maxlength="24" value="${esc(tabNames[key] || defaultName)}">`;
      const checkbox = row.querySelector("input[type=checkbox]");
      checkbox.onchange = () => { tabPrefs[key] = checkbox.checked; localStorage.setItem(tabPrefsKey, JSON.stringify(tabPrefs)); links.forEach(node => node.classList.toggle("hidden", !checkbox.checked)); };
      const nameInput = row.querySelector(".tab-name-input");
      nameInput.oninput = () => { const name = nameInput.value.trim() || defaultName; tabNames[key] = name; if (isRoute) names[key] = name; localStorage.setItem(tabNamesKey, JSON.stringify(tabNames)); links.forEach(node => setTabLabel(node, name)); if (key === "favorites") updateModalFavorite(); };
      options.appendChild(row); links.forEach(node => node.classList.toggle("hidden", tabPrefs[key] === false));
    });
    const closeTabSettings = () => {
      $("tab-settings-modal").classList.add("hidden");
      if (modern) $("tab-settings-button").closest("details")?.querySelector("summary")?.focus();
    };
    $("tab-settings-button").onclick = () => {
      $("tab-settings-modal").classList.remove("hidden");
      if (modern) $("tab-settings-close").focus();
    };
    $("tab-settings-close").onclick = closeTabSettings;
    $("tab-settings-modal").addEventListener("click", event => {
      if (event.target === $("tab-settings-modal")) closeTabSettings();
    });
    setupResumeSettings();
    if (modern) photoBrowser = window.SanflixPhotos?.create($("photos-albums"), {
      onReload: load,
      onNavigate: route => navigate("photo", { route }),
    });
    $("photo-browse-link")?.addEventListener("click", event => {
      event.preventDefault();
      navigate("photo");
    });
    if ($("photo-gallery")) {
      $("gallery-prev").onclick = () => moveGallery(-1); $("gallery-next").onclick = () => moveGallery(1); $("gallery-close").onclick = closeGallery;
      $("gallery-fit").onclick = () => { resetPhotoTransform(); renderGallery(); };
      $("gallery-actual").onclick = () => { galleryScale=1; galleryX=0; galleryY=0; galleryActualSize=true; renderGallery(); };
      $("gallery-zoom-in").onclick = () => zoomPhotoTo(galleryScale*1.25);
      $("gallery-zoom-out").onclick = () => zoomPhotoTo(galleryScale/1.25);
      $("gallery-autoplay").onclick = () => { if (galleryTimer) { clearInterval(galleryTimer); galleryTimer = null; $("gallery-autoplay").textContent = "Play slideshow"; } else { $("gallery-autoplay").textContent = "Pause slideshow"; galleryTimer = setInterval(() => moveGallery(1), 3500); } };
      $("gallery-fullscreen").onclick = async () => { try { if (!document.fullscreenElement) await $("photo-gallery").requestFullscreen(); else await document.exitFullscreen(); } catch (_) {} };
      $("photo-gallery").addEventListener("pointermove", event => { galleryPointer={x:event.clientX,y:event.clientY}; });
      $("photo-gallery").addEventListener("wheel", event => { if (event.deltaY) { event.preventDefault(); zoomPhotoTo(galleryScale*(event.deltaY<0?1.15:1/1.15),event.clientX,event.clientY); } }, {passive:false});
      const pointers = new Map(); let dragPoint = null, pinchDistance = 0;
      const photoImage = $("gallery-image");
      photoImage.addEventListener("pointerdown", event => { photoImage.setPointerCapture(event.pointerId); pointers.set(event.pointerId, {x:event.clientX,y:event.clientY}); if (pointers.size === 1) dragPoint = {x:event.clientX,y:event.clientY,baseX:galleryX,baseY:galleryY}; else if (pointers.size === 2) { const pts=[...pointers.values()]; pinchDistance=Math.hypot(pts[0].x-pts[1].x,pts[0].y-pts[1].y); } });
      photoImage.addEventListener("pointermove", event => { if (!pointers.has(event.pointerId)) return; pointers.set(event.pointerId,{x:event.clientX,y:event.clientY}); if (pointers.size === 2) { const pts=[...pointers.values()], distance=Math.hypot(pts[0].x-pts[1].x,pts[0].y-pts[1].y); if (pinchDistance) galleryScale=Math.max(1,Math.min(5,galleryScale*distance/pinchDistance)); pinchDistance=distance; renderGallery(); } else if (galleryScale>1 && dragPoint) { galleryX=dragPoint.baseX+event.clientX-dragPoint.x; galleryY=dragPoint.baseY+event.clientY-dragPoint.y; renderGallery(); } });
      const releasePointer = event => { pointers.delete(event.pointerId); if (!pointers.size) dragPoint=null; pinchDistance=0; }; photoImage.addEventListener("pointerup",releasePointer); photoImage.addEventListener("pointercancel",releasePointer);
      document.addEventListener("keydown", event => { if ($("photo-gallery").classList.contains("hidden")) return; if (event.key === "Escape") closeGallery(); else if (["ArrowRight", " "].includes(event.key)) { event.preventDefault(); moveGallery(1); } else if (event.key === "ArrowLeft") moveGallery(-1); else if (event.key === "+" || event.key === "=") zoomPhotoTo(galleryScale*1.25); else if (event.key === "-") zoomPhotoTo(galleryScale/1.25); });
    }
    showNetworkLink();
    filter = tabFromURL();
    if (!names[filter]) filter = "all";
    const restoredBrowseState = savedBrowseState();
    if (restoredBrowseState) applyBrowseState(restoredBrowseState);
    if (filter === "photo" && photoBrowser) {
      const route = photoBrowser.route();
      if (route) query = route.search;
      else photoBrowser.writeRoute({ search: query }, { replace: true });
      window.history.scrollRestoration = "manual";
    }
    $("search-input").value = query;
    $("sort-select").value = sort;
    setSearch(Boolean(query || restoredBrowseState?.searchOpen), false);
    document.querySelectorAll(".nav-link[data-filter]").forEach((link) =>
      link.addEventListener("click", (e) => {
        e.preventDefault();
        navigate(link.dataset.filter);
      }),
    );
    window.addEventListener("popstate", () => {
      const route = photoBrowser?.route();
      if (route || (photoBrowser && filter === "photo")) {
        navigate(tabFromURL(), { fromHistory: true, route });
      }
    });
    window.addEventListener("hashchange", () => {
      const next = tabFromURL() || "all";
      if (next !== filter) navigate(next, { fromHistory: Boolean(photoBrowser), route: photoBrowser?.route() });
    });
    window.addEventListener("pageshow", (event) => {
      if (!event.persisted) return;
      previews?.suspend(false);
      const state = savedBrowseState();
      if (!state) return;
      applyBrowseState(state);
      $("search-input").value = query;
      $("sort-select").value = sort;
      setSearch(Boolean(query || state.searchOpen), false);
      populateDiscoveryFilters();
      render();
      restoreBrowsePosition();
    });
    window.addEventListener(
      "scroll",
      () => $("navbar").classList.toggle("scrolled", window.scrollY > 24),
      { passive: true },
    );
    $("search-toggle").addEventListener("click", () => {
      const open = !$("search-container").classList.contains("active");
      if (!open) {
        query = "";
        $("search-input").value = "";
        renderSearch();
      }
      setSearch(open);
    });
    $("mobile-search").addEventListener("click", () => {
      setSearch(true);
      window.scrollTo?.({ top: 0, behavior: "instant" });
    });
    $("search-input").addEventListener("input", () => {
      query = $("search-input").value.trim();
      renderSearch();
    });
    $("search-clear").addEventListener("click", () => {
      query = "";
      $("search-input").value = "";
      renderSearch();
      $("search-input").focus();
    });
    $("search-input").addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        query = "";
        $("search-input").value = "";
        setSearch(false);
        renderSearch();
        $("search-toggle").focus();
      }
    });
    $("sort-select").addEventListener("change", () => {
      sort = $("sort-select").value;
      render();
    });
    $("library-filter").addEventListener("change", () => {
      selectedLibrary = $("library-filter").value;
      render();
    });
    $("channel-filter").addEventListener("change", () => {
      selectedChannel = $("channel-filter").value;
      populateDiscoveryFilters();
      render();
    });
    $("channel-shortcuts").addEventListener("click", (event) => {
      const button = event.target.closest("[data-channel-shortcut]");
      if (!button) return;
      selectedChannel = selectedChannel === button.dataset.channelShortcut ? "" : button.dataset.channelShortcut;
      $("channel-filter").value = selectedChannel;
      populateDiscoveryFilters();
      render();
    });
    $("tag-match").addEventListener("change", () => {
      tagMatch = $("tag-match").value;
      render();
    });
    const addTagFilter = () => {
      const value = $("tag-filter-input").value.trim().toLocaleLowerCase();
      const tag = tags.find((candidate) => candidate.name.toLocaleLowerCase() === value);
      if (!tag) {
        $("tag-filter-input").setCustomValidity("Choose an existing tag from the suggestions.");
        $("tag-filter-input").reportValidity();
        return;
      }
      $("tag-filter-input").setCustomValidity("");
      $("tag-filter-input").value = "";
      if (!selectedTags.includes(tag.id)) selectedTags.push(tag.id);
      renderActiveTagFilters();
      render();
    };
    $("tag-filter-add").addEventListener("click", addTagFilter);
    $("tag-filter-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addTagFilter();
      }
    });
    $("clear-discovery-filters").addEventListener("click", () => {
      selectedLibrary = "";
      selectedChannel = "";
      selectedTags = [];
      tagMatch = "any";
      populateDiscoveryFilters();
      $("tag-filter-input").value = "";
      renderActiveTagFilters();
      render();
    });
    $("hero-prev").addEventListener("click", () => moveFeatured(-1));
    $("hero-next").addEventListener("click", () => moveFeatured(1));
    $("modal-close").addEventListener("click", () => closeModal());
    $("detail-modal").addEventListener("click", (e) => {
      if (e.target === $("detail-modal")) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.defaultPrevented) return;
      if (titleActions.isOpen()) return;
      const selector = ".modal-overlay:not(.hidden)";
      const modal = modern ? [...document.querySelectorAll(selector)].at(-1) : document.querySelector(selector);
      if (!modal) return;
      if (e.key === "Escape" && modal.id === "detail-modal") closeModal();
      if (e.key === "Escape" && modern && modal.id === "tab-settings-modal") closeTabSettings();
      if (e.key === "Escape" && modal.id === "playback-settings-modal") closePlaybackSettings();
      if (e.key === "Tab") {
        const nodes = [
            ...modal.querySelectorAll(
              'button,a[href],input,select,summary,[tabindex="0"]',
            ),
          ].filter((el) => !el.disabled && el.getClientRects().length),
          first = nodes[0],
          last = nodes[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    });
    if (modern) window.addEventListener("sanflix-tv-back", event => {
      if (event.detail === "Escape" && (titleActions.isOpen() || modalItem)) return;
      if (titleActions.isOpen()) titleActions.close();
      else if (modalItem && [...document.querySelectorAll(".modal-overlay:not(.hidden)")].at(-1)?.id === "detail-modal") closeModal();
      else if (filter !== "photo" || !photoBrowser?.back()) return;
      event.preventDefault();
    });
    window.addEventListener("storage", () => {
      readState();
      render();
      if (!queue) renderHero();
      if (modalItem) updateModalFavorite();
    });
    if (!modern) window.addEventListener("resize", () => updateSliders());
    return load().then(restoreBrowsePosition);
  });
})();
