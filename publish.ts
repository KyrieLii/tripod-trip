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

const styles = readFileSync(new URL('./reader/reader.css', import.meta.url), 'utf8');
const navigation = readFileSync(new URL('./reader/contents.js', import.meta.url), 'utf8');
const lightbox = readFileSync(new URL('./reader/lightbox.js', import.meta.url), 'utf8');
const markdown = new MarkdownIt({ html: false });
markdown.renderer.rules.image = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const description = renderer.renderInlineAsText(token.children ?? [], options, environment);
  const previousLink = tokens.slice(0, index).findLast(candidate => candidate.type === 'link_open' || candidate.type === 'link_close');
  return environment.image(token.attrGet('src') ?? '', description, token.attrGet('title') ?? '', token.meta?.standalone === true, previousLink?.type === 'link_open');
};

markdown.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  const token = tokens[index];
  const href = token.attrGet('href') ?? '';
  if (!parseVideoPath(href)) return renderer.renderToken(tokens, index, options);
  const source = escape(environment.rewrite(href));
  const link = `<a href="${source}">`;
  if (token.meta?.videoLabel === undefined) return link;
  return `<video class="journal-video" controls playsinline preload="none" src="${source}" aria-label="${escape(token.meta.videoLabel)}">${link}`;
};
markdown.renderer.rules.link_close = (tokens, index) =>
  tokens[index].meta?.video ? '</a></video>' : '</a>';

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

function render(journal: Journal, rewrite: (path: string) => string) {
  let showCredits = false;
  function src(path: string) {
    if (assetPath(path).directory === 'photos') showCredits = true;
    return escape(rewrite(path));
  }

  function image(photo: Pick<Photo, 'src' | 'caption'> & Partial<Photo>, cover = false, inline = false, external = false, description = photo.caption, alreadyLinked = false) {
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
      const sizes = cover ? '100vw' : '(max-width: 888px) calc(100vw - 48px), 840px';
      if (thumbnail && thumbWidth < width) responsive = ` srcset="${thumbnail} ${thumbWidth}w, ${full} ${width}w" sizes="${sizes}"`;
    }
    const img = `<img src="${full}"${responsive}${dimensions} alt="${escape(description)}" decoding="async" ${cover ? 'fetchpriority="high"' : 'loading="lazy"'}${external ? ' referrerpolicy="no-referrer"' : ''}>`;
    if (alreadyLinked) return `<span class="photo-inline">${img}</span>`;
    const linkLabel = description ? `查看大图：${description}` : '查看大图';
    const link = `<a class="photo-link${inline ? ' photo-inline' : ''}" href="${full}" aria-label="${escape(linkLabel)}"${external ? ' data-external rel="noreferrer"' : ''}>${img}</a>`;
    if (inline) return link;
    const caption = !cover && photo.caption ? `<figcaption>${escape(photo.caption)}</figcaption>` : '';
    return `<figure class="${cover ? 'cover' : 'photo'}">${link}${caption}</figure>`;
  }

  function renderMarkdown(source: string) {
    const photos = new Map(journal.photos?.map(photo => [photo.src, photo]));
    const environment = {
      rewrite,
      image(path: string, description: string, title: string, standalone: boolean, alreadyLinked: boolean) {
        const external = /^https?:\/\/[^/?#]+/i.test(path);
        if (!external && !parseAssetPath(path)) {
          return `<span class="photo-unavailable">${escape(description || '图片地址不可用')}</span>`;
        }
        if (isEmoji(path)) {
          return `<img class="journal-emoji" src="${src(path)}" alt="${escape(description)}" decoding="async" loading="lazy">`;
        }
        const photo = photos.get(path);
        return image({ ...photo, src: path, caption: description || title },
          false, !standalone, external, description || title, alreadyLinked);
      },
    };
    const tokens = markdown.parse(source, environment);
    const outline: { name: string; anchor: string; depth: number }[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const inline = tokens[index + 1];
      if (token.type === 'heading_open') {
        const anchor = `heading-${outline.length + 1}`;
        const name = inline.children?.map(child => {
          if (child.type === 'softbreak' || child.type === 'hardbreak') return ' ';
          return child.content;
        }).join('').trim();
        const depth = Number(token.tag.slice(1));
        token.attrSet('id', anchor);
        outline.push({ name: escape(name || '未命名标题'), anchor, depth });
      }
      if (token.type !== 'paragraph_open' || tokens[index + 2].type !== 'paragraph_close') continue;
      const children = inline.children ?? [];
      const first = children[0];
      if (children.length === 1 && first.type === 'image' && !isEmoji(first.attrGet('src') ?? '')) {
        token.hidden = true;
        tokens[index + 2].hidden = true;
        first.meta = { standalone: true };
      }

      const last = children.at(-1);
      if (first?.type === 'link_open' && last?.type === 'link_close' && parseVideoPath(first.attrGet('href') ?? '') &&
          !children.slice(1, -1).some(child => child.type === 'link_close')) {
        const label = children.slice(1, -1).map(child => child.content).join('').trim();
        first.meta = { videoLabel: label || '游记视频' };
        last.meta = { video: true };
      }
    }
    return { outline, body: markdown.renderer.render(tokens, markdown.options, environment) };
  }

  const title = escape(journal.title || '未命名游记');
  const cover = journal.cover ? image(journal.cover, true) : '';
  const metadata = [
    journal.place ? `<span>${escape(journal.place)}</span>` : '',
    journal.date ? `<time>${escape(journal.date)}</time>` : '',
  ].filter(Boolean).join('<span class="divider" aria-hidden="true">/</span>');
  const document = typeof journal.markdown === 'string' ? renderMarkdown(journal.markdown) : null;
  const chapters = (document ? [] : journal.chapters ?? []).map((chapter, index) => {
    const name = escape(chapter.title || '未命名章节');
    const body = chapter.blocks.map((block) => block.type === 'text'
      ? `<p class="text">${escape(block.text)}</p>` : image(block.photo)).join('');
    return { name, body, anchor: `chapter-${index + 1}`, depth: 2 };
  });
  const outline = document?.outline ?? chapters;
  const contents = outline.length ? `<nav class="contents" aria-label="章节目录">
    <h2>目录</h2>
    <button type="button" aria-expanded="false" aria-controls="chapter-list">目录</button>
    <ol id="chapter-list">${outline.map(({ name, anchor, depth }) => `<li class="depth-${depth}"><a href="#${anchor}">${name}</a></li>`).join('')}</ol>
  </nav>` : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f8fbf7">
<title>${title}</title>
<style>${styles}</style>
</head>
<body>
<header>
${cover}
<div class="masthead">
  ${metadata ? `<div class="metadata">${metadata}</div>` : ''}
  <h1>${title}</h1>
  ${journal.intro ? `<p class="intro">${escape(journal.intro)}</p>` : ''}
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
  ${showCredits ? `<a href="${escape(rewrite('/photos/credits.txt'))}">摄影署名</a>` : ''}
  <a href="#">返回顶部 ↑</a>
</footer>
<dialog id="lightbox" aria-label="照片大图">
  <button type="button" aria-label="关闭大图" autofocus>关闭 ×</button>
  <figure><img alt=""><figcaption hidden></figcaption></figure>
</dialog>
${contents ? `<script>${navigation}</script>` : ''}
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
