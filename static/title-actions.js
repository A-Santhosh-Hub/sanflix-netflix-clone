/* Shared title organization controls for browsing, details, and playback. */
(function (root) {
  "use strict";

  const { escapeHTML: esc, readStore, requestJSON } = root.Sanflix;
  const listName = () => readStore("sanflix_tab_names_v1", {}).favorites || "My List";
  let popup;

  function isOpen(anchor) {
    return Boolean(popup && (!anchor || popup.anchor === anchor));
  }

  function close(restore = true) {
    popup?.close(restore);
  }

  function mount(anchor, markup, options) {
    const panel = document.createElement("section");
    panel.className = "title-action-popover " + (options.className || "");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", options.label);
    panel.innerHTML = markup;
    (options.container || document.body).appendChild(panel);
    anchor.setAttribute("aria-expanded", "true");

    function position() {
      const rect = anchor.getBoundingClientRect();
      const below = rect.bottom + 8;
      const top = below + panel.offsetHeight <= innerHeight ? below : rect.top - panel.offsetHeight - 8;
      panel.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - panel.offsetWidth - 8))}px`;
      panel.style.top = `${Math.max(8, Math.min(top, innerHeight - panel.offsetHeight - 8))}px`;
    }

    const outside = event => {
      if (!event.composedPath().includes(options.trigger) && !panel.contains(event.target) && !anchor.contains(event.target))
        close(false);
    };

    const keys = event => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      } else if (event.key === "Tab") {
        const focusable = [...panel.querySelectorAll("button, input")].filter(node =>
          !node.disabled && !node.closest(".hidden, [hidden]"));
        const first = focusable[0], last = focusable.at(-1);
        if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    };

    popup = {
      anchor,
      close(restore) {
        panel.remove();
        anchor.setAttribute("aria-expanded", "false");
        document.removeEventListener("click", outside);
        document.removeEventListener("keydown", keys);
        document.removeEventListener("scroll", position, true);
        window.removeEventListener("resize", position);
        observer?.disconnect();
        popup = null;
        options.onClose?.();
        if (options.restoreFocus) options.restoreFocus();
        else if (restore) (anchor.isConnected ? anchor : options.fallbackFocus?.())?.focus({ preventScroll: true });
      },
    };
    panel.querySelector(".destination-done").onclick = () => close();
    document.addEventListener("click", outside);
    document.addEventListener("keydown", keys);
    document.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    const observer = "ResizeObserver" in root ? new ResizeObserver(position) : null;
    observer?.observe(panel);
    position();
    return { panel, position };
  }

  function openDestinations(anchor, options) {
    const { ids, getChannels, getSaved, setSaved, onChanged, onNotice, loadChannels } = options;
    let dirty = false;
    let loading = Boolean(loadChannels);
    const { panel, position } = mount(anchor, `
      <header><strong>Save to</strong><button class="text-button destination-done" type="button">Done</button></header>
      <input class="form-input destination-search" type="search" placeholder="Find a channel" aria-label="Find a channel">
      <div class="destination-options"></div>
      <button class="destination-create" type="button"><span aria-hidden="true">＋</span> New channel</button>
      <form class="destination-form hidden"><input class="form-input" type="text" aria-label="Channel name" placeholder="Channel name" maxlength="100" required><button class="btn-info" type="submit">Create</button><button type="button" class="text-button destination-cancel">Cancel</button></form>
      <p class="destination-status" role="status"></p>`, {
      ...options, className: "destination-picker", label: "Save to lists and channels",
      onClose() {
        if (dirty) onChanged?.();
        options.onClose?.();
      },
    });
    const search = panel.querySelector(".destination-search");
    const choices = panel.querySelector(".destination-options");
    const form = panel.querySelector(".destination-form");
    const create = panel.querySelector(".destination-create");
    const status = panel.querySelector(".destination-status");
    const pending = new Set();
    const choiceFor = id => [...choices.querySelectorAll("input")].find(input => input.dataset.destination === id);

    function renderChoices() {
      const activeChoice = document.activeElement?.dataset.destination;
      const query = search.value.trim().toLocaleLowerCase();
      const filtered = getChannels().filter(channel => channel.visible && channel.name.toLocaleLowerCase().includes(query));
      choices.innerHTML = `<label><input type="checkbox" data-destination="my-list" ${getSaved() ? "checked" : ""}><span>${esc(listName())}</span><small>Personal</small></label>` +
        filtered.map(channel => `<label><input type="checkbox" data-destination="${esc(channel.id)}"><span>${esc(channel.name)}</span></label>`).join("") +
        (query && !loading && !filtered.length ? '<p class="muted destination-empty">No matching channels.</p>' : "");
      for (const channel of filtered) {
        const input = choiceFor(channel.id);
        const selected = ids.filter(id => channel.items?.includes(id)).length;
        input.checked = selected === ids.length;
        input.indeterminate = selected > 0 && selected < ids.length;
        input.disabled = loading || pending.has(channel.id);
      }
      create.disabled = loading;
      position();
      if (activeChoice) choiceFor(activeChoice)?.focus({ preventScroll: true });
    }

    function changed() {
      if (panel.isConnected) dirty = true;
      else onChanged?.();
    }

    search.oninput = renderChoices;
    choices.onchange = async event => {
      const input = event.target;
      const id = input.dataset.destination;
      if (id === "my-list") {
        setSaved(input.checked);
        changed();
        return;
      }
      if (loading || !getChannels().some(channel => channel.id === id) || pending.has(id)) return;
      pending.add(id);
      input.disabled = true;
      status.textContent = "";
      try {
        const result = await requestJSON(`/api/admin/channels/${encodeURIComponent(id)}/items`, {
          method: "PATCH", body: { item_ids: ids, mode: input.checked ? "add" : "remove" },
        });
        const channel = getChannels().find(entry => entry.id === id);
        if (channel) channel.items = result.items;
        changed();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        pending.delete(id);
        if (panel.isConnected) {
          const focused = document.activeElement;
          renderChoices();
          if (focused === input || focused === document.body) choiceFor(id)?.focus({ preventScroll: true });
        }
      }
    };

    function showCreate(show) {
      create.classList.toggle("hidden", show);
      form.classList.toggle("hidden", !show);
      position();
      (show ? form.elements[0] : create).focus({ preventScroll: true });
    }

    create.onclick = () => {
      form.elements[0].value = search.value.trim();
      showCreate(true);
    };
    panel.querySelector(".destination-cancel").onclick = () => showCreate(false);
    form.onsubmit = async event => {
      event.preventDefault();
      const name = form.elements[0].value.trim();
      const submit = form.querySelector('[type="submit"]');
      if (!name || submit.disabled) return;
      submit.disabled = true;
      status.textContent = "";
      try {
        const channel = await requestJSON("/api/admin/channels", { method: "POST", body: { name, visible: true, item_ids: ids } });
        const channels = getChannels();
        channels.push(channel);
        channels.sort((a, b) => a.name.localeCompare(b.name));
        changed();
        onNotice?.(`Created ${channel.name}`);
        if (panel.isConnected) {
          search.value = "";
          showCreate(false);
          renderChoices();
          choiceFor(channel.id)?.focus({ preventScroll: true });
        }
      } catch (error) {
        status.textContent = error.message;
        position();
      } finally {
        submit.disabled = false;
      }
    };

    renderChoices();
    choiceFor("my-list").focus({ preventScroll: true });
    if (loadChannels) {
      status.textContent = "Loading channels…";
      loadChannels().then(() => {
        status.textContent = "";
      }).catch(error => {
        status.textContent = error.message;
      }).finally(() => {
        loading = false;
        if (panel.isConnected) renderChoices();
      });
    }
  }

  function openChannelFromResults(anchor, { ids, defaultName, getChannels, onAdded, onCreated }) {
    const { panel, position } = mount(anchor, `
      <header><strong>Add to channel</strong><button class="text-button destination-done" type="button">Cancel</button></header>
      <p class="muted">${ids.length} matching ${ids.length === 1 ? "item" : "items"} will be added in the current order.</p>
      <section class="existing-channels">
        <input class="form-input destination-search" type="search" placeholder="Find a channel" aria-label="Find a channel">
        <div class="destination-options" role="group" aria-label="Existing channels"></div>
      </section>
      <strong class="destination-heading">New channel</strong>
      <form class="destination-form search-channel-form">
        <input class="form-input" type="text" aria-label="Channel name" placeholder="Channel name" maxlength="100" required>
        <button class="btn-play" type="submit">Create</button>
      </form>
      <p class="destination-status" role="status"></p>`, { trigger: anchor, className: "destination-picker results-channel", label: "Add results to a channel" });
    const existing = panel.querySelector(".existing-channels");
    const search = panel.querySelector(".destination-search");
    const choices = panel.querySelector(".destination-options");
    const form = panel.querySelector("form");
    const input = form.querySelector("input");
    const submit = form.querySelector('[type="submit"]');
    const status = panel.querySelector(".destination-status");
    const available = getChannels().filter(channel => channel.visible);
    let adding = false;

    function renderChannels() {
      const text = search.value.trim().toLocaleLowerCase();
      const matches = available.filter(channel => channel.name.toLocaleLowerCase().includes(text));
      choices.innerHTML = matches.map(channel => {
        const count = ids.filter(id => channel.items?.includes(id)).length;
        const complete = count === ids.length;
        const note = complete ? "Already added" : count ? `${count} already added` : "";
        return `<button type="button" data-channel="${esc(channel.id)}" ${complete || adding ? "disabled" : ""}><span>${esc(channel.name)}</span><small>${note}</small></button>`;
      }).join("") || '<p class="muted destination-empty">No matching channels.</p>';
      position();
    }

    existing.classList.toggle("hidden", !available.length);
    search.oninput = renderChannels;
    choices.onclick = async event => {
      const button = event.target.closest("[data-channel]");
      const channel = button && available.find(entry => entry.id === button.dataset.channel);
      if (!channel || adding) return;
      const added = ids.filter(id => !channel.items?.includes(id)).length;
      adding = true;
      renderChannels();
      status.textContent = "";
      try {
        const result = await requestJSON(`/api/admin/channels/${encodeURIComponent(channel.id)}/items`, {
          method: "PATCH", body: { item_ids: ids, mode: "add" },
        });
        channel.items = result.items;
        if (panel.isConnected) close();
        onAdded(channel, added);
      } catch (error) {
        adding = false;
        status.textContent = error.message;
        if (panel.isConnected) renderChannels();
      }
    };

    input.value = defaultName.slice(0, input.maxLength);
    renderChannels();
    (available.length ? search : input).focus({ preventScroll: true });
    if (!available.length) input.select();
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name || submit.disabled) return;
      submit.disabled = true;
      status.textContent = "";
      try {
        const channel = await requestJSON("/api/admin/channels", {
          method: "POST", body: { name, visible: true, item_ids: ids },
        });
        if (panel.isConnected) close();
        onCreated(channel);
      } catch (error) {
        status.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
  }

  const tagWrites = new Map();
  const tagKey = (item, tagId) => JSON.stringify([item.id, tagId]);
  const hasTag = (item, tagId) => (item.tags || []).some(tag => tag.id === tagId);

  function updateAssignment(item, tag, checked) {
    const assigned = (item.tags || []).filter(entry => entry.id !== tag.id);
    item.tags = checked ? [...assigned, tag] : assigned;
  }

  async function setTag(item, tag, checked) {
    const key = tagKey(item, tag.id);
    if (tagWrites.has(key) || hasTag(item, tag.id) === checked) return false;
    const request = requestJSON("/api/admin/tags/assign", {
      method: "POST", body: { item_id: item.id, tag_ids: [tag.id], mode: checked ? "add" : "remove" },
    });
    tagWrites.set(key, checked);
    let saved = false;
    try {
      await request;
      updateAssignment(item, tag, checked);
      saved = true;
      return true;
    } finally {
      tagWrites.delete(key);
      popup?.refreshTags?.(item, tag, saved ? checked : undefined);
    }
  }

  function toggleTags(anchor, item, options) {
    const open = isOpen(anchor);
    close(open);
    if (!open) openTags(anchor, item, options);
  }

  function bindTagSummary({ row, reveal, status }, item, options) {
    const active = options.active || (() => row.isConnected);
    function paint() {
      const assigned = item.tags || [];
      row.innerHTML = assigned.map(tag =>
        `<span class="label-chip">${esc(tag.name)}<button type="button" data-tag-remove="${esc(tag.id)}" aria-label="Remove tag ${esc(tag.name)}">×</button></span>`).join("");
      options.onPaint?.(assigned);
    }

    paint();
    reveal.onclick = () => toggleTags(reveal, item, {
      ...options,
      onChanged() {
        if (active()) paint();
        options.onChanged?.(item);
      },
      onLoaded() {
        if (active()) paint();
        options.onLoaded?.(item);
      },
    });
    row.onclick = async event => {
      const button = event.target.closest("[data-tag-remove]");
      const tag = button && item.tags?.find(entry => entry.id === button.dataset.tagRemove);
      if (!tag) return;
      button.disabled = true;
      status.textContent = "";
      try {
        if (!await setTag(item, tag, false)) return;
        if (active()) {
          const focused = document.activeElement === button || document.activeElement === document.body;
          paint();
          if (focused) reveal.focus({ preventScroll: true });
        }
        options.onChanged?.(item);
        options.onCommit?.(item);
      } catch (error) {
        if (active()) status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    };
    return paint;
  }

  function openTags(anchor, item, options) {
    const { getTags, loadTags, onChanged, onCommit, tagScope = "video" } = options;
    let loading = Boolean(loadTags);
    let creating = false;
    let dirty = false;
    const { panel, position } = mount(anchor, `
      <header><strong>Tags</strong><button class="text-button destination-done" type="button">Done</button></header>
      <input class="form-input destination-search" type="search" placeholder="Find a tag" aria-label="Find a tag">
      <div class="destination-options" role="group" aria-label="Available tags"></div>
      <button class="destination-create" type="button"><span aria-hidden="true">＋</span> New tag</button>
      <form class="destination-form hidden">
        <input class="form-input" aria-label="Tag name" placeholder="Tag name" maxlength="80" required>
        <button class="btn-info" type="submit">Create</button>
        <button class="text-button destination-cancel" type="button">Cancel</button>
      </form>
      <p class="destination-status" role="status"></p>`, {
      ...options, trigger: options.trigger || anchor, className: "destination-picker tags-popover", label: "Tags",
      onClose() {
        if (dirty) onCommit?.(item);
        options.onClose?.();
      },
    });
    const search = panel.querySelector(".destination-search");
    const choices = panel.querySelector(".destination-options");
    const create = panel.querySelector(".destination-create");
    const form = panel.querySelector("form");
    const nameField = form.querySelector("input");
    const submit = form.querySelector('[type="submit"]');
    const status = panel.querySelector(".destination-status");
    const checkboxes = () => [...choices.querySelectorAll("input")];
    const choiceFor = id => checkboxes().find(box => box.value === id);
    const catalog = () => [...new Map([...(item.tags || []), ...getTags()].map(tag => [tag.id, tag])).values()];
    const normalized = value => value.trim().toLocaleLowerCase();

    function syncChoices() {
      for (const box of checkboxes()) {
        const key = tagKey(item, box.value);
        const pending = tagWrites.has(key);
        box.checked = pending ? tagWrites.get(key) : hasTag(item, box.value);
        box.disabled = loading || pending;
      }
    }

    popup.refreshTags = (changed, tag, checked) => {
      if (changed.id !== item.id) return;
      if (changed !== item && checked !== undefined) updateAssignment(item, tag, checked);
      syncChoices();
    };

    function renderChoices() {
      const focus = document.activeElement;
      const focusedTag = choices.contains(focus) ? focus.value : "";
      const scrollTop = choices.scrollTop;
      const query = normalized(search.value);
      const tags = catalog().filter(tag =>
        normalized(tag.name).includes(query) || normalized(tag.category || "").includes(query)
      ).sort((a, b) => a.name.localeCompare(b.name));
      choices.innerHTML = tags.map(tag => `<label><input type="checkbox" value="${esc(tag.id)}"><span>${esc(tag.name)}</span><small>${esc(tag.category)}</small></label>`).join("") ||
        (loading ? "" : `<p class="muted destination-empty">${query ? "No matching tags." : "Create your first tag."}</p>`);
      create.disabled = loading;
      syncChoices();
      choices.scrollTop = scrollTop;
      if (focusedTag) choiceFor(focusedTag)?.focus({ preventScroll: true });
      position();
    }

    function changed() {
      if (panel.isConnected) dirty = true;
      onChanged?.(item);
      if (!panel.isConnected) onCommit?.(item);
    }

    search.oninput = () => {
      choices.scrollTop = 0;
      renderChoices();
    };
    choices.onchange = async event => {
      const input = event.target;
      const tag = catalog().find(entry => entry.id === input.value);
      if (!tag || loading || tagWrites.has(tagKey(item, tag.id))) return;
      const focused = document.activeElement === input;
      input.disabled = true;
      status.textContent = "";
      try {
        if (await setTag(item, tag, input.checked)) changed();
      } catch (error) {
        status.textContent = error.message;
        position();
      } finally {
        if (panel.isConnected) {
          syncChoices();
          if (focused && document.activeElement === document.body) choiceFor(tag.id)?.focus({ preventScroll: true });
        }
      }
    };

    function showCreate(show) {
      create.classList.toggle("hidden", show);
      form.classList.toggle("hidden", !show);
      position();
      (show ? nameField : create).focus({ preventScroll: true });
    }

    create.onclick = () => {
      nameField.value = search.value.trim().slice(0, nameField.maxLength);
      showCreate(true);
    };
    form.querySelector(".destination-cancel").onclick = () => showCreate(false);
    form.onsubmit = async event => {
      event.preventDefault();
      const name = nameField.value.trim();
      if (!name || creating || loading) return;
      creating = submit.disabled = true;
      status.textContent = "";
      try {
        let tag = catalog().find(entry => normalized(entry.name) === normalized(name));
        if (!tag) {
          tag = await requestJSON("/api/admin/tags", {
            method: "POST", body: { name, category: "Custom", ...(tagScope === "photo" ? { scope: tagScope } : {}) },
          });
          getTags().push(tag);
        }
        await setTag(item, tag, true);
        changed();
        if (panel.isConnected) {
          search.value = "";
          showCreate(false);
          renderChoices();
          choiceFor(tag.id)?.focus();
        }
      } catch (error) {
        status.textContent = error.message;
        if (panel.isConnected) renderChoices();
      } finally {
        creating = submit.disabled = false;
      }
    };

    renderChoices();
    search.focus({ preventScroll: true });
    if (loadTags) {
      status.textContent = "Loading tags…";
      loadTags().then(() => {
        status.textContent = "";
        if (panel.isConnected) options.onLoaded?.(item);
      }).catch(error => {
        status.textContent = error.message;
      }).finally(() => {
        loading = false;
        if (panel.isConnected) renderChoices();
      });
    }
  }

  root.SanflixTitleActions = { close, isOpen, listName, openDestinations, openChannelFromResults, bindTagSummary, toggleTags };
})(window);
