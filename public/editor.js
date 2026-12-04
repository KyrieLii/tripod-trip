const $ = (id) => document.getElementById(id);

const icons = {
  plus: "M12 5v14M5 12h14",
  eye: "M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6ZM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
  publish: "M12 16V4m-5 5 5-5 5 5M5 15v5h14v-5",
  image: "M3 4h18v16H3zM3 16l5-5 4 4 4-5 5 6M8 8h.01",
  album: "M4 6h12v13H4zM8 3h12v13M4 15l4-4 3 3 2-2 3 3",
  link: "M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2m2 6a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2",
  list: "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01",
  orderedList: "M10 6h10M10 12h10M10 18h10M4 6h1v4M4 10h2M4 15.5a1.5 1.5 0 0 1 2.5 1L4 19h2.5",
  quote: "M5 7h5v5H7a3 3 0 0 1-2-2.8V7Zm9 0h5v5h-3a3 3 0 0 1-2-2.8V7ZM8 12v3a2 2 0 0 1-2 2M17 12v3a2 2 0 0 1-2 2",
  hr: "M4 12h16",
  undo: "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  redo: "M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13",
  close: "M6 6l12 12M18 6 6 18",
  code: "M8 9l-4 3 4 3M16 9l4 3-4 3M13.5 6l-3 12",
  copy: "M9 9h10v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
};

let journal;
let journals = [];
let headings = [];
let liveEditor;
let liveSnapshot;
let liveSelection = 0;
let liveImageSelected = false;
let liveState = null;
let sourceMode = false;
let sourceAtOpen;
let busy = false;
let revision = 0;
let savedRevision = 0;
let saving;
let saveTimer;
let feedbackTimer;
let insertTarget;
let pendingLinkRange = null;
let scrollRaf = 0;
const selectionKey = "tripod-trip:journal";

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function makeIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icons[name]);
  svg.append(path);
  return svg;
}

function addIcon(node, name) {
  node.prepend(makeIcon(name));
}

async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `请求失败（${response.status}）`);
  }
  return response.json();
}

function journalPath(suffix = "") {
  return `/api/journals/${encodeURIComponent(journal.id)}${suffix}`;
}

function status(state, label) {
  const node = $("save-status");
  node.removeAttribute("title");
  node.dataset.state = state;
  node.textContent = label;
  $("retry-save").hidden = state !== "error";
}

function hideFeedback() {
  clearTimeout(feedbackTimer);
  $("feedback").hidden = true;
  $("feedback-progress").hidden = true;
  $("feedback-progress-bar").style.width = "0%";
}

function feedback(message, { isError = false, autoHide = 0, progress = null } = {}) {
  clearTimeout(feedbackTimer);
  const box = $("feedback");
  const content = $("feedback-content");
  if (!message) {
    hideFeedback();
    return content;
  }
  content.replaceChildren(document.createTextNode(message));
  box.hidden = false;
  box.dataset.state = isError ? "error" : "notice";
  const progressWrap = $("feedback-progress");
  if (typeof progress === "number") {
    progressWrap.hidden = false;
    $("feedback-progress-bar").style.width = `${Math.max(4, Math.min(100, Math.round(progress * 100)))}%`;
  } else {
    progressWrap.hidden = true;
  }
  if (autoHide > 0 && !isError) {
    feedbackTimer = setTimeout(hideFeedback, autoHide);
  }
  return content;
}

function changed() {
  revision += 1;
  status("saving", "正在保存");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => flush().catch(() => {}), 350);
}

async function flush() {
  if (journal && !sourceMode) syncLive();
  clearTimeout(saveTimer);
  if (!journal || savedRevision === revision) return;
  if (saving) return saving;
  saving = (async () => {
    try {
      while (savedRevision < revision) {
        const version = revision;
        await request(journalPath(), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(journal),
        });
        savedRevision = version;
      }
      status("saved", "已保存");
      updateJournalOption();
    } catch (error) {
      status("error", "保存失败");
      $("save-status").title = error.message;
      throw error;
    } finally {
      saving = null;
    }
  })();
  return saving;
}

function updateJournalOption() {
  const entry = journals.find(({ id }) => id === journal.id);
  if (entry) entry.title = journal.title;
  const item = $("journal-list").querySelector(`[data-journal-id="${CSS.escape(journal.id)}"] .journal-item-title`);
  if (item) item.textContent = journal.title.trim() || "未命名游记";
}

function setBusy(value, { lockEditor = true } = {}) {
  busy = value;
  $("sidebar").inert = value;
  $("editor").inert = value && lockEditor;
  $("preview").disabled = value || !journal;
  $("publish").disabled = value || !journal;
  $("new-journal").disabled = value;
  $("welcome-new").disabled = value;
  $("retry-save").disabled = value;
}

function openNav(open) {
  const sidebar = $("sidebar");
  if (open) sidebar.setAttribute("data-open", "");
  else sidebar.removeAttribute("data-open");
  $("toggle-nav").setAttribute("aria-expanded", String(open));
  $("nav-backdrop").hidden = !open;
}

function closeNav() {
  openNav(false);
}

async function exclusive(action, { lockEditor = true } = {}) {
  if (busy) return;
  setBusy(true, { lockEditor });
  try {
    return await action();
  } catch (error) {
    feedback(error.message, { isError: true });
  } finally {
    setBusy(false);
  }
}

function rememberSelection(key, id) {
  try { localStorage.setItem(key, id); } catch {}
}

function rememberedSelection(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function resizeField(node) {
  if (node.tagName !== "TEXTAREA" || !node.isConnected) return;
  node.style.height = "auto";
  node.style.height = `${node.scrollHeight}px`;
}

function bindField(node, value, onInput) {
  node.value = value;
  node.oninput = () => {
    onInput(node.value);
    resizeField(node);
    renderMetaSummary();
    changed();
  };
}

function renderJournalOptions() {
  const list = $("journal-list");
  list.replaceChildren(...journals.map(({ id, title }) => {
    const li = element("li");
    const btn = element("button", "journal-item-btn");
    btn.type = "button";
    btn.setAttribute("role", "option");
    btn.dataset.journalId = id;
    const active = journal?.id === id;
    btn.setAttribute("aria-selected", String(active));
    btn.append(element("span", "journal-item-title", title.trim() || "未命名游记"));
    if (active) btn.append(element("span", "journal-item-dot"));
    btn.addEventListener("click", () => {
      if (journal?.id !== id) switchJournal(id);
      else closeNav();
    });
    li.append(btn);
    return li;
  }));
}

function renderMetaSummary() {
  if (!journal) return;
  const thumb = $("meta-thumb");
  thumb.replaceChildren();
  if (journal.cover) {
    const img = element("img");
    img.src = journal.cover.small || journal.cover.src;
    img.alt = "";
    thumb.append(img);
    thumb.hidden = false;
  } else {
    thumb.hidden = true;
  }
  const parts = [];
  if (journal.place.trim()) parts.push(journal.place.trim());
  if (journal.date.trim()) parts.push(journal.date.trim());
  if (journal.cover && !parts.length) parts.push("已设置封面");
  $("meta-summary-text").textContent = parts.length ? parts.join(" · ") : "添加封面、地点与日期";
}

function setMetaPanelOpen(open) {
  $("meta-panel").hidden = !open;
  $("toggle-meta").setAttribute("aria-expanded", String(open));
  $("meta-toggle-label").textContent = open ? "收起" : "编辑信息";
  if (open) resizeField($("intro"));
}

function renderCover() {
  const photo = journal.cover;
  const media = $("cover-media");
  const dropzone = $("cover-dropzone");
  media.replaceChildren();
  dropzone.dataset.hasCover = photo ? "true" : "false";
  $("cover-empty").hidden = Boolean(photo);
  if (photo) {
    const img = element("img");
    img.id = "cover-image";
    img.fetchPriority = "high";
    img.src = photo.src;
    img.alt = photo.caption || "";
    img.width = photo.width;
    img.height = photo.height;
    media.append(img);
  }
  $("remove-cover").hidden = !photo;
  $("pick-cover").textContent = photo ? "更换封面" : "添加封面";
  addIcon($("pick-cover"), "image");
  renderMetaSummary();
}

const markdownField = $("markdown");

function computeStats(markdown) {
  const textOnly = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/[#>*_`~-]/g, " ");
  const cjk = (textOnly.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (textOnly.match(/[A-Za-z0-9]+/g) || []).length;
  const words = cjk + latin;
  const photoMatches = (markdown.match(/!\[[^\]]*\]\(([^)]+)\)/g) || [])
    .filter((item) => !/emoji-[a-f0-9]+\.png\)/i.test(item));
  const photos = photoMatches.length;
  const minutes = Math.max(1, Math.round(words / 360 + photos * 0.08));
  return { words, photos, chapters: headings.length, minutes };
}

function renderStats() {
  if (!journal) return;
  const { words, photos, chapters, minutes } = computeStats(journal.markdown || "");
  const parts = [`${words.toLocaleString("zh-CN")} 字`, `${photos} 张照片`];
  if (chapters) parts.push(`${chapters} 个章节`);
  if (words > 0 || photos > 0) parts.push(`约 ${minutes} 分钟阅读`);
  $("doc-stats").textContent = parts.join(" · ");
}

function readHeadings(markdown) {
  const result = [];
  let fence;
  let position = 0;
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
    } else if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
    } else {
      const heading = /^ {0,3}##(?:[ \t]+(.*)|$)/.exec(line);
      if (heading) {
        const title = (heading[1] || "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
        result.push({ title: title || "未命名章节", position });
      }
    }
    position += line.length + 1;
  }
  return result;
}

function highlightOutlineIndex(index) {
  $("chapter-list").querySelectorAll(".chapter-link").forEach((link, linkIndex) => {
    if (index === linkIndex) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
}

function updateOutlineSelection() {
  const position = sourceMode ? markdownField.selectionStart : liveSelection;
  const index = headings.findLastIndex((heading) => heading.position <= position);
  highlightOutlineIndex(index);
}

function syncOutlineOnScroll() {
  if (sourceMode || !liveEditor || !headings.length) return;
  const threshold = 170;
  const index = liveEditor.activeHeadingIndex(threshold);
  if (index >= 0) highlightOutlineIndex(index);
}

function showPosition(position, end = position) {
  closeNav();
  if (!sourceMode) {
    liveEditor?.jump(position);
    return;
  }
  markdownField.focus({ preventScroll: true });
  markdownField.setSelectionRange(position, end);
  const style = getComputedStyle(markdownField);
  const mirror = element("div", "caret-mirror");
  mirror.style.width = `${markdownField.clientWidth}px`;
  for (const property of ["font", "padding", "tabSize", "letterSpacing", "wordSpacing", "lineHeight"]) {
    mirror.style[property] = style[property];
  }
  mirror.textContent = markdownField.value.slice(0, position);
  const caret = element("span", "", "\u200b");
  mirror.append(caret);
  document.body.append(mirror);
  markdownField.scrollTop = caret.offsetTop - 2 * parseFloat(style.lineHeight);
  mirror.remove();
  markdownField.scrollIntoView({ block: "nearest" });
  updateOutlineSelection();
}

function renderOutline() {
  const next = sourceMode
    ? readHeadings(markdownField.value)
    : (liveEditor?.headings() || []).map(({ text, pos }) => ({ title: text || "未命名章节", position: pos }));
  const unchanged = next.length === headings.length && next.every((heading, index) => heading.title === headings[index].title);
  headings = next;
  if (!unchanged) {
    $("chapter-list").replaceChildren(...headings.map(({ title }, index) => {
      const item = element("li");
      const link = element("button", "chapter-link");
      link.type = "button";
      const number = element("span", "chapter-number", String(index + 1).padStart(2, "0"));
      number.setAttribute("aria-hidden", "true");
      link.append(number, element("span", "chapter-name", title));
      link.addEventListener("click", () => showPosition(headings[index].position));
      item.append(link);
      return item;
    }));
  }
  $("chapter-count").textContent = headings.length ? `${headings.length}` : "";
  $("outline-empty").hidden = headings.length > 0;
  updateOutlineSelection();
  renderStats();
}

function syncMarkdown(markdown = markdownField.value) {
  if (journal.markdown === markdown) return;
  journal.markdown = markdown;
  renderOutline();
  changed();
}

function syncLive() {
  if (!liveEditor || sourceMode) return;
  const markdown = liveEditor.getMarkdown();
  if (markdown === liveSnapshot) return;
  liveSnapshot = markdown;
  syncMarkdown(markdown);
}

function updateToolbarState(state) {
  liveState = state;
  const active = !sourceMode && state?.active ? state.active : {};
  for (const key of ["heading", "heading3", "bold", "italic", "blockquote", "link", "list", "orderedList"]) {
    const btn = $(`format-${key}`);
    if (btn) btn.setAttribute("aria-pressed", String(Boolean(active[key])));
  }
  $("format-undo").disabled = sourceMode || !state?.canUndo;
  $("format-redo").disabled = sourceMode || !state?.canRedo;
  const captionBtn = $("format-caption");
  captionBtn.hidden = sourceMode || !liveImageSelected;
}

function setSourceMode(value) {
  sourceMode = value;
  closeLinkPopover(false);
  markdownField.hidden = !value;
  $("live-editor").hidden = value;
  const toggleBtn = $("toggle-source");
  toggleBtn.setAttribute("aria-pressed", String(value));
  toggleBtn.textContent = value ? "返回排版" : "源码";
  addIcon(toggleBtn, "code");
  updateToolbarState(liveState);
  $("markdown-hint").textContent = value
    ? "用 ## 划分章节，修改 ![图注](路径) 编辑说明 · ⌘S 保存"
    : "支持粘贴或拖拽照片 · 悬停照片可排序或设封面 · ⌘S 保存";
  renderOutline();
}

function setPhotoAsCover(src) {
  if (!journal) return;
  const photo = journal.photos.find((item) => item.src === src);
  if (!photo) {
    feedback("当前照片不支持设为封面。", { isError: true });
    return;
  }
  journal.cover = { ...photo };
  renderCover();
  changed();
  feedback("已将该照片设为游记封面。", { autoHide: 2600 });
}

async function destroyLive() {
  const previous = liveEditor;
  liveEditor = undefined;
  liveSelection = 0;
  liveImageSelected = false;
  liveState = null;
  liveSnapshot = undefined;
  if (previous) await previous.destroy();
  $("live-editor").replaceChildren();
}

async function mountLive() {
  try {
    await destroyLive();
    const { createLiveEditor } = await import("/live-editor.js");
    liveEditor = await createLiveEditor($("live-editor"), {
      markdown: journal.markdown,
      getPhoto: (src) => journal.photos.find((photo) => photo.src === src),
      onChange: syncLive,
      onSelection: (nextState) => {
        liveSelection = nextState.from;
        liveImageSelected = nextState.image === true;
        if (!sourceMode) {
          updateOutlineSelection();
          updateToolbarState(nextState);
        }
      },
      onPasteImages: (files) => importImages(Array.from(files), { journal, live: liveEditor }),
      onAppendAlbumPhotos: (albumTarget) => pickImages({ live: liveEditor, albumAppend: albumTarget }),
      onSetCover: setPhotoAsCover,
      onRequestLink: (state) => openLinkPopover(state),
    });
    // Loading plain Markdown may normalize its serialization. Wait for a real edit before saving.
    liveSnapshot = liveEditor.getMarkdown();
    setSourceMode(false);
  } catch (error) {
    await destroyLive();
    markdownField.value = journal.markdown;
    sourceAtOpen = journal.markdown;
    setSourceMode(true);
    feedback(`无法打开排版编辑器，已切换到 Markdown 源码。 ${error.message}`, { isError: true });
  }
}

async function toggleSource() {
  await exclusive(async () => {
    if (!sourceMode) {
      syncLive();
      markdownField.value = journal.markdown;
      sourceAtOpen = journal.markdown;
      setSourceMode(true);
    } else if (liveEditor && journal.markdown === sourceAtOpen) {
      setSourceMode(false);
    } else {
      await mountLive();
    }
  });
  if (!busy) {
    if (sourceMode) markdownField.focus({ preventScroll: true });
    else liveEditor?.focus();
  }
}

async function renderJournal(next) {
  const { id, title, place, date, intro, cover, markdown, photos } = next;
  journal = { id, title, place, date, intro, cover, markdown, photos };
  revision = 0;
  savedRevision = 0;
  rememberSelection(selectionKey, journal.id);
  const address = new URL(location.href);
  if (address.searchParams.get("journal") !== journal.id) {
    address.searchParams.set("journal", journal.id);
    history.replaceState(history.state, "", address);
  }
  renderJournalOptions();
  $("welcome").hidden = true;
  $("editor").hidden = false;
  setMetaPanelOpen(false);
  document.querySelector(".chapters-nav").hidden = false;
  for (const key of ["place", "date", "title", "intro"]) {
    bindField($(key), journal[key], (value) => { journal[key] = value; });
    resizeField($(key));
  }
  markdownField.value = journal.markdown;
  markdownField.setSelectionRange(0, 0);
  markdownField.scrollTop = 0;
  renderCover();
  await mountLive();
  renderStats();
  status("saved", "已保存");
  window.scrollTo({ top: 0, behavior: "instant" });
}

function selection() {
  return { start: markdownField.selectionStart, end: markdownField.selectionEnd };
}

function editMarkdown(text, { start, end }, selectStart = text.length, selectEnd = selectStart) {
  markdownField.focus({ preventScroll: true });
  markdownField.setSelectionRange(start, end);
  if (!document.execCommand("insertText", false, text)) {
    markdownField.setRangeText(text, start, end, "end");
  }
  markdownField.setSelectionRange(start + selectStart, start + selectEnd);
  syncMarkdown();
  updateOutlineSelection();
}

function blockSpacing({ start, end }) {
  const before = markdownField.value.slice(0, start);
  const after = markdownField.value.slice(end);
  return {
    prefix: before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : "",
    suffix: after.startsWith("\n\n") ? "" : (after.startsWith("\n") ? "\n" : "\n\n"),
  };
}

function newChapter() {
  if (busy) return;
  closeNav();
  if (!sourceMode) {
    applyFormat("chapter");
    return;
  }
  const range = selection();
  const { prefix, suffix } = blockSpacing(range);
  const title = "新章节";
  editMarkdown(`${prefix}## ${title}${suffix}`, range, prefix.length + 3, prefix.length + 3 + title.length);
}

function wrapSelection(before, after, placeholder) {
  const range = selection();
  const chosen = markdownField.value.slice(range.start, range.end);
  const content = chosen || placeholder;
  editMarkdown(before + content + after, range, before.length, before.length + content.length);
}

function prefixLines(prefix) {
  const { start, end } = selection();
  const value = markdownField.value;
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = end > lineStart && value[end - 1] === "\n" ? end - 1 : value.indexOf("\n", end);
  const stop = lineEnd === -1 ? value.length : lineEnd;
  const selected = value.slice(lineStart, stop);
  const text = selected ? selected.split("\n").map((line) => prefix + line).join("\n") : prefix;
  editMarkdown(text, { start: lineStart, end: stop });
}

/* Inline Link Popover */
function openLinkPopover(state) {
  if (busy || !journal) return;
  const popover = $("link-popover");
  const urlInput = $("link-url");
  const textInput = $("link-text");
  const removeBtn = $("link-remove");

  if (sourceMode) {
    pendingLinkRange = selection();
    const chosen = markdownField.value.slice(pendingLinkRange.start, pendingLinkRange.end);
    urlInput.value = /^https?:\/\//i.test(chosen) ? chosen : "https://";
    textInput.value = /^https?:\/\//i.test(chosen) ? "" : chosen;
    removeBtn.hidden = true;
  } else {
    const info = state || liveEditor?.getSelectionState() || {};
    pendingLinkRange = null;
    urlInput.value = info.linkHref || "https://";
    textInput.value = info.selectedText || "";
    removeBtn.hidden = !info.linkHref;
  }

  popover.hidden = false;
  urlInput.focus();
  urlInput.select();
}

function closeLinkPopover(restoreFocus = true) {
  const popover = $("link-popover");
  if (popover.hidden) return;
  popover.hidden = true;
  if (restoreFocus) {
    if (sourceMode) markdownField.focus({ preventScroll: true });
    else liveEditor?.focus();
  }
}

function submitLinkPopover(event) {
  event.preventDefault();
  const href = $("link-url").value.trim();
  const text = $("link-text").value.trim();
  if (!href || !/^https?:\/\/[^/]|^mailto:[^@]+@[^@]+|^#|^\/(?!\/)/i.test(href)) {
    $("link-url").focus();
    feedback("请输入有效的链接地址（以 https:// 开头）。", { isError: true });
    return;
  }
  closeLinkPopover(false);
  if (sourceMode) {
    const range = pendingLinkRange || selection();
    const label = text || href;
    editMarkdown(`[${label}](${href})`, range);
  } else {
    liveEditor?.format("link", { href, text });
    syncLive();
  }
}

function pickImages(target) {
  if (busy) return;
  insertTarget = { ...target, journal };
  const picker = $("file-picker");
  picker.multiple = !target.cover;
  picker.value = "";
  picker.click();
}

async function toImageBlob(bitmap, limit, type, quality) {
  const ratio = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
  canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("浏览器无法处理图片。");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  if (!blob) throw new Error("无法编码图片。");
  return { blob, width: canvas.width, height: canvas.height };
}

async function uploadPhoto(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const large = await toImageBlob(bitmap, 2000, "image/webp", .88);
    const small = await toImageBlob(bitmap, 800, "image/webp", .8);
    const upload = (body) => request("/api/media", {
      method: "POST",
      headers: { "Content-Type": body.type },
      body,
    });
    const { src } = await upload(large.blob);
    return { src, small: (await upload(small.blob)).src, width: large.width, height: large.height, caption: "" };
  } finally {
    bitmap.close();
  }
}

function reportImport(result, firstFailure) {
  if (result.failed) {
    const details = firstFailure?.message ? `（${firstFailure.message}）` : "";
    feedback(`已导入 ${result.added} 张图片，${result.failed} 张失败${details}。可重新选取失败的图片。`, { isError: true });
  } else if (result.added > 0) {
    feedback(`已导入 ${result.added} 张图片。`, { autoHide: 3200 });
  }
}

function makeAlbumId() {
  return `a${Math.random().toString(36).slice(2, 7)}`;
}

async function importImages(files, target) {
  const imageFiles = files.filter((file) => file.type.startsWith("image/"));
  if (!imageFiles.length || !target || target.journal !== journal || busy) return;
  if (!target.cover && (target.live ? target.live !== liveEditor || sourceMode : !sourceMode)) return;
  const queue = target.cover ? [imageFiles[0]] : imageFiles;
  const uploaded = await exclusive(async () => {
    const photos = [];
    let firstFailure;
    for (const [index, file] of queue.entries()) {
      feedback(`正在导入图片 ${index + 1} / ${queue.length}…`, { progress: index / queue.length });
      try {
        photos.push(await uploadPhoto(file));
      } catch (error) {
        firstFailure ??= error;
      }
    }
    return { photos, firstFailure };
  });
  if (!uploaded) return;
  const { photos, firstFailure } = uploaded;
  if (photos.length && target.cover) {
    journal.cover = photos[0];
    renderCover();
    changed();
    $("pick-cover").focus();
  } else if (photos.length) {
    journal.photos.push(...photos);
    if (target.live) {
      try {
        if (target.albumAppend) {
          liveEditor.appendToAlbum(photos, target.albumAppend);
        } else if (target.album) {
          liveEditor.insertAlbum(photos, makeAlbumId());
        } else {
          liveEditor.insertPhotos(photos);
        }
        syncLive();
        liveEditor.focus();
      } catch (error) {
        journal.photos.splice(-photos.length);
        feedback(`无法插入图片。 ${error.message}`, { isError: true });
        return;
      }
    } else {
      const { prefix, suffix } = blockSpacing(target.range);
      const albumTag = target.album ? ` "album=${makeAlbumId()}"` : "";
      const links = photos.map(({ src }) => `![](${src}${albumTag})`).join("\n\n");
      editMarkdown(prefix + links + suffix, target.range);
    }
  }
  reportImport({ added: photos.length, failed: queue.length - photos.length }, firstFailure);
  try {
    await flush();
  } catch {
    feedback("图片已加入当前草稿。保存失败，请重试保存。", { isError: true });
  }
}

async function switchJournal(id) {
  await exclusive(async () => {
    try {
      await flush();
      const next = await request(`/api/journals/${encodeURIComponent(id)}`);
      hideFeedback();
      await renderJournal(next);
      closeNav();
    } catch (error) {
      throw new Error(`无法切换游记。 ${error.message}`);
    }
  });
}

async function newJournal() {
  const created = await exclusive(async () => {
    await flush();
    const next = await request("/api/journals", { method: "POST" });
    journals.push({ id: next.id, title: next.title });
    hideFeedback();
    await renderJournal(next);
    closeNav();
    return next;
  });
  if (created) {
    $("title").focus();
    $("title").select();
  }
}

async function preview() {
  if (!journal || busy) return;
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  await exclusive(async () => {
    try {
      await flush();
      if (tab) {
        tab.location.replace(journalPath("/preview"));
      } else {
        const output = feedback("浏览器拦截了预览窗口。");
        const link = element("a", "", "打开本地预览");
        link.href = journalPath("/preview");
        link.target = "_blank";
        link.rel = "noopener";
        output.append(link);
      }
    } catch (error) {
      tab?.close();
      throw new Error(`无法打开预览。 ${error.message}`);
    }
  });
}

async function publish() {
  await exclusive(async () => {
    feedback("正在保存并生成静态展示册…");
    await flush();
    const { url, directory } = await request(journalPath("/publish"), { method: "POST" });
    const output = feedback("发布完成。");
    const link = element("a", "", "打开已发布展示册");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    const dirLabel = element("span", "", "部署目录：");
    const dirCode = element("code", "", directory);
    const copyBtn = element("button", "button compact", "复制目录");
    copyBtn.type = "button";
    addIcon(copyBtn, "copy");
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(directory);
        copyBtn.textContent = "已复制";
        setTimeout(() => {
          copyBtn.textContent = "复制目录";
          addIcon(copyBtn, "copy");
        }, 1600);
      } catch {}
    });
    output.append(link, dirLabel, dirCode, copyBtn);
    $("feedback").scrollIntoView({ block: "nearest" });
  });
}

async function load() {
  setBusy(true);
  try {
    journals = await request("/api/journals");
    renderJournalOptions();
    const requested = new URLSearchParams(location.search).get("journal");
    const stored = rememberedSelection(selectionKey);
    const selected = journals.find(({ id }) => id === requested)
      || journals.find(({ id }) => id === stored)
      || journals[0];
    if (selected) {
      await renderJournal(await request(`/api/journals/${encodeURIComponent(selected.id)}`));
    } else {
      $("welcome-title").textContent = "新建第一篇游记";
      $("welcome-detail").textContent = "用章节、段落和照片记录一趟旅程。";
      $("welcome-new").hidden = false;
      status("empty", "暂无游记");
    }
  } catch (error) {
    $("welcome-title").textContent = "无法载入游记";
    $("welcome-detail").textContent = error.message;
    $("reload").hidden = false;
    status("empty", "载入失败");
  } finally {
    setBusy(false);
  }
}

/* Wire icons */
addIcon($("preview"), "eye");
addIcon($("publish"), "publish");
addIcon($("new-journal"), "plus");
addIcon($("new-chapter"), "plus");
addIcon($("format-undo"), "undo");
addIcon($("format-redo"), "redo");
addIcon($("format-blockquote"), "quote");
addIcon($("format-link"), "link");
addIcon($("format-list"), "list");
addIcon($("format-orderedList"), "orderedList");
addIcon($("format-hr"), "hr");
addIcon($("pick-images"), "image");
addIcon($("pick-album"), "album");
addIcon($("toggle-source"), "code");
$("feedback-close").append(makeIcon("close"));
document.querySelector(".cover-empty-icon")?.append(makeIcon("image"));

/* Navigation & Drawer */
$("toggle-nav").addEventListener("click", () => {
  openNav(!$("sidebar").hasAttribute("data-open"));
});
$("nav-backdrop").addEventListener("click", closeNav);
$("feedback-close").addEventListener("click", hideFeedback);

/* Metadata panel */
$("toggle-meta").addEventListener("click", () => {
  setMetaPanelOpen($("meta-panel").hidden);
});

/* Title Enter -> jump directly into editor body */
$("title").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    if (sourceMode) markdownField.focus();
    else liveEditor?.focusStart();
  }
});

/* Cover Dropzone */
const coverDropzone = $("cover-dropzone");
coverDropzone.addEventListener("click", (event) => {
  if (event.target.closest("button") || journal?.cover) return;
  pickImages({ cover: true });
});
let coverDragDepth = 0;
coverDropzone.addEventListener("dragenter", (event) => {
  if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
  event.preventDefault();
  coverDragDepth += 1;
  coverDropzone.dataset.dragging = "true";
});
coverDropzone.addEventListener("dragover", (event) => {
  if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
  event.preventDefault();
});
coverDropzone.addEventListener("dragleave", () => {
  coverDragDepth = Math.max(0, coverDragDepth - 1);
  if (!coverDragDepth) delete coverDropzone.dataset.dragging;
});
coverDropzone.addEventListener("drop", (event) => {
  coverDragDepth = 0;
  delete coverDropzone.dataset.dragging;
  const files = Array.from(event.dataTransfer?.files || []).filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  importImages(files, { cover: true, journal });
});

/* Writing Pane Drag & Drop */
const writingPane = $("writing-pane");
let paneDragDepth = 0;
writingPane.addEventListener("dragenter", (event) => {
  if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
  event.preventDefault();
  paneDragDepth += 1;
  writingPane.dataset.dragging = "true";
});
writingPane.addEventListener("dragover", (event) => {
  if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
  event.preventDefault();
});
writingPane.addEventListener("dragleave", () => {
  paneDragDepth = Math.max(0, paneDragDepth - 1);
  if (!paneDragDepth) delete writingPane.dataset.dragging;
});
writingPane.addEventListener("drop", (event) => {
  paneDragDepth = 0;
  delete writingPane.dataset.dragging;
  if (!sourceMode) return; // ProseMirror handles live drop directly with exact cursor position!
  const files = Array.from(event.dataTransfer?.files || []).filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  importImages(files, { journal, range: selection() });
});

/* Global shortcuts */
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!$("link-popover").hidden) {
      closeLinkPopover(true);
      return;
    }
    if ($("sidebar").hasAttribute("data-open")) {
      closeNav();
      $("toggle-nav").focus();
    }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (journal && !busy) {
      if (!sourceMode) syncLive();
      flush()
        .then(() => feedback("已保存到本地草稿。", { autoHide: 1800 }))
        .catch(() => {});
    }
  }
});

/* Keep focus inside editor when clicking formatting buttons */
document.querySelector(".format-actions")?.addEventListener("mousedown", (event) => {
  if (event.target.closest("button")) event.preventDefault();
});

$("new-journal").addEventListener("click", newJournal);
$("welcome-new").addEventListener("click", newJournal);
$("reload").addEventListener("click", () => window.location.reload());
$("new-chapter").addEventListener("click", newChapter);
$("retry-save").addEventListener("click", () => flush().catch(() => {}));
$("preview").addEventListener("click", preview);
$("publish").addEventListener("click", publish);
$("pick-cover").addEventListener("click", () => pickImages({ cover: true }));
$("remove-cover").addEventListener("click", () => {
  journal.cover = null;
  changed();
  renderCover();
  $("pick-cover").focus();
});
$("file-picker").addEventListener("change", (event) => {
  const target = insertTarget;
  insertTarget = null;
  importImages(Array.from(event.target.files), target);
  event.target.value = "";
});

/* Source Markdown interactions */
markdownField.addEventListener("paste", (event) => {
  if (!journal || busy) return;
  const files = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  importImages(files, { journal, range: selection() });
});
markdownField.addEventListener("input", () => syncMarkdown());
markdownField.addEventListener("select", updateOutlineSelection);
markdownField.addEventListener("click", updateOutlineSelection);
markdownField.addEventListener("keyup", updateOutlineSelection);

const formatBold = () => wrapSelection("**", "**", "粗体");
const formatItalic = () => wrapSelection("*", "*", "斜体");
const sourceFormats = {
  heading: () => prefixLines("## "),
  heading3: () => prefixLines("### "),
  bold: formatBold,
  italic: formatItalic,
  blockquote: () => prefixLines("> "),
  link: () => openLinkPopover(),
  list: () => prefixLines("- "),
  orderedList: () => prefixLines("1. "),
  hr: () => {
    const range = selection();
    const { prefix, suffix } = blockSpacing(range);
    editMarkdown(`${prefix}---${suffix}`, range);
  },
};

function applyFormat(action) {
  if (busy) return;
  if (action === "link") {
    openLinkPopover();
    return;
  }
  if (sourceMode) {
    sourceFormats[action]?.();
  } else {
    liveEditor?.format(action);
    syncLive();
  }
}

for (const action of ["undo", "redo", "heading", "heading3", "bold", "italic", "blockquote", "link", "list", "orderedList", "hr"]) {
  $(`format-${action}`)?.addEventListener("click", () => applyFormat(action));
}
$("toggle-source").addEventListener("click", toggleSource);
$("format-caption").addEventListener("click", () => applyFormat("caption"));
$("pick-images").addEventListener("click", () => pickImages(sourceMode ? { range: selection() } : { live: liveEditor }));
$("pick-album").addEventListener("click", () => pickImages(sourceMode ? { range: selection(), album: true } : { live: liveEditor, album: true }));

$("link-popover").addEventListener("submit", submitLinkPopover);
$("link-cancel").addEventListener("click", () => closeLinkPopover(true));
$("link-remove").addEventListener("click", () => {
  closeLinkPopover(false);
  liveEditor?.format("link", { href: "" });
  syncLive();
});

markdownField.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing) return;
  const key = event.key.toLowerCase();
  if (key === "b") { event.preventDefault(); formatBold(); }
  else if (key === "i") { event.preventDefault(); formatItalic(); }
  else if (key === "k") { event.preventDefault(); openLinkPopover(); }
});

/* Scroll-sync outline */
window.addEventListener("scroll", () => {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    syncOutlineOnScroll();
  });
}, { passive: true });

window.addEventListener("resize", () => {
  resizeField($("title"));
  if (!$("meta-panel").hidden) resizeField($("intro"));
});
window.addEventListener("beforeunload", (event) => {
  syncLive();
  if (busy || revision !== savedRevision) event.preventDefault();
});

load();
