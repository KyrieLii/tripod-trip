import { Editor, commandsCtx, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, rootCtx, serializerCtx } from '@milkdown/kit/core'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import { history } from '@milkdown/kit/plugin/history'
import {
  commonmark,
  toggleEmphasisCommand,
  toggleLinkCommand,
  toggleStrongCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
} from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { closeHistory } from '@milkdown/kit/prose/history'
import { Fragment, Slice } from '@milkdown/kit/prose/model'
import { liftListItem } from '@milkdown/kit/prose/schema-list'
import { EditorState, NodeSelection, Plugin, TextSelection } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'

function localPhoto(src) {
  return /^\/(?:photos|media)\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.(?:webp|jpe?g|png)$/i.test(src) &&
    !/\s/.test(src) && (src.startsWith('/photos/') || src.startsWith('/media/'))
}

function inlineEmoji(src) {
  return /^\/media\/(?:[a-z0-9_-]+-)?emoji-[a-f0-9]+\.png$/i.test(src)
}

function localVideo(src) {
  return /^\/media\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.mp4$/.test(src)
}

function playVideo(src) {
  window.open(src, '_blank', 'noopener,noreferrer')
}

function remotePhoto(src) {
  if (!/^https?:\/\//i.test(src) || /[\s\\]/.test(src)) return false
  try {
    const url = new URL(src)
    return !url.username && !url.password
  } catch {
    return false
  }
}

function linkAddress(value) {
  if (!value || /[\s\\]/.test(value)) return false
  return /^https?:\/\/[^/]|^mailto:[^@]+@[^@]+|^#|^\/(?!\/)/i.test(value)
}

function editCaption(view, node, position) {
  const caption = window.prompt('图片说明', node.attrs.alt)
  if (caption !== null && caption !== node.attrs.alt) {
    view.dispatch(view.state.tr.setNodeMarkup(position, null, { ...node.attrs, alt: caption }))
  }
  view.focus()
}

function photoNodeView(initial, view, getPos, getPhoto) {
  let current = initial
  const dom = document.createElement('span')
  dom.className = 'live-photo'
  dom.contentEditable = 'false'
  const image = document.createElement('img')
  image.loading = 'lazy'
  image.decoding = 'async'
  image.referrerPolicy = 'no-referrer'
  const caption = document.createElement('span')
  caption.className = 'live-photo-caption'
  dom.append(image, caption)
  const refresh = (node) => {
    current = node
    const { src, alt } = node.attrs
    const inline = inlineEmoji(src)
    dom.classList.toggle('live-photo-inline', inline)
    dom.title = inline ? '' : '双击编辑图片说明'
    image.alt = alt
    caption.textContent = alt
    caption.hidden = inline || !alt
    if (localPhoto(src)) {
      const photo = getPhoto?.(src)
      const address = photo?.small && localPhoto(photo.small) ? photo.small : src
      if (image.getAttribute('src') !== address) image.setAttribute('src', address)
      if (photo?.width > 0 && photo?.height > 0) {
        image.width = photo.width
        image.height = photo.height
      }
    } else if (remotePhoto(src)) image.setAttribute('src', src)
    else image.removeAttribute('src')
  }
  refresh(initial)
  const edit = (event) => {
    if (inlineEmoji(current.attrs.src)) return
    event.preventDefault()
    const position = getPos()
    if (typeof position === 'number') editCaption(view, current, position)
  }
  dom.addEventListener('dblclick', edit)
  return {
    dom,
    update(node) {
      if (node.type !== current.type) return false
      refresh(node)
      return true
    },
    destroy() { dom.removeEventListener('dblclick', edit) },
  }
}

export async function createLiveEditor(root, { markdown, onChange, onSelection, onPasteImages, getPhoto }) {
  let replacing = false
  // Preserve the exact source until the first rich-text edit.
  let source = markdown
  let view
  let parse
  let command

  function format(action) {
    view.focus()
    const { state } = view
    if (action === 'bold') return command.call(toggleStrongCommand.key)
    if (action === 'italic') return command.call(toggleEmphasisCommand.key)
    if (action === 'caption') {
      const { selection } = state
      if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image' || inlineEmoji(selection.node.attrs.src)) return false
      editCaption(view, selection.node, selection.from)
      return true
    }
    if (action === 'heading') {
      const node = state.selection.$from.parent
      const level = node.type.name === 'heading' && node.attrs.level === 2 ? 0 : 2
      return command.call(wrapInHeadingCommand.key, level)
    }
    if (action === 'list') {
      const { $from } = state.selection
      const { list_item: item, bullet_list: list } = state.schema.nodes
      for (let depth = $from.depth; depth > 0; depth--) {
        if ($from.node(depth).type === list) return liftListItem(item)(state, view.dispatch)
      }
      return command.call(wrapInBulletListCommand.key)
    }
    if (action === 'link') {
      const url = window.prompt('链接地址', 'https://')?.trim()
      if (!linkAddress(url)) return false
      if (!state.selection.empty) return command.call(toggleLinkCommand.key, { href: url })
      const link = state.schema.marks.link.create({ href: url })
      view.dispatch(state.tr.replaceSelectionWith(state.schema.text(url, [link]), false).scrollIntoView())
      return true
    }
    if (action === 'chapter') {
      const title = '新章节'
      const heading = state.schema.nodes.heading.create({ level: 2 }, state.schema.text(title))
      const { $to } = state.selection
      const pos = $to.depth ? $to.after(1) : $to.pos
      const tr = closeHistory(state.tr).insert(pos, heading)
      view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1, pos + 1 + title.length)).scrollIntoView())
      return true
    }
    return false
  }

  const interaction = $prose((ctx) => new Plugin({
    props: {
      nodeViews: { image: (node, view, getPos) => photoNodeView(node, view, getPos, getPhoto) },
      handleDOMEvents: {
        paste(_view, event) {
          const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
          if (!files.length || !onPasteImages) return false
          event.preventDefault()
          onPasteImages(files)
          return true
        },
        mouseover(_view, event) {
          const link = event.target instanceof Element && event.target.closest('a[href]')
          if (link && localVideo(link.getAttribute('href'))) {
            link.title = '按 Ctrl 或 ⌘ 点击，或双击打开视频'
          }
          return false
        },
        click(_view, event) {
          const link = event.target instanceof Element && event.target.closest('a[href]')
          if (!link) return false
          event.preventDefault()
          const address = link.getAttribute('href')
          if (localVideo(address) && (event.ctrlKey || event.metaKey)) {
            playVideo(address)
            return true
          }
          // Let ProseMirror handle ordinary clicks so the link text stays editable.
          return false
        },
        dblclick(_view, event) {
          const link = event.target instanceof Element && event.target.closest('a[href]')
          const address = link && link.getAttribute('href')
          if (!address || !localVideo(address)) return false
          event.preventDefault()
          playVideo(address)
          return true
        },
      },
      handleKeyDown(view, event) {
        if (event.isComposing) return false
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
          format('link')
          return true
        }
        const { selection } = view.state
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          const link = selection.$from.marks().find(mark => mark.type.name === 'link')
          if (link && localVideo(link.attrs.href)) {
            playVideo(link.attrs.href)
            return true
          }
        }
        if (event.key === 'Enter' && selection instanceof NodeSelection && selection.node.type.name === 'image') {
          return format('caption')
        }
        return false
      },
    },
    view() {
      return {
        update(view, previous) {
          if (replacing) return
          if (!previous.doc.eq(view.state.doc)) {
            source = ctx.get(serializerCtx)(view.state.doc)
            onChange?.(source)
          }
          if (!previous.selection.eq(view.state.selection)) {
            const { from, to } = view.state.selection
            const selection = view.state.selection
            const image = selection instanceof NodeSelection && selection.node.type.name === 'image' && !inlineEmoji(selection.node.attrs.src)
            onSelection?.({ from, to, image })
          }
        },
      }
    },
  }))

  const editor = await Editor.make()
    .config(ctx => {
      ctx.set(rootCtx, root)
      ctx.set(defaultValueCtx, markdown)
      ctx.update(editorViewOptionsCtx, options => ({
        ...options,
        attributes: { 'aria-label': '游记正文', 'aria-multiline': 'true', role: 'textbox' },
      }))
    })
    .use(commonmark)
    .use(gfm)
    .use(history)
    .use(clipboard)
    .use(interaction)
    .create()

  editor.action(ctx => {
    view = ctx.get(editorViewCtx)
    parse = ctx.get(parserCtx)
    command = ctx.get(commandsCtx)
  })

  return {
    getMarkdown() { return source },
    setMarkdown(markdown) {
      const doc = parse(markdown)
      replacing = true
      try {
        view.updateState(EditorState.create({ doc, plugins: view.state.plugins }))
        source = markdown
      } finally {
        replacing = false
      }
    },
    destroy() { return editor.destroy() },
    headings() {
      const headings = []
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading' && node.attrs.level === 2 && node.textContent.trim()) {
          headings.push({ text: node.textContent, pos: pos + 1 })
        }
      })
      return headings
    },
    jump(pos) {
      const { state } = view
      if (!Number.isInteger(pos) || pos < 0 || pos > state.doc.content.size) return
      view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(pos))).scrollIntoView())
      view.focus()
    },
    format,
    insertPhotos(photos) {
      const { state } = view
      const { paragraph, image } = state.schema.nodes
      const nodes = photos.filter(photo => localPhoto(photo.src)).map(photo =>
        paragraph.create(null, image.create({ src: photo.src, alt: photo.caption ?? '' })))
      if (!nodes.length) return
      const content = new Slice(Fragment.fromArray(nodes), 0, 0)
      const { selection } = state
      const { $from } = selection
      const tr = closeHistory(state.tr)
      if (selection.empty && $from.depth === 1 && $from.parent.isTextblock &&
        ($from.parentOffset === 0 || $from.parentOffset === $from.parent.content.size)) {
        // Inserting at a top-level block edge should not split an empty heading.
        const from = $from.parentOffset === 0 ? $from.before() : $from.after()
        const to = $from.parent.content.size === 0 ? $from.after() : from
        tr.replace(from, to, content)
        tr.setSelection(TextSelection.near(tr.doc.resolve(from + content.size), -1))
      } else {
        tr.replaceSelection(content)
      }
      view.dispatch(tr.scrollIntoView())
      view.focus()
    },
    focus() { view.focus() },
  }
}
