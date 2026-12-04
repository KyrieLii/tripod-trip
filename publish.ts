import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import MarkdownIt from 'markdown-it';

type Photo = { src: string; small: string; width: number; height: number; caption: string };
type Block = { type: 'text'; text: string } | { type: 'photo'; photo: Photo };
type Journal = {
  id: string; title: string; place: string; date: string; intro: string;
  cover: Photo | null; markdown?: string; photos?: Photo[]; chapters?: { id: string; title: string; blocks: Block[] }[];
};
type Paths = { publicDir: string; mediaDir: string; publishDir: string };

type PhotoLayout = {
  size: 'auto' | 'sm' | 'md' | 'lg' | 'full' | 'custom';
  widthPct: number | null;
  align: 'left' | 'center' | 'right';
  album: string | null;
  single: boolean;
  extraTitle: string;
};

const styles = readFileSync(new URL('./reader/reader.css', import.meta.url), 'utf8');
const navigation = readFileSync(new URL('./reader/contents.js', import.meta.url), 'utf8');
const mediaScript = readFileSync(new URL('./reader/media.js', import.meta.url), 'utf8');
const lightbox = readFileSync(new URL('./reader/lightbox.js', import.meta.url), 'utf8');
const markdown = new MarkdownIt({ html: false });

function albumOpenMarkup(count: number, ratio: number, videoCount = 0) {
  const photoCount = count - videoCount;
  const label = videoCount > 0 && photoCount > 0
    ? `相册，共 ${photoCount} 张照片、${videoCount} 段视频`
    : videoCount > 0
      ? `视频集，共 ${videoCount} 段视频`
      : `相册，共 ${count} 张照片`;
  return `<div class="photo-album" data-count="${count}" style="--album-ratio:${ratio}" aria-roledescription="carousel" aria-label="${label}"><div class="album-stage"><div class="album-track" tabindex="0">`;
}

function albumCloseMarkup(count: number) {
  const pad = count >= 10 ? 2 : 1;
  const counter = `${String(1).padStart(pad, '0')} / ${String(count).padStart(pad, '0')}`;
  return `</div><button type="button" class="album-nav album-prev" aria-label="上一项" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button><button type="button" class="album-nav album-next" aria-label="下一项"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button></div><div class="album-footer"><p class="album-caption" data-empty="true"></p><span class="album-counter">${counter}</span></div><div class="album-thumbs" role="tablist" aria-label="选择照片或视频"></div></div>`;
}

function computeAlbumRatio(ratios: number[]) {
  if (!ratios.length) return 1.6;
  const sorted = [...ratios].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return Number(Math.max(1.2, Math.min(1.85, median)).toFixed(3));
}

function parsePhotoLayout(title?: string): PhotoLayout {
  const layout: PhotoLayout = { size: 'auto', widthPct: null, align: 'center', album: null, single: false, extraTitle: '' };
  if (!title) return layout;
  const rest: string[] = [];
  for (const token of title.trim().split(/\s+/)) {
    const albumMatch = /^album=([a-z0-9_-]{1,16})$/i.exec(token);
    if (albumMatch) { layout.album = albumMatch[1]; continue; }
    if (token === 'single') { layout.single = true; continue; }
    const sizeMatch = /^size=(sm|md|lg|full)$/.exec(token);
    if (sizeMatch) { layout.size = sizeMatch[1] as PhotoLayout['size']; continue; }
    const widthMatch = /^w=(\d{2,3})$/.exec(token);
    if (widthMatch) {
      const pct = Number(widthMatch[1]);
      if (pct >= 25 && pct <= 100) {
        layout.size = 'custom';
        layout.widthPct = pct;
        continue;
      }
    }
    const alignMatch = /^align=(left|center|right)$/.exec(token);
    if (alignMatch) { layout.align = alignMatch[1] as PhotoLayout['align']; continue; }
    rest.push(token);
  }
  layout.extraTitle = rest.join(' ');
  return layout;
}

function hasCustomLayout(layout: PhotoLayout) {
  return layout.single || layout.size !== 'auto' || layout.align !== 'center';
}

function isPortrait(photo?: Partial<Photo>) {
  return Boolean(photo?.width && photo?.height && photo.width < photo.height);
}

function autoSizeClass(photo?: Partial<Photo>) {
  if (!photo?.width || !photo?.height) return '';
  const ratio = photo.width / photo.height;
  if (ratio < 0.62) return ' photo--tall';
  if (ratio < 0.95) return ' photo--portrait';
  return '';
}

function isPanorama(photo?: Partial<Photo>) {
  return Boolean(photo?.width && photo?.height && photo.width / photo.height >= 2.15);
}

markdown.renderer.rules.image = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const description = renderer.renderInlineAsText(token.children ?? [], options, environment);
  const previousLink = tokens.slice(0, index).findLast(candidate => candidate.type === 'link_open' || candidate.type === 'link_close');
  const html = environment.image(
    token.attrGet('src') ?? '',
    description,
    token.attrGet('title') ?? '',
    token.meta?.standalone === true,
    previousLink?.type === 'link_open',
    token.meta?.inSpread === true,
    token.meta?.inAlbum === true,
  );
  const prefix = token.meta?.albumOpen
    ? albumOpenMarkup(token.meta.albumCount, token.meta.albumRatio, token.meta.albumVideoCount)
    : token.meta?.spreadOpen
      ? '<div class="photo-spread">'
      : '';
  const suffix = token.meta?.albumClose
    ? albumCloseMarkup(token.meta.albumCount)
    : token.meta?.spreadClose
      ? '</div>'
      : '';
  return `${prefix}${html}${suffix}`;
};

markdown.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const href = token.attrGet('href') ?? '';
  if (!parseVideoPath(href)) return renderer.renderToken(tokens, index, options);
  const source = escape(environment.rewrite(href));
  const link = `<a href="${source}">`;
  if (token.meta?.videoLabel === undefined) return link;
  const prefix = token.meta.albumOpen
    ? albumOpenMarkup(token.meta.albumCount, token.meta.albumRatio, token.meta.albumVideoCount)
    : '';
  const figClass = token.meta.inAlbum ? 'album-slide album-slide--video video-figure' : 'video-figure';
  const ariaLabel = escape(token.meta.videoCaption || token.meta.videoLabel);
  return `${prefix}<figure class="${figClass}"><div class="video-stage"><video class="journal-video" controls playsinline preload="metadata" src="${source}" aria-label="${ariaLabel}">${link}`;
};

markdown.renderer.rules.link_close = (tokens, index) => {
  const meta = tokens[index].meta;
  if (!meta?.video) return '</a>';
  const badgeTitle = escape(meta.videoLabel || '游记视频');
  const captionText = meta.videoCaption ? escape(meta.videoCaption) : '';
  const ariaTitle = captionText || badgeTitle;
  const figcaption = meta.inAlbum ? `<figcaption>${captionText || badgeTitle}</figcaption>` : '';
  const suffix = meta.albumClose ? albumCloseMarkup(meta.albumCount) : '';
  return `</a></video><button type="button" class="video-overlay" aria-label="播放 ${ariaTitle}"><span class="video-play-btn" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg></span><span class="video-meta"><span class="video-title">${badgeTitle}</span><span class="video-duration" hidden></span></span></button></div>${figcaption}</figure>${suffix}`;
};

function escape(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

function parseAssetPath(value: string) {
  const match = /^\/(photos|media)\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.(?:webp|jpe?g|png))$/i.exec(value);
  if (!match || match[0] !== value || !['photos', 'media'].includes(match[1])) return null;
  return { directory: match[1], filename: match[2] };
}

function parseVideoPath(value: string) {
  const match = /^\/media\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.mp4)$/i.exec(value);
  return match && match[0] === value && value.startsWith('/media/')
    ? { directory: 'media', filename: match[1] } : null;
}

function isEmoji(path: string) {
  const location = parseAssetPath(path);
  return location?.directory === 'media' && /(?:^|-)emoji-[a-f0-9]+\.png$/i.test(location.filename);
}

function assetPath(value: string, includeVideo = false) {
  const location = parseAssetPath(value) ?? (includeVideo ? parseVideoPath(value) : null);
  if (!location) throw new Error('无效的媒体路径');
  return location;
}

function shortVideoLeadCaption(inlineChildren: { type: string; content: string }[]) {
  if (!inlineChildren.length) return null;
  if (!inlineChildren.every(child => child.type === 'text')) return null;
  const text = inlineChildren.map(child => child.content).join('').trim();
  if (!text || text.length > 18 || /[。\n]/.test(text)) return null;
  return text;
}

function countJournalStats(journal: Journal, chapterCount: number) {
  let rawText = '';
  let photoCount = 0;
  let videoCount = 0;
  if (typeof journal.markdown === 'string') {
    rawText = journal.markdown
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]+\)/g, '$1')
      .replace(/[#>*_`~-]/g, ' ');
    photoCount = (journal.markdown.match(/!\[[^\]]*\]\(([^)]+)\)/g) ?? [])
      .filter(item => !/emoji-[a-f0-9]+\.png\)/i.test(item)).length;
    videoCount = (journal.markdown.match(/\]\(\/media\/[A-Za-z0-9_.-]+\.mp4\)/gi) ?? []).length;
  } else {
    for (const chapter of journal.chapters ?? []) {
      for (const block of chapter.blocks) {
        if (block.type === 'text') rawText += ` ${block.text}`;
        else photoCount += 1;
      }
    }
  }
  const cjk = (rawText.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
  const latin = (rawText.match(/[A-Za-z0-9]+/g) ?? []).length;
  const words = cjk + latin;
  const minutes = Math.max(1, Math.round(words / 360 + photoCount * 0.08 + videoCount * 0.25));
  const parts: string[] = [];
  if (chapterCount > 0) parts.push(`${chapterCount} 个章节`);
  if (photoCount > 0) parts.push(`${photoCount} 张照片`);
  if (videoCount > 0) parts.push(`${videoCount} 段视频`);
  if (words > 0 || photoCount > 0 || videoCount > 0) parts.push(`约 ${minutes} 分钟阅读`);
  return parts.join(' · ');
}

function render(journal: Journal, rewrite: (path: string) => string) {
  let showCredits = false;
  function src(path: string) {
    if (assetPath(path).directory === 'photos') showCredits = true;
    return escape(rewrite(path));
  }

  function image(
    photo: Pick<Photo, 'src' | 'caption'> & Partial<Photo>,
    cover = false,
    inline = false,
    external = false,
    description = photo.caption,
    alreadyLinked = false,
    inSpread = false,
    inAlbum = false,
    layout?: PhotoLayout,
  ) {
    const full = external ? escape(photo.src) : src(photo.src);
    let dimensions = '';
    let responsive = '';
    const { width, height } = photo;
    if (width !== undefined && height !== undefined) {
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
        throw new Error('无效的图片尺寸');
      }
      dimensions = ` width="${width}" height="${height}"`;
      const thumbnail = photo.small && photo.small !== photo.src ? src(photo.small) : '';
      const thumbWidth = Math.max(1, Math.round(width * Math.min(1, 800 / Math.max(width, height))));
      const sizes = cover || layout?.size === 'full'
        ? '100vw'
        : inSpread
          ? '(max-width: 680px) calc(100vw - 32px), 392px'
          : '(max-width: 840px) calc(100vw - 40px), 800px';
      if (thumbnail && thumbWidth < width) responsive = ` srcset="${thumbnail} ${thumbWidth}w, ${full} ${width}w" sizes="${sizes}"`;
    }
    const img = `<img src="${full}"${responsive}${dimensions} alt="${escape(description)}" decoding="async" ${cover ? 'fetchpriority="high"' : 'loading="lazy"'}${external ? ' referrerpolicy="no-referrer"' : ''}>`;
    if (alreadyLinked) return `<span class="photo-inline">${img}</span>`;
    const linkLabel = description ? `查看大图：${description}` : '查看大图';
    const link = `<a class="photo-link${inline ? ' photo-inline' : ''}" href="${full}" aria-label="${escape(linkLabel)}"${external ? ' data-external rel="noreferrer"' : ''}>${img}</a>`;
    if (inline) return link;
    const caption = !cover && photo.caption ? `<figcaption>${escape(photo.caption)}</figcaption>` : '';
    let figureClass = cover ? 'cover' : inAlbum ? 'album-slide' : 'photo';
    let styleAttr = '';
    if (!cover && !inAlbum && !inSpread) {
      if (layout && layout.size !== 'auto') {
        figureClass += ` photo--${layout.size}`;
        if (layout.size === 'custom' && layout.widthPct) {
          styleAttr = ` style="--photo-w:${layout.widthPct}%"`;
        }
      } else {
        figureClass += autoSizeClass(photo);
      }
      if (layout && layout.align !== 'center') {
        figureClass += ` photo--align-${layout.align}`;
      }
    }
    return `<figure class="${figureClass}"${styleAttr}>${link}${caption}</figure>`;
  }

  function renderMarkdown(source: string) {
    const photos = new Map(journal.photos?.map(photo => [photo.src, photo]));
    const environment = {
      rewrite,
      image(
        path: string,
        description: string,
        title: string,
        standalone: boolean,
        alreadyLinked: boolean,
        inSpread: boolean,
        inAlbum: boolean,
      ) {
        const external = /^https?:\/\/[^/?#]+/i.test(path);
        if (!external && !parseAssetPath(path)) {
          return `<span class="photo-unavailable">${escape(description || '图片地址不可用')}</span>`;
        }
        if (isEmoji(path)) {
          return `<img class="journal-emoji" src="${src(path)}" alt="${escape(description)}" decoding="async" loading="lazy">`;
        }
        const photo = photos.get(path);
        const layout = parsePhotoLayout(title);
        const captionText = description || layout.extraTitle;
        return image(
          { ...photo, src: path, caption: captionText },
          false,
          !standalone,
          external,
          captionText,
          alreadyLinked,
          inSpread,
          inAlbum,
          layout,
        );
      },
    };
    const tokens = markdown.parse(source, environment);
    const outline: { name: string; anchor: string; depth: number }[] = [];

    type MediaRunItem =
      | { kind: 'photo'; token: typeof tokens[number]; meta?: Partial<Photo>; albumId?: string | null }
      | {
          kind: 'video';
          openToken: typeof tokens[number];
          closeToken: typeof tokens[number];
          leadParagraph?: [typeof tokens[number], typeof tokens[number], typeof tokens[number]];
          leadCaption?: string;
        };

    const mediaRun: MediaRunItem[] = [];
    let currentAlbumId: string | null = null;

    const isStandaloneVideoAt = (idx: number) => {
      const open = tokens[idx];
      const inline = tokens[idx + 1];
      const close = tokens[idx + 2];
      if (!open || open.type !== 'paragraph_open' || close?.type !== 'paragraph_close') return false;
      const children = inline?.children ?? [];
      const first = children[0];
      const last = children.at(-1);
      return Boolean(
        first?.type === 'link_open'
        && last?.type === 'link_close'
        && parseVideoPath(first.attrGet('href') ?? '')
        && !children.slice(1, -1).some(child => child.type === 'link_close'),
      );
    };

    const flushMediaRun = () => {
      const isExplicitAlbum = Boolean(currentAlbumId);
      const minAlbumSize = isExplicitAlbum ? 2 : 3;
      if (!isExplicitAlbum
        && mediaRun.length === 2
        && mediaRun[0].kind === 'photo'
        && mediaRun[1].kind === 'photo'
        && isPortrait(mediaRun[0].meta)
        && isPortrait(mediaRun[1].meta)) {
        // Pair 2 consecutive portrait photos side-by-side; keep 2 wide landscape scenery photos full-width.
        mediaRun[0].token.meta = { ...mediaRun[0].token.meta, inSpread: true, spreadOpen: true };
        mediaRun[1].token.meta = { ...mediaRun[1].token.meta, inSpread: true, spreadClose: true };
      } else if (mediaRun.length >= minAlbumSize) {
        const count = mediaRun.length;
        const videoCount = mediaRun.filter(item => item.kind === 'video').length;
        const ratios: number[] = [];
        for (const item of mediaRun) {
          if (item.kind === 'photo' && item.meta?.width && item.meta?.height) {
            ratios.push(item.meta.width / item.meta.height);
          } else if (item.kind === 'video') {
            ratios.push(16 / 9);
          }
        }
        const ratio = computeAlbumRatio(ratios);
        for (let i = 0; i < count; i++) {
          const item = mediaRun[i];
          const isOpen = i === 0;
          const isClose = i === count - 1;
          if (item.kind === 'photo') {
            item.token.meta = {
              ...item.token.meta,
              inAlbum: true,
              albumOpen: isOpen,
              albumClose: isClose,
              albumCount: count,
              albumVideoCount: videoCount,
              albumRatio: ratio,
            };
          } else {
            if (item.leadParagraph && item.leadCaption) {
              for (const t of item.leadParagraph) t.hidden = true;
              item.openToken.meta = { ...item.openToken.meta, videoCaption: item.leadCaption };
              item.closeToken.meta = { ...item.closeToken.meta, videoCaption: item.leadCaption };
            }
            item.openToken.meta = {
              ...item.openToken.meta,
              inAlbum: true,
              albumOpen: isOpen,
              albumCount: count,
              albumVideoCount: videoCount,
              albumRatio: ratio,
            };
            item.closeToken.meta = {
              ...item.closeToken.meta,
              inAlbum: true,
              albumClose: isClose,
              albumCount: count,
            };
          }
        }
      }
      mediaRun.length = 0;
      currentAlbumId = null;
    };

    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const inline = tokens[index + 1];

      if (token.type === 'heading_open') {
        flushMediaRun();
        const anchor = `heading-${outline.length + 1}`;
        const name = inline.children?.map(child => {
          if (child.type === 'softbreak' || child.type === 'hardbreak') return ' ';
          return child.content;
        }).join('').trim();
        const depth = Number(token.tag.slice(1));
        token.attrSet('id', anchor);
        outline.push({ name: escape(name || '未命名标题'), anchor, depth });
        continue;
      }

      if (token.type === 'paragraph_open' && tokens[index + 2]?.type === 'paragraph_close') {
        const children = inline.children ?? [];
        const first = children[0];

        // 1. Standalone photo paragraph
        if (children.length === 1 && first.type === 'image' && !isEmoji(first.attrGet('src') ?? '')) {
          token.hidden = true;
          tokens[index + 2].hidden = true;
          first.meta = { standalone: true };
          const photoPath = first.attrGet('src') ?? '';
          const meta = photos.get(photoPath);
          const layout = parsePhotoLayout(first.attrGet('title') ?? '');
          const validAsset = /^https?:\/\/[^/?#]+/i.test(photoPath) || Boolean(parseAssetPath(photoPath));
          if (validAsset && layout.album) {
            if (currentAlbumId !== layout.album) flushMediaRun();
            currentAlbumId = layout.album;
            mediaRun.push({ kind: 'photo', token: first, meta, albumId: layout.album });
          } else if (validAsset && !isPanorama(meta) && !hasCustomLayout(layout)) {
            if (currentAlbumId) flushMediaRun();
            mediaRun.push({ kind: 'photo', token: first, meta });
          } else {
            flushMediaRun();
          }
          index += 2;
          continue;
        }

        // 2. Standalone video paragraph
        if (isStandaloneVideoAt(index)) {
          if (currentAlbumId) flushMediaRun();
          const last = children.at(-1)!;
          token.hidden = true;
          tokens[index + 2].hidden = true;
          const label = children.slice(1, -1).map(child => child.content).join('').trim() || '游记视频';
          first.meta = { videoLabel: label };
          last.meta = { video: true, videoLabel: label };
          mediaRun.push({ kind: 'video', openToken: first, closeToken: last });
          index += 2;
          continue;
        }

        // 3. Short caption lead-in paragraph immediately preceding a standalone video inside an ongoing auto media run
        if (mediaRun.length > 0 && !currentAlbumId && isStandaloneVideoAt(index + 3)) {
          const leadCaption = shortVideoLeadCaption(children);
          if (leadCaption) {
            const videoOpenPar = tokens[index + 3];
            const videoInline = tokens[index + 4];
            const videoClosePar = tokens[index + 5];
            const vChildren = videoInline.children ?? [];
            const vFirst = vChildren[0];
            const vLast = vChildren.at(-1)!;
            videoOpenPar.hidden = true;
            videoClosePar.hidden = true;
            const label = vChildren.slice(1, -1).map(child => child.content).join('').trim() || '游记视频';
            vFirst.meta = { videoLabel: label };
            vLast.meta = { video: true, videoLabel: label };
            mediaRun.push({
              kind: 'video',
              openToken: vFirst,
              closeToken: vLast,
              leadParagraph: [token, inline, tokens[index + 2]],
              leadCaption,
            });
            index += 5;
            continue;
          }
        }

        flushMediaRun();
        continue;
      }

      if (token.level === 0) {
        flushMediaRun();
      }
    }
    flushMediaRun();

    return { outline, body: markdown.renderer.render(tokens, markdown.options, environment) };
  }

  function renderLegacyBlocks(blocks: Block[]) {
    const out: string[] = [];
    let i = 0;
    while (i < blocks.length) {
      const block = blocks[i];
      if (block.type === 'text') {
        out.push(`<p class="text">${escape(block.text)}</p>`);
        i += 1;
        continue;
      }
      const run: Photo[] = [];
      while (i < blocks.length && blocks[i].type === 'photo') {
        const candidate = (blocks[i] as { type: 'photo'; photo: Photo }).photo;
        if (isPanorama(candidate)) {
          if (run.length) break;
          out.push(image(candidate));
          i += 1;
          break;
        }
        run.push(candidate);
        i += 1;
      }
      if (run.length === 1) {
        out.push(image(run[0]));
      } else if (run.length === 2) {
        if (isPortrait(run[0]) && isPortrait(run[1])) {
          out.push(`<div class="photo-spread">${image(run[0], false, false, false, run[0].caption, false, true)}${image(run[1], false, false, false, run[1].caption, false, true)}</div>`);
        } else {
          out.push(image(run[0]) + image(run[1]));
        }
      } else if (run.length >= 3) {
        const ratio = computeAlbumRatio(run.filter(p => p.width && p.height).map(p => p.width / p.height));
        out.push(
          albumOpenMarkup(run.length, ratio)
          + run.map(item => image(item, false, false, false, item.caption, false, false, true)).join('')
          + albumCloseMarkup(run.length),
        );
      }
    }
    return out.join('');
  }

  const title = escape(journal.title || '未命名游记');
  const cover = journal.cover ? image(journal.cover, true) : '';
  const metadata = [
    journal.place ? `<span>${escape(journal.place)}</span>` : '',
    journal.date ? `<time>${escape(journal.date)}</time>` : '',
  ].filter(Boolean).join('<span class="divider" aria-hidden="true">·</span>');
  const document = typeof journal.markdown === 'string' ? renderMarkdown(journal.markdown) : null;
  const chapters = (document ? [] : journal.chapters ?? []).map((chapter, index) => {
    const name = escape(chapter.title || '未命名章节');
    const body = renderLegacyBlocks(chapter.blocks);
    return { name, body, anchor: `chapter-${index + 1}`, depth: 2 };
  });
  const outline = document?.outline ?? chapters;
  const h2Count = outline.filter(item => item.depth <= 2).length;
  const summary = countJournalStats(journal, h2Count);

  let chapterSeq = 0;
  const padTotal = outline.length >= 10 ? 2 : 1;
  const initialRailCount = `00 / ${String(outline.length).padStart(padTotal, '0')}`;
  const contents = outline.length ? `<nav class="contents" aria-label="章节目录">
    <h2>目录</h2>
    <button type="button" class="contents-toggle" aria-expanded="false" aria-controls="chapter-list">
      <svg class="contents-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h12M4 17h16"/></svg>
      <span>目录</span>
      <span class="contents-current"></span>
    </button>
    <div class="contents-panel">
      <div class="contents-panel-head"><span>章节目录</span><span class="contents-progress">${outline.length} 节</span></div>
      <div class="contents-rail-badge" aria-hidden="true">${initialRailCount}</div>
      <ol id="chapter-list">${outline.map(({ name, anchor, depth }) => {
        const num = depth <= 2 ? `<span class="contents-num" aria-hidden="true">${String(++chapterSeq).padStart(2, '0')}</span>` : '';
        return `<li class="depth-${depth}"><a href="#${anchor}" title="${name}"><span class="contents-tick" aria-hidden="true"></span>${num}<span class="contents-title">${name}</span></a></li>`;
      }).join('')}</ol>
    </div>
  </nav>` : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#fafaf6">
<title>${title}</title>
<style>${styles}</style>
</head>
<body>
<div class="read-progress" aria-hidden="true"><span class="read-progress-bar"></span></div>
<header>
${cover}
<div class="masthead${cover ? '' : ' masthead--no-cover'}">
  ${metadata ? `<div class="metadata">${metadata}</div>` : ''}
  <h1>${title}</h1>
  ${journal.intro ? `<p class="intro">${escape(journal.intro)}</p>` : ''}
  ${summary ? `<p class="journal-summary">${summary}</p>` : ''}
  <div class="masthead-rule" aria-hidden="true"></div>
</div>
</header>
${contents}
<main>
<article${document ? ' class="markdown"' : ''}>
  ${document?.body ?? chapters.map(({ name, body, anchor }) => `<section id="${anchor}" aria-labelledby="${anchor}-title">
    <h2 id="${anchor}-title">${name}</h2>${body}</section>`).join('')}
</article>
</main>
<footer>
  <span class="footer-title">${title}</span>
  <div class="footer-links">
    ${showCredits ? `<a href="${escape(rewrite('/photos/credits.txt'))}">摄影署名</a>` : ''}
    <a href="#"><span>返回顶部</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></a>
  </div>
</footer>
<dialog id="lightbox" aria-label="照片大图">
  <div class="lightbox-bar">
    <span class="lightbox-counter" hidden></span>
    <button type="button" class="lightbox-close" aria-label="关闭大图" autofocus><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
  </div>
  <button type="button" class="lightbox-nav lightbox-prev" aria-label="上一张" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button>
  <button type="button" class="lightbox-nav lightbox-next" aria-label="下一张" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>
  <figure><img alt=""><figcaption hidden></figcaption></figure>
</dialog>
<script>${navigation}</script>
<script>${mediaScript}</script>
<script>${lightbox}</script>
</body>
</html>`;
}

export function renderJournal(journal: Journal) {
  return render(journal, (path) => path);
}

export async function publishJournal(journal: Journal, paths: Paths) {
  if (!/^[A-Za-z0-9_-]+$/.test(journal.id) || /\s/.test(journal.id)) throw new Error('无效的游记 ID');

  const references = new Set<string>();
  render(journal, (path) => {
    references.add(path);
    return path;
  });

  const destination = join(paths.publishDir, journal.id);
  await mkdir(paths.publishDir, { recursive: true });
  const stage = await mkdtemp(join(paths.publishDir, '.tripod-'));

  try {
    const publishedPaths = new Map<string, string>();
    for (const path of references) {
      const { directory, filename } = path === '/photos/credits.txt'
        ? { directory: 'photos', filename: 'credits.txt' } : assetPath(path, true);
      const source = join(directory === 'photos' ? join(paths.publicDir, 'photos') : paths.mediaDir, filename);
      const file = await lstat(source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!file?.isFile()) throw Object.assign(new Error(`找不到发布所需的文件：${path}`), { code: 'PUBLISH_ASSET_MISSING' });
      const bytes = await readFile(source);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const name = `${hash}${extname(filename).toLowerCase()}`;
      const relative = `assets/${name}`;
      publishedPaths.set(path, `./${relative}`);
      const existing = await lstat(join(destination, relative)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing?.isFile()) continue;
      await mkdir(join(stage, 'assets'), { recursive: true });
      await writeFile(join(stage, relative), bytes);
    }

    const html = render(journal, (path) => publishedPaths.get(path)!);
    await writeFile(join(stage, 'index.html'), html);

    try {
      await rename(stage, destination);
      return;
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }

    if (!(await lstat(destination)).isDirectory()) throw new Error('发布地址不可用');
    const stagedAssets = join(stage, 'assets');
    const assets = await readdir(stagedAssets).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    if (assets.length) {
      await mkdir(join(destination, 'assets'), { recursive: true });
      for (const name of assets) {
        await rename(join(stagedAssets, name), join(destination, 'assets', name));
      }
    }
    // Previously served HTML can still fetch its immutable assets after this rename.
    await rename(join(stage, 'index.html'), join(destination, 'index.html'));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
