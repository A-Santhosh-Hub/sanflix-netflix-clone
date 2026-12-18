(function () {
  "use strict";
  const { requestJSON, csrfHeaders } = Sanflix;
  document.addEventListener("DOMContentLoaded", setupAdmin);
  function setupAdmin() {
    const esc = Sanflix.escapeHTML;
    let manager = { libraries: [], media: [], tags: [], categories: [], channels: [] };
    let selectedItem = null;
    let previewedMetadata = false;
    let channelOrder = [];
    const loginLink = document.getElementById("admin-login-link");
    const loginModal = document.getElementById("admin-login-modal");
    const loginForm = document.getElementById("admin-login-form");
    const loginStatus = document.getElementById("admin-login-status");
    const password = document.getElementById("admin-password");
    const modal = document.getElementById("admin-modal");
    const form = document.getElementById("admin-upload-form");
    const uploadStatus = document.getElementById("upload-status");
    const category = document.getElementById("upload-category");
    const show = document.getElementById("upload-show");
    const showField = document.getElementById("upload-show-field");
    const submit = document.getElementById("admin-submit-btn");
    const progress = document.getElementById("upload-progress-container");
    if (!loginLink) return;

    function updateShowField() {
      const required = category.value === "series";
      showField.classList.toggle("hidden", !required);
      show.required = required;
      show.disabled = !required;
    }
    category.addEventListener("change", updateShowField);
    updateShowField();
    function api(url, options = {}) {
      const headers = { ...(options.headers || {}), ...csrfHeaders() };
      if (options.body && typeof options.body !== "string") {
        headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(options.body);
      }
      return requestJSON(url, { ...options, headers });
    }
    function status(id, message, error = false) {
      const element = document.getElementById(id);
      if (!element) return;
      element.textContent = message || "";
      element.style.color = error ? "var(--red)" : "";
    }
    function showManagerTab(tab) {
      document.querySelectorAll("[data-manager-tab]").forEach((button) => {
        const active = button.dataset.managerTab === tab;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".manager-panel").forEach((panel) =>
        panel.classList.toggle("hidden", panel.id !== `manager-panel-${tab}`),
      );
      if (tab === "libraries" || tab === "inventory" || tab === "tags" || tab === "channels") loadManager();
    }
    function renderLibraries() {
      const host = document.getElementById("library-list");
      host.innerHTML = manager.libraries.map((library) => {
        const scan = library.scan;
        const scanText = scan ? `${scan.status}: ${scan.indexed || 0} indexed / ${scan.discovered || 0} found` : "Not scanned yet";
        const errors = scan?.errors?.length ? `<details><summary>${scan.errors.length} scan issue${scan.errors.length === 1 ? "" : "s"}</summary><ul>${scan.errors.slice(0, 10).map((error) => `<li>${esc(error)}</li>`).join("")}</ul></details>` : "";
        return `<article class="manager-card" data-library="${esc(library.id)}"><div class="manager-card-copy"><strong>${esc(library.name)}${library.managed ? " · Managed" : ""}</strong><span>${esc(library.path || library.root)} · ${esc(library.content_type)} · ${library.writable ? "Writable" : "Read-only"}</span><span class="manager-scan-state">${esc(scanText)}${scan?.current_file ? ` · ${esc(scan.current_file)}` : ""}</span>${errors}</div><div class="manager-actions"><button class="btn-info" data-library-action="scan" data-id="${esc(library.id)}" ${!library.enabled ? "disabled" : ""}>Scan</button><button class="btn-info" data-library-action="enabled" data-id="${esc(library.id)}">${library.enabled ? "Disable" : "Enable"}</button><button class="btn-info" data-library-action="writable" data-id="${esc(library.id)}">${library.writable ? "Set read-only" : "Allow changes"}</button>${library.managed ? "" : `<button class="btn-info danger-action" data-library-action="remove" data-id="${esc(library.id)}">Remove config</button>`}</div></article>`;
      }).join("") || '<p class="muted">No libraries configured.</p>';
    }
    function renderTags() {
      const category = document.getElementById("tag-category");
      const previous = category.value;
      category.innerHTML = manager.categories.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
      if (manager.categories.includes(previous)) category.value = previous;
      document.getElementById("bulk-tag-select").innerHTML = '<option value="">Choose tag to apply</option>' +
        manager.tags.map((tag) => `<option value="${esc(tag.id)}">${esc(tag.category)} · ${esc(tag.name)}</option>`).join("");
      document.getElementById("tag-list").innerHTML = manager.tags.map((tag) => `<article class="manager-card"><div class="manager-card-copy"><strong><i class="tag-swatch" style="--tag-color:${esc(tag.color)}"></i>${esc(tag.name)}</strong><span>${esc(tag.category)} · ${tag.item_count || 0} items</span><span>${esc(tag.description || "")}</span></div><div class="manager-actions"><button class="btn-info" data-tag-action="edit" data-id="${esc(tag.id)}">Edit</button><button class="btn-info danger-action" data-tag-action="delete" data-id="${esc(tag.id)}">Delete</button></div></article>`).join("") || '<p class="muted">Create tags to organize your media.</p>';
    }
    function renderChannels() {
      const select = document.getElementById("channel-items");
      const selected = new Set([...select.selectedOptions].map((option) => option.value));
      select.innerHTML = manager.media.map((item) => `<option value="${esc(item.id)}">${esc(item.display_title || item.title)} · ${esc(item.filename || "")}</option>`).join("");
      [...select.options].forEach((option) => { option.selected = selected.has(option.value); });
      renderChannelOrder();
      document.getElementById("channel-list").innerHTML = manager.channels.map((channel) => `<article class="manager-card"><div class="manager-card-copy"><strong>${esc(channel.name)}</strong><span>${channel.items.length} items · ${channel.visible ? "Visible" : "Hidden"}</span><span>${esc(channel.description || "")}</span></div><div class="manager-actions"><button class="btn-info" data-channel-action="edit" data-id="${esc(channel.id)}">Edit</button><button class="btn-info danger-action" data-channel-action="delete" data-id="${esc(channel.id)}">Delete</button></div></article>`).join("") || '<p class="muted">Create a channel for a curated collection.</p>';
    }
    function renderChannelOrder() {
      const host = document.getElementById("channel-order-list");
      if (!host) return;
      const selected = new Set([...document.getElementById("channel-items").selectedOptions].map((option) => option.value));
      channelOrder = channelOrder.filter((id) => selected.has(id));
      [...selected].forEach((id) => { if (!channelOrder.includes(id)) channelOrder.push(id); });
      host.innerHTML = channelOrder.map((id, index) => {
        const item = manager.media.find((entry) => entry.id === id);
        if (!item) return "";
        return `<div class="channel-order-row"><span>${index + 1}. ${esc(item.display_title || item.title)}</span><div><button type="button" class="btn-info" data-order-move="up" data-index="${index}" aria-label="Move ${esc(item.title)} up" ${index === 0 ? "disabled" : ""}>↑</button><button type="button" class="btn-info" data-order-move="down" data-index="${index}" aria-label="Move ${esc(item.title)} down" ${index === channelOrder.length - 1 ? "disabled" : ""}>↓</button></div></div>`;
      }).join("") || '<span class="muted">Select media above to add it to this channel.</span>';
    }
    function renderInventory() {
      const query = document.getElementById("inventory-search").value.trim().toLocaleLowerCase();
      const host = document.getElementById("inventory-list");
      const visible = manager.media.filter((item) => `${item.display_title || item.title} ${item.filename} ${item.library_name}`.toLocaleLowerCase().includes(query)).slice(0, 500);
      host.innerHTML = visible.map((item) => `<article class="manager-card inventory-card"><label class="inventory-select"><input type="checkbox" data-inventory-select value="${esc(item.id)}" aria-label="Select ${esc(item.display_title || item.title)}" /></label><div class="manager-card-copy"><strong>${esc(item.display_title || item.title)}</strong><span>${esc(item.filename || "")} · ${esc(item.library_name || "Managed media")} · ${esc(item.size || "")}</span><span>${(item.tags || []).map((tag) => `<i class="tag-swatch" style="--tag-color:${esc(tag.color)}"></i>${esc(tag.name)}`).join(" ") || "No tags"}</span></div><div class="manager-actions"><button class="btn-info" data-media-edit="${esc(item.id)}">Edit details</button></div></article>`).join("") || '<p class="muted">No media items match.</p>';
      if (manager.media.length > visible.length) host.insertAdjacentHTML("beforeend", `<p class="muted">Showing ${visible.length} of ${manager.media.length}. Refine your search to see more.</p>`);
    }
    async function loadManager() {
      try {
        const [libraries, media, tags, categories, channels] = await Promise.all([
          api("/api/admin/libraries"), api("/api/media"), api("/api/admin/tags"),
          api("/api/admin/tag-categories"), api("/api/admin/channels"),
        ]);
        manager = { libraries, media, tags, categories, channels };
        renderLibraries(); renderTags(); renderInventory(); renderChannels();
      } catch (error) {
        status("library-status", error.message, true);
      }
    }
    function setEditorField(id, value) { document.getElementById(id).value = value ?? ""; }
    function showMediaEditor(item) {
      selectedItem = item;
      previewedMetadata = false;
      const metadata = item.metadata || {};
      document.getElementById("media-edit-form").classList.remove("hidden");
      setEditorField("media-edit-id", item.id);
      document.getElementById("media-edit-heading").textContent = item.filename || item.title;
      setEditorField("media-display-title", item.display_title || item.title);
      setEditorField("media-original-title", metadata.original_title);
      setEditorField("media-description", metadata.description || item.description);
      setEditorField("media-year", metadata.year);
      setEditorField("media-genre", Array.isArray(metadata.genre) ? metadata.genre.join(", ") : metadata.genre);
      setEditorField("media-director", metadata.director);
      setEditorField("media-cast", Array.isArray(metadata.cast) ? metadata.cast.join(", ") : metadata.cast);
      setEditorField("media-rating", metadata.content_rating);
      setEditorField("media-language", metadata.language);
      setEditorField("media-artwork", metadata.artwork);
      setEditorField("media-custom", JSON.stringify(metadata.custom || {}, null, 2));
      setEditorField("media-rename", item.filename);
      setEditorField("media-dir-rename", "");
      document.getElementById("metadata-preview").textContent = "";
      const library = manager.libraries.find((entry) => entry.id === item.library_id);
      ["media-rename-btn", "metadata-export-json-btn", "metadata-export-nfo-btn", "metadata-embed-btn"].forEach((id) => {
        document.getElementById(id).disabled = !library?.writable;
      });
      const parentPath = String(item.relative_path || "").split("/").slice(0, -1).join("/");
      const directoryButton = document.getElementById("media-dir-rename-btn");
      directoryButton.disabled = !library?.writable || !parentPath;
      document.getElementById("media-dir-rename").placeholder = parentPath ? `Rename containing directory (${parentPath.split("/").pop()})` : "File is at the library root";
      status("media-edit-status", library?.writable ? "Display title and metadata can be edited." : "This library is read-only. Display title edits are still available.");
      document.getElementById("media-edit-form").scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    function metadataFromForm() {
      let custom;
      try { custom = JSON.parse(document.getElementById("media-custom").value || "{}"); }
      catch (_) { throw new Error("Custom metadata must be valid JSON."); }
      if (!custom || Array.isArray(custom) || typeof custom !== "object") throw new Error("Custom metadata must be a JSON object.");
      const commaList = (id) => document.getElementById(id).value.split(",").map((value) => value.trim()).filter(Boolean);
      return {
        original_title: document.getElementById("media-original-title").value.trim(),
        description: document.getElementById("media-description").value.trim(),
        year: document.getElementById("media-year").value.trim(),
        genre: commaList("media-genre"), director: document.getElementById("media-director").value.trim(),
        cast: commaList("media-cast"), content_rating: document.getElementById("media-rating").value.trim(),
        language: document.getElementById("media-language").value.trim(), artwork: document.getElementById("media-artwork").value.trim(), custom,
      };
    }
    async function previewMetadata() {
      const result = await api(`/api/admin/media/${encodeURIComponent(selectedItem.id)}/metadata/preview`, { method: "POST", body: { ...metadataFromForm(), display_title: document.getElementById("media-display-title").value.trim() } });
      previewedMetadata = true;
      const target = document.getElementById("metadata-preview");
      const conflicts = result.conflicts.length
        ? `${result.conflicts.length} source conflict${result.conflicts.length === 1 ? "" : "s"}: ` + result.conflicts.map((entry) => `${entry.field} (${entry.preferred_source}; ${JSON.stringify(entry.values)})`).join("; ")
        : "No source conflicts.";
      const changes = (result.proposed_changes || []).map((entry) => `${entry.field}: ${JSON.stringify(entry.from)} → ${JSON.stringify(entry.to)}`).join("; ") || "No SANFLIX metadata changes are staged.";
      target.textContent = `${changes} ${conflicts} Source priority: SANFLIX metadata, JSON/NFO sidecar, embedded tags.`;
      return result;
    }
    document.querySelectorAll("[data-manager-tab]").forEach((button) => button.addEventListener("click", () => showManagerTab(button.dataset.managerTab)));
    document.getElementById("library-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await api("/api/admin/libraries", { method: "POST", body: {
          name: document.getElementById("library-name").value,
          path: document.getElementById("library-path").value,
          content_type: document.getElementById("library-type").value,
          writable: document.getElementById("library-writable").checked,
          allow_symlinks: document.getElementById("library-symlinks").checked,
        } });
        event.currentTarget.reset();
        status("library-status", "Library added. Scan it to index its media.");
        await loadManager();
      } catch (error) { status("library-status", error.message, true); }
    });
    document.getElementById("library-list").addEventListener("click", async (event) => {
      const button = event.target.closest("[data-library-action]");
      if (!button) return;
      const id = button.dataset.id, library = manager.libraries.find((entry) => entry.id === id);
      try {
        if (button.dataset.libraryAction === "scan") {
          await api(`/api/admin/libraries/${id}/scan`, { method: "POST", body: {} });
          status("library-status", `Scanning ${library.name}…`);
          const poll = async () => {
            const result = await api(`/api/admin/libraries/${id}/scans?limit=1`);
            if (result.running) { await loadManager(); window.setTimeout(poll, 1800); }
            else { await loadManager(); status("library-status", "Scan finished."); }
          };
          window.setTimeout(poll, 800);
        } else if (button.dataset.libraryAction === "remove") {
          if (!window.confirm(`Remove the “${library.name}” library configuration? Media files will remain on disk.`)) return;
          await api(`/api/admin/libraries/${id}`, { method: "DELETE" });
          await loadManager();
        } else {
          const key = button.dataset.libraryAction;
          const value = key === "enabled" ? !library.enabled : !library.writable;
          await api(`/api/admin/libraries/${id}`, { method: "PATCH", body: { [key]: value } });
          await loadManager();
        }
      } catch (error) { status("library-status", error.message, true); }
    });
    document.getElementById("inventory-search").addEventListener("input", renderInventory);
    document.getElementById("inventory-list").addEventListener("click", (event) => {
      const button = event.target.closest("[data-media-edit]");
      if (!button) return;
      const item = manager.media.find((entry) => entry.id === button.dataset.mediaEdit);
      if (item) showMediaEditor(item);
    });
    document.getElementById("bulk-tag-apply").addEventListener("click", async () => {
      const itemIds = [...document.querySelectorAll("[data-inventory-select]:checked")].map((box) => box.value);
      const tagId = document.getElementById("bulk-tag-select").value;
      if (!itemIds.length || !tagId) { status("tag-status", "Select media items and a tag first.", true); showManagerTab("tags"); return; }
      try { await api("/api/admin/tags/assign", { method: "POST", body: { item_ids: itemIds, tag_ids: [tagId], mode: "add" } }); await loadManager(); status("tag-status", `Applied tag to ${itemIds.length} item${itemIds.length === 1 ? "" : "s"}.`); }
      catch (error) { status("tag-status", error.message, true); }
    });
    document.getElementById("media-edit-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const metadata = metadataFromForm();
        await api(`/api/admin/media/${encodeURIComponent(selectedItem.id)}`, { method: "PATCH", body: { display_title: document.getElementById("media-display-title").value.trim(), metadata } });
        await loadManager();
        selectedItem = manager.media.find((item) => item.id === selectedItem.id) || selectedItem;
        previewedMetadata = false;
        status("media-edit-status", "Media details saved.");
      } catch (error) { status("media-edit-status", error.message, true); }
    });
    document.getElementById("media-rename-btn").addEventListener("click", async () => {
      try {
        if (!window.confirm(`Rename ${selectedItem.filename} on disk? The library must be writable.`)) return;
        const updated = await api(`/api/admin/media/${encodeURIComponent(selectedItem.id)}/rename`, { method: "POST", body: { filename: document.getElementById("media-rename").value } });
        await loadManager();
        showMediaEditor(manager.media.find((item) => item.id === updated.id) || updated);
        status("media-edit-status", "File renamed and catalog references updated.");
      } catch (error) { status("media-edit-status", error.message, true); }
    });
    document.getElementById("media-dir-rename-btn").addEventListener("click", async () => {
      const parentPath = String(selectedItem.relative_path || "").split("/").slice(0, -1).join("/");
      try {
        if (!window.confirm(`Rename the containing directory ${parentPath}? All files inside it will keep their contents.`)) return;
        const libraryId = selectedItem.library_id || "managed";
        await api(`/api/admin/libraries/${libraryId}/rename-directory`, { method: "POST", body: { path: parentPath, name: document.getElementById("media-dir-rename").value } });
        await loadManager();
        status("media-edit-status", "Directory renamed and catalog references updated. Rescan if you use standalone scanning.");
      } catch (error) { status("media-edit-status", error.message, true); }
    });
    document.getElementById("metadata-preview-btn").addEventListener("click", async () => {
      try { await previewMetadata(); } catch (error) { status("media-edit-status", error.message, true); }
    });
    document.getElementById("metadata-import-btn").addEventListener("click", async () => {
      try { await previewMetadata(); const source = document.getElementById("metadata-import-source").value; await api(`/api/admin/media/${encodeURIComponent(selectedItem.id)}/metadata/import`, { method: "POST", body: { source } }); await loadManager(); status("media-edit-status", `Metadata imported from ${source}.`); }
      catch (error) { status("media-edit-status", error.message, true); }
    });
    for (const [id, format] of [["metadata-export-json-btn", "json"], ["metadata-export-nfo-btn", "nfo"]]) {
      document.getElementById(id).addEventListener("click", async () => {
        try { await previewMetadata(); if (!window.confirm(`Write a ${format.toUpperCase()} metadata file beside ${selectedItem.filename}?`)) return; const result = await api(`/api/admin/media/${encodeURIComponent(selectedItem.id)}/metadata/export`, { method: "POST", body: { format } }); status("media-edit-status", `Exported ${result.filename}.`); }
        catch (error) { status("media-edit-status", error.message, true); }
      });
    }
    document.getElementById("metadata-embed-btn").addEventListener("click", async () => {
      try {
        if (!previewedMetadata) await previewMetadata();
        if (!window.confirm("Apply these metadata fields to the media file? SANFLIX will stream-copy the container and will not re-encode video. A sidecar is used if embedded writing is unsupported.")) return;
        const result = await api(`/api/admin/media/${encodeURIComponent(selectedItem.id)}/metadata/apply`, { method: "POST", body: { confirmed: true, metadata: metadataFromForm(), target: "embedded" } });
        status("media-edit-status", `Metadata written as ${result.mode}.`);
      } catch (error) { status("media-edit-status", error.message, true); }
    });
    document.getElementById("media-edit-form").addEventListener("input", (event) => {
      if (event.target.id !== "media-rename" && event.target.id !== "media-dir-rename") previewedMetadata = false;
    });
    document.getElementById("tag-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      try { await api("/api/admin/tags", { method: "POST", body: { name: document.getElementById("tag-name").value, category: document.getElementById("tag-category").value, color: document.getElementById("tag-color").value, description: document.getElementById("tag-description").value } }); event.currentTarget.reset(); document.getElementById("tag-color").value = "#8b7cff"; await loadManager(); status("tag-status", "Tag created."); }
      catch (error) { status("tag-status", error.message, true); }
    });
    document.getElementById("tag-add-category").addEventListener("click", async () => {
      const name = document.getElementById("tag-new-category").value.trim();
      try { await api("/api/admin/tag-categories", { method: "POST", body: { name } }); await loadManager(); document.getElementById("tag-category").value = name; document.getElementById("tag-new-category").value = ""; status("tag-status", "Category added."); }
      catch (error) { status("tag-status", error.message, true); }
    });
    document.getElementById("tag-list").addEventListener("click", async (event) => {
      const button = event.target.closest("[data-tag-action]");
      if (!button) return;
      const tag = manager.tags.find((item) => item.id === button.dataset.id);
      try {
        if (button.dataset.tagAction === "delete") {
          if (!window.confirm(`Delete the “${tag.name}” tag from all items?`)) return;
          await api(`/api/admin/tags/${tag.id}`, { method: "DELETE" });
        } else {
          const name = window.prompt("Tag name", tag.name);
          if (name === null) return;
          const category = window.prompt("Tag category", tag.category);
          if (category === null) return;
          await api(`/api/admin/tags/${tag.id}`, { method: "PATCH", body: { name, category, color: tag.color, description: tag.description } });
        }
        await loadManager();
      } catch (error) { status("tag-status", error.message, true); }
    });
    document.getElementById("channel-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const channelId = document.getElementById("channel-id").value;
      try {
        const body = { name: document.getElementById("channel-name").value, description: document.getElementById("channel-description").value, artwork: document.getElementById("channel-artwork").value, visible: document.getElementById("channel-visible").checked };
        const channel = await api(channelId ? `/api/admin/channels/${channelId}` : "/api/admin/channels", { method: channelId ? "PATCH" : "POST", body });
        const itemIds = [...channelOrder];
        await api(`/api/admin/channels/${channel.id}/items`, { method: "PUT", body: { item_ids: itemIds } });
        event.currentTarget.reset(); document.getElementById("channel-id").value = ""; document.getElementById("channel-visible").checked = true; channelOrder = []; await loadManager(); status("channel-status", "Channel saved.");
      } catch (error) { status("channel-status", error.message, true); }
    });
    document.getElementById("channel-items").addEventListener("change", () => renderChannelOrder());
    document.getElementById("channel-order-list").addEventListener("click", (event) => {
      const button = event.target.closest("[data-order-move]");
      if (!button) return;
      const index = Number(button.dataset.index), next = button.dataset.orderMove === "up" ? index - 1 : index + 1;
      if (next < 0 || next >= channelOrder.length) return;
      [channelOrder[index], channelOrder[next]] = [channelOrder[next], channelOrder[index]];
      renderChannelOrder();
    });
    document.getElementById("channel-new").addEventListener("click", () => { document.getElementById("channel-form").reset(); document.getElementById("channel-id").value = ""; document.getElementById("channel-visible").checked = true; channelOrder = []; renderChannelOrder(); });
    document.getElementById("channel-list").addEventListener("click", async (event) => {
      const button = event.target.closest("[data-channel-action]");
      if (!button) return;
      const channel = manager.channels.find((item) => item.id === button.dataset.id);
      try {
        if (button.dataset.channelAction === "delete") {
          if (!window.confirm(`Delete the “${channel.name}” channel? Media files and catalog items will remain.`)) return;
          await api(`/api/admin/channels/${channel.id}`, { method: "DELETE" });
          await loadManager();
          return;
        }
        document.getElementById("channel-id").value = channel.id;
        setEditorField("channel-name", channel.name); setEditorField("channel-description", channel.description); setEditorField("channel-artwork", channel.artwork); document.getElementById("channel-visible").checked = channel.visible;
        const selected = new Set(channel.items);
        [...document.getElementById("channel-items").options].forEach((option) => { option.selected = selected.has(option.value); });
        channelOrder = [...channel.items];
        renderChannelOrder();
        document.getElementById("channel-form").scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (error) { status("channel-status", error.message, true); }
    });
    loginLink.addEventListener("click", (event) => {
      event.preventDefault();
      password.value = "";
      loginStatus.textContent = "";
      loginModal.classList.remove("hidden");
      password.focus();
    });
    const close = (panel) => {
      panel.classList.add("hidden");
      loginLink.focus();
    };
    document
      .getElementById("admin-login-close")
      .addEventListener("click", () => close(loginModal));
    document
      .getElementById("admin-close")
      .addEventListener("click", () => close(modal));
    [loginModal, modal].forEach((panel) =>
      panel.addEventListener("click", (e) => {
        if (e.target === panel) close(panel);
      }),
    );
    document.addEventListener("keydown", (e) => {
      if (
        e.key === "Escape" &&
        (!loginModal.classList.contains("hidden") ||
          !modal.classList.contains("hidden"))
      ) {
        close(loginModal);
        close(modal);
      }
    });
    loginForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = document.getElementById("admin-login-btn");
      button.disabled = true;
      loginStatus.textContent = "";
      try {
        await requestJSON("/api/admin/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: password.value }),
        });
        password.value = "";
        loginModal.classList.add("hidden");
        modal.classList.remove("hidden");
        document.getElementById("admin-close").focus();
        form.reset();
        updateShowField();
        uploadStatus.textContent = "";
        progress.classList.add("hidden");
        await loadManager();
      } catch (error) {
        loginStatus.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });

    async function waitForCatalog(id) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const scan = await requestJSON("/api/admin/scan-status", {
          cache: "no-store",
        });
        if (scan.error) throw new Error(scan.error);
        const library = await requestJSON("/api/media", { cache: "no-store" });
        if (library.some((item) => item.id === id)) {
          window.location.reload();
          return;
        }
        if (!scan.running)
          throw new Error(
            "The scan finished without this file. Check the server log.",
          );
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      throw new Error(
        "Your upload is saved. Scanning is still running; refresh the library later.",
      );
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      submit.disabled = true;
      uploadStatus.textContent = "Uploading...";
      uploadStatus.style.color = "var(--text-secondary)";
      progress.classList.remove("hidden");
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/admin/upload");
      Object.entries(csrfHeaders()).forEach(([key, value]) =>
        xhr.setRequestHeader(key, value),
      );
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        const percent = Math.round((event.loaded / event.total) * 100) + "%";
        document.getElementById("upload-percent").textContent = percent;
        document.getElementById("upload-bar").style.width = percent;
      };
      xhr.onload = async () => {
        try {
          const result = JSON.parse(xhr.responseText);
          if (xhr.status < 200 || xhr.status >= 300 || !result.success) {
            throw new Error(result.error || "Upload failed.");
          }
          uploadStatus.textContent =
            "Upload saved. Waiting for the library to finish updating...";
          await waitForCatalog(result.id);
        } catch (error) {
          uploadStatus.textContent = error.message;
          uploadStatus.style.color = "var(--red)";
        } finally {
          submit.disabled = false;
        }
      };
      xhr.onerror = () => {
        submit.disabled = false;
        uploadStatus.textContent =
          "Connection lost. Check the library before retrying your upload.";
      };
      xhr.send(new FormData(form));
    });
  }
})();
