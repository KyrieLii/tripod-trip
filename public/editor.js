const $ = (id) => document.getElementById(id);
const icons = {
  plus: "M12 5v14M5 12h14",
  eye: "M2 12s4-6 10-6 10 6 10 6-4 6-10 6-10-6-10-6ZM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
  publish: "M12 16V4m-5 5 5-5 5 5M5 15v5h14v-5",
  image: "M3 4h18v16H3zM3 16l5-5 4 4 4-5 5 6M8 8h.01",
  link: "M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2m2 6a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2",
  list: "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01",
};

let journal;
let journals = [];
let headings = [];
let liveEditor;
let liveSnapshot;
let liveSelection = 0;
let liveImageSelected = false;
let sourceMode = false;
let sourceAtOpen;
let busy = false;
let revision = 0;
let savedRevision = 0;
let saving;
let saveTimer;
let insertTarget;
const selectionKey = "tripod-trip:journal";

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content) node.textContent = content;
  return node;
}

function addIcon(node, name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icons[name]);
  svg.append(path);
  node.prepend(svg);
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
  $("save-status").removeAttribute("title");
  $("save-status").dataset.state = state;
  $("save-status").textContent = label;
  $("retry-save").hidden = state !== "error";
}

function feedback(message, isError = false) {
  const output = $("feedback");
  output.textContent = message;
  output.hidden = !message;
  output.dataset.state = isError ? "error" : "notice";
  return output;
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
  const option = Array.from($("journal-list").options).find(({ value }) => value === journal.id);
  if (option) option.textContent = journal.title.trim() || "未命名游记";
}

function setBusy(value, { lockEditor = true } = {}) {
  busy = value;
  $("sidebar").inert = value;
  $("editor").inert = value && lockEditor;
  $("preview").disabled = value || !journal;
  $("publish").disabled = value || !journal;
  $("journal-list").disabled = value || !journals.length;
  $("new-journal").disabled = value;
  $("welcome-new").disabled = value;
  $("retry-save").disabled = value;
}

function closeNav() {
  $("sidebar").removeAttribute("data-open");
  $("toggle-nav").setAttribute("aria-expanded", "false");
}

async function exclusive(action, { lockEditor = true } = {}) {
  if (busy) return;
  setBusy(true, { lockEditor });
  try {
    return await action();
  } catch (error) {
    feedback(error.message, true);
  } finally {
    setBusy(false);
  }
}

function rememberSelection(key, id) {
  try {
    localStorage.setItem(key, id);
  } catch {
    // Storage may be unavailable with stricter browser settings.
  }
}

function rememberedSelection(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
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
    changed();
  };
}

function renderJournalOptions() {
  const select = $("journal-list");
  select.replaceChildren(...journals.map(({ id, title }) => new Option(title.trim() || "未命名游记", id)));
  if (journal) select.value = journal.id;
}

function renderCover() {
  const photo = journal.cover;
  const media = $("cover-media");
  media.replaceChildren();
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
}

const markdownField = $("markdown");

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

function updateOutlineSelection() {
  const position = sourceMode ? markdownField.selectionStart : liveSelection;
  const index = headings.findLastIndex((heading) => heading.position <= position);
  $("chapter-list").querySelectorAll(".chapter-link").forEach((link, linkIndex) => {
    if (index === linkIndex) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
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
  $("outline-empty").hidden = headings.length > 0;
  updateOutlineSelection();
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

function setSourceMode(value) {
  sourceMode = value;
  markdownField.hidden = !value;
  $("live-editor").hidden = value;
  $("toggle-source").setAttribute("aria-pressed", String(value));
  updateCaptionButton();
  $("markdown-hint").textContent = value
    ? "用 ## 划分章节，修改图片语法里的文字可编辑图注。"
    : "在正文中直接写作、排版和粘贴图片。";
  renderOutline();
}

function updateCaptionButton() {
  const button = $("format-caption");
  button.hidden = sourceMode;
  button.disabled = !liveImageSelected;
  button.title = liveImageSelected ? "编辑所选照片的图注" : "先选中正文中的照片";
}

async function destroyLive() {
  const previous = liveEditor;
  liveEditor = undefined;
  liveSelection = 0;
  liveImageSelected = false;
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
      onSelection: ({ from, image }) => {
        liveSelection = from;
        liveImageSelected = image === true;
        if (!sourceMode) {
          updateOutlineSelection();
          updateCaptionButton();
        }
      },
      onPasteImages: (files) => importImages(Array.from(files), { journal, live: liveEditor }),
    });
    // Loading plain Markdown may normalize its serialization. Wait for a real edit before saving.
    liveSnapshot = liveEditor.getMarkdown();
    setSourceMode(false);
  } catch (error) {
    await destroyLive();
    markdownField.value = journal.markdown;
    sourceAtOpen = journal.markdown;
    setSourceMode(true);
    feedback(`无法打开排版编辑器，已切换到 Markdown 源码。 ${error.message}`, true);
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
  $("story-details").open = false;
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
  status("saved", "已保存");
  window.scrollTo(0, 0);
}

function selection() {
  return { start: markdownField.selectionStart, end: markdownField.selectionEnd };
}

function editMarkdown(text, { start, end }, selectStart = text.length, selectEnd = selectStart) {
  markdownField.focus({ preventScroll: true });
  markdownField.setSelectionRange(start, end);
  // Keep formatting and each completed image batch in the browser's undo history.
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
    feedback(`已导入 ${result.added} 张图片，${result.failed} 张失败${details}。可重新选取失败的图片。`, true);
  } else {
    feedback(`已导入 ${result.added} 张图片。`);
  }
}

async function importImages(files, target) {
  if (!files.length || !target || target.journal !== journal || busy) return;
  if (!target.cover && (target.live ? target.live !== liveEditor || sourceMode : !sourceMode)) return;
  const uploaded = await exclusive(async () => {
    const photos = [];
    let firstFailure;
    for (const [index, file] of files.entries()) {
      feedback(`正在导入图片 ${index + 1} / ${files.length}`);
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
        liveEditor.insertPhotos(photos);
        syncLive();
        liveEditor.focus();
      } catch (error) {
        journal.photos.splice(-photos.length);
        feedback(`无法插入图片。 ${error.message}`, true);
        return;
      }
    } else {
      const { prefix, suffix } = blockSpacing(target.range);
      const links = photos.map(({ src }) => `![](${src})`).join("\n\n");
      editMarkdown(prefix + links + suffix, target.range);
    }
  }
  reportImport({ added: photos.length, failed: files.length - photos.length }, firstFailure);
  try {
    await flush();
  } catch {
    feedback("图片已加入当前草稿。保存失败，请重试保存。", true);
  }
}

async function switchJournal(id) {
  await exclusive(async () => {
    try {
      await flush();
      const next = await request(`/api/journals/${encodeURIComponent(id)}`);
      feedback("");
      await renderJournal(next);
      closeNav();
    } catch (error) {
      if (journal) $("journal-list").value = journal.id;
      throw new Error(`无法切换游记。 ${error.message}`);
    }
  });
}

async function newJournal() {
  const created = await exclusive(async () => {
    await flush();
    const next = await request("/api/journals", { method: "POST" });
    journals.push({ id: next.id, title: next.title });
    feedback("");
    await renderJournal(next);
    closeNav();
    return next;
  });
  if (created) $("title").focus();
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
        output.append(" ", link);
      }
    } catch (error) {
      tab?.close();
      throw new Error(`无法打开预览。 ${error.message}`);
    }
  });
}

async function publish() {
  await exclusive(async () => {
    feedback("正在保存并生成展示册…");
    await flush();
    const { url, directory } = await request(journalPath("/publish"), { method: "POST" });
    const output = feedback("发布完成。");
    const link = element("a", "", "打开本地发布页");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    output.append(" ", link, " ", element("span", "", `部署目录 ${directory}`));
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

addIcon($("preview"), "eye");
addIcon($("publish"), "publish");
addIcon($("new-journal"), "plus");
addIcon($("new-chapter"), "plus");
$("toggle-nav").addEventListener("click", () => {
  const open = $("sidebar").toggleAttribute("data-open");
  $("toggle-nav").setAttribute("aria-expanded", String(open));
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("sidebar").hasAttribute("data-open")) {
    closeNav();
    $("toggle-nav").focus();
  }
});
document.addEventListener("click", (event) => {
  if (!$("sidebar").hasAttribute("data-open")) return;
  if (!$("sidebar").contains(event.target) && !$("toggle-nav").contains(event.target)) closeNav();
});
$("new-journal").addEventListener("click", newJournal);
$("welcome-new").addEventListener("click", newJournal);
$("reload").addEventListener("click", () => window.location.reload());
$("journal-list").addEventListener("change", (event) => switchJournal(event.target.value));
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
function formatLink() {
  const range = selection();
  const label = markdownField.value.slice(range.start, range.end) || "链接文字";
  const url = "https://";
  editMarkdown(`[${label}](${url})`, range, label.length + 3, label.length + 3 + url.length);
}
const sourceFormats = {
  heading: () => prefixLines("## "),
  bold: formatBold,
  italic: formatItalic,
  link: formatLink,
  list: () => prefixLines("- "),
};

function applyFormat(action) {
  if (busy) return;
  if (sourceMode) sourceFormats[action]?.();
  else {
    liveEditor?.format(action);
    syncLive();
  }
}

for (const action of Object.keys(sourceFormats)) {
  $(`format-${action}`).addEventListener("click", () => applyFormat(action));
}
$("toggle-source").addEventListener("click", toggleSource);
$("format-caption").addEventListener("click", () => applyFormat("caption"));
$("pick-images").addEventListener("click", () => pickImages(sourceMode ? { range: selection() } : { live: liveEditor }));
markdownField.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing) return;
  const action = { b: formatBold, i: formatItalic, k: formatLink }[event.key.toLowerCase()];
  if (!action) return;
  event.preventDefault();
  action();
});
addIcon($("format-link"), "link");
addIcon($("format-list"), "list");
addIcon($("pick-images"), "image");

$("story-details").addEventListener("toggle", () => {
  if ($("story-details").open) resizeField($("intro"));
});
window.addEventListener("resize", () => {
  resizeField($("title"));
  if ($("story-details").open) resizeField($("intro"));
});
window.addEventListener("beforeunload", (event) => {
  syncLive();
  if (busy || revision !== savedRevision) event.preventDefault();
});

load();
