import { Editor, commandsCtx, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, rootCtx, serializerCtx } from '@milkdown/kit/core'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import { history } from '@milkdown/kit/plugin/history'
import {
  commonmark,
  insertHrCommand,
  toggleEmphasisCommand,
  toggleLinkCommand,
  toggleStrongCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { lift } from '@milkdown/kit/prose/commands'
import { closeHistory, redo, redoDepth, undo, undoDepth } from '@milkdown/kit/prose/history'
import { Fragment, Slice } from '@milkdown/kit/prose/model'
import { liftListItem } from '@milkdown/kit/prose/schema-list'
import { EditorState, NodeSelection, Plugin, TextSelection } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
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

export function linkAddress(value) {
  if (!value || /[\s\\]/.test(value)) return false
  return /^https?:\/\/[^/]|^mailto:[^@]+@[^@]+|^#|^\/(?!\/)/i.test(value)
}

/* Parse & serialize photo layout directives stored in CommonMark image title */
function parsePhotoLayout(title) {
  const layout = { size: 'auto', widthPct: null, align: 'center', album: null, single: false, extraTitle: '' }
  if (!title || typeof title !== 'string') return layout
  const rest = []
  for (const token of title.trim().split(/\s+/)) {
    const albumMatch = /^album=([a-z0-9_-]{1,16})$/i.exec(token)
    if (albumMatch) { layout.album = albumMatch[1]; continue }
    if (token === 'single') { layout.single = true; continue }
    const sizeMatch = /^size=(sm|md|lg|full)$/.exec(token)
    if (sizeMatch) { layout.size = sizeMatch[1]; continue }
    const widthMatch = /^w=(\d{2,3})$/.exec(token)
    if (widthMatch) {
      const pct = Number(widthMatch[1])
      if (pct >= 25 && pct <= 100) {
        layout.widthPct = pct
        layout.size = 'custom'
        continue
      }
    }
    const alignMatch = /^align=(left|center|right)$/.exec(token)
    if (alignMatch) { layout.align = alignMatch[1]; continue }
    rest.push(token)
  }
  layout.extraTitle = rest.join(' ')
  return layout
}

function serializePhotoLayout({ size, widthPct, align, album, single, extraTitle }) {
  const tokens = []
  if (album) {
    tokens.push(`album=${album}`)
  } else if (single) {
    tokens.push('single')
  }
  if (!album) {
    if (size === 'custom' && Number.isInteger(widthPct)) {
      tokens.push(`w=${Math.max(25, Math.min(100, widthPct))}`)
    } else if (size && size !== 'auto') {
      tokens.push(`size=${size}`)
    }
    if (align && align !== 'center') {
      tokens.push(`align=${align}`)
    }
  }
  if (extraTitle) tokens.push(extraTitle)
  return tokens.join(' ')
}

function isPanoramaPhoto(photo) {
  return Boolean(photo?.width && photo?.height && photo.width / photo.height >= 2.15)
}

function standaloneImageInBlock(block) {
  if (block.type.name !== 'paragraph' || block.childCount !== 1) return null
  const child = block.firstChild
  if (child?.type.name !== 'image' || inlineEmoji(child.attrs.src)) return null
  return child
}

function standaloneVideoInBlock(block) {
  if (block.type.name !== 'paragraph' || !block.childCount) return null
  let videoHref = null
  for (let i = 0; i < block.childCount; i++) {
    const child = block.child(i)
    if (!child.isText) return null
    const linkMark = child.marks.find((m) => m.type.name === 'link')
    if (!linkMark || !localVideo(linkMark.attrs.href)) return null
    if (videoHref && videoHref !== linkMark.attrs.href) return null
    videoHref = linkMark.attrs.href
  }
  return videoHref
}

function shortLeadCaptionInBlock(block) {
  if (block.type.name !== 'paragraph' || !block.childCount) return null
  for (let i = 0; i < block.childCount; i++) {
    const child = block.child(i)
    if (!child.isText || child.marks.length) return null
  }
  const text = block.textContent.trim()
  if (!text || text.length > 18 || /[。\n]/.test(text)) return null
  return text
}

function findAlbumGroups(doc, getPhoto) {
  const blocks = []
  let offset = 0
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i)
    blocks.push({ node, from: offset, to: offset + node.nodeSize })
    offset += node.nodeSize
  }

  const groups = []
  let i = 0
  while (i < blocks.length) {
    const cur = blocks[i]
    const img = standaloneImageInBlock(cur.node)
    if (img) {
      const layout = parsePhotoLayout(img.attrs.title)
      // Explicit album group (even 1+ photos sharing album=<id>)
      if (layout.album) {
        const albumId = layout.album
        const items = [{ kind: 'photo', block: cur, imagePos: cur.from + 1, imageNode: img }]
        let j = i + 1
        while (j < blocks.length) {
          const next = blocks[j]
          const nextImg = standaloneImageInBlock(next.node)
          if (nextImg && parsePhotoLayout(nextImg.attrs.title).album === albumId) {
            items.push({ kind: 'photo', block: next, imagePos: next.from + 1, imageNode: nextImg })
            j += 1
            continue
          }
          break
        }
        groups.push({
          explicit: true,
          albumId,
          items,
          blocks: items.map((x) => x.block),
          startPos: items[0].block.from,
          endPos: items[items.length - 1].block.to,
          photoCount: items.length,
          videoCount: 0,
        })
        i = j
        continue
      }
    }

    // Auto mixed photo+video album group (3+ consecutive items)
    const runItems = []
    const runBlocks = []
    let j = i
    while (j < blocks.length) {
      const b = blocks[j]
      const bImg = standaloneImageInBlock(b.node)
      if (bImg) {
        const layout = parsePhotoLayout(bImg.attrs.title)
        const photo = localPhoto(bImg.attrs.src) ? getPhoto?.(bImg.attrs.src) : null
        if (!layout.album && !layout.single && layout.size === 'auto' && layout.align === 'center' && !isPanoramaPhoto(photo)) {
          runItems.push({ kind: 'photo', block: b, imagePos: b.from + 1, imageNode: bImg })
          runBlocks.push(b)
          j += 1
          continue
        }
        break
      }
      if (standaloneVideoInBlock(b.node)) {
        runItems.push({ kind: 'video', block: b })
        runBlocks.push(b)
        j += 1
        continue
      }
      if (runItems.length > 0 && j + 1 < blocks.length && shortLeadCaptionInBlock(b.node) && standaloneVideoInBlock(blocks[j + 1].node)) {
        runBlocks.push(b, blocks[j + 1])
        runItems.push({ kind: 'video', block: blocks[j + 1] })
        j += 2
        continue
      }
      break
    }

    if (runItems.length >= 3) {
      const photoCount = runItems.filter((x) => x.kind === 'photo').length
      const videoCount = runItems.filter((x) => x.kind === 'video').length
      groups.push({
        explicit: false,
        albumId: null,
        items: runItems,
        blocks: runBlocks,
        startPos: runBlocks[0].from,
        endPos: runBlocks[runBlocks.length - 1].to,
        photoCount,
        videoCount,
      })
      i = j
      continue
    }
    i += 1
  }
  return groups
}

function ungroupAlbum(view, group) {
  const { state } = view
  const tr = closeHistory(state.tr)
  for (const item of group.items) {
    if (item.kind !== 'photo') continue
    const liveNode = tr.doc.nodeAt(item.imagePos)
    if (!liveNode || liveNode.type.name !== 'image') continue
    const layout = parsePhotoLayout(liveNode.attrs.title)
    if (group.explicit) {
      layout.album = null
      layout.single = group.items.length >= 3
    } else {
      layout.single = true
    }
    tr.setNodeMarkup(item.imagePos, null, { ...liveNode.attrs, title: serializePhotoLayout(layout) })
  }
  view.dispatch(tr)
  view.focus()
}

function buildAlbumHeader(group, getView, onAppendAlbumPhotos) {
  const bar = document.createElement('div')
  bar.className = 'live-album-header'
  bar.contentEditable = 'false'

  const info = document.createElement('span')
  info.className = 'live-album-title'
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', 'M4 6h12v13H4zM8 3h12v13M4 15l4-4 3 3 2-2 3 3')
  svg.append(path)

  const parts = []
  if (group.photoCount) parts.push(`${group.photoCount} 张照片`)
  if (group.videoCount) parts.push(`${group.videoCount} 段视频`)
  const labelText = group.explicit && group.photoCount + group.videoCount < 2
    ? '相册 · 1 张照片（再添加 1 张即可左右滑动）'
    : `${group.explicit ? '相册' : '自动相册'} · ${parts.join('、')}`
  const textNode = document.createElement('span')
  textNode.textContent = labelText
  info.append(svg, textNode)

  const actions = document.createElement('span')
  actions.className = 'live-album-actions'

  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'live-album-btn'
  addBtn.textContent = '+ 添加照片'
  addBtn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation() })
  addBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    onAppendAlbumPhotos?.({ afterPos: group.endPos, albumId: group.albumId })
  })

  const splitBtn = document.createElement('button')
  splitBtn.type = 'button'
  splitBtn.className = 'live-album-btn'
  splitBtn.textContent = '拆分为单图'
  splitBtn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation() })
  splitBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const currentView = getView()
    if (currentView) ungroupAlbum(currentView, group)
  })

  actions.append(addBtn, splitBtn)
  bar.append(info, actions)
  return bar
}

function autoKindForPhoto(photo, imgEl) {
  const w = photo?.width || imgEl?.naturalWidth || 0
  const h = photo?.height || imgEl?.naturalHeight || 0
  if (!w || !h) return 'landscape'
  const ratio = w / h
  if (ratio < 0.62) return 'tall'
  if (ratio < 0.95) return 'portrait'
  return 'landscape'
}

const toolIcons = {
  drag: 'M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01',
  up: 'M12 19V5m-6 6 6-6 6 6',
  down: 'M12 5v14m-6-6 6 6 6-6',
  alignLeft: 'M4 6h16M4 12h10M4 18h14',
  alignCenter: 'M4 6h16M7 12h10M5 18h14',
  alignRight: 'M4 6h16M10 12h10M6 18h14',
  cover: 'M3 5h18v14H3zM3 15l5-5 4 4 3-3 6 5M8.5 9.5h.01',
  remove: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3',
}

function makeToolButton(iconName, label, extraClass = '') {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `live-photo-tool${extraClass ? ` ${extraClass}` : ''}`
  button.title = label
  button.setAttribute('aria-label', label)
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', toolIcons[iconName])
  svg.append(path)
  button.append(svg)
  return button
}

function makeTextToolButton(text, label, value) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'live-photo-tool live-photo-size-btn'
  button.textContent = text
  button.title = label
  button.dataset.size = value
  button.setAttribute('aria-label', label)
  return button
}

function makeToolSep() {
  const sep = document.createElement('span')
  sep.className = 'live-photo-tool-sep'
  sep.setAttribute('aria-hidden', 'true')
  return sep
}

function movePhotoBlock(view, pos, direction) {
  const { state } = view
  const $pos = state.doc.resolve(pos)
  if ($pos.depth < 1) return false
  const index = $pos.index(0)
  const targetIndex = index + direction
  if (targetIndex < 0 || targetIndex >= state.doc.childCount) return false

  const blockStart = $pos.before(1)
  const blockEnd = $pos.after(1)
  const block = state.doc.child(index)
  const tr = closeHistory(state.tr)
  let nextPhotoBlockStart

  if (direction < 0) {
    const prev = state.doc.child(targetIndex)
    const prevStart = blockStart - prev.nodeSize
    tr.replaceWith(prevStart, blockEnd, [block, prev])
    nextPhotoBlockStart = prevStart
  } else {
    const next = state.doc.child(targetIndex)
    const nextEnd = blockEnd + next.nodeSize
    tr.replaceWith(blockStart, nextEnd, [next, block])
    nextPhotoBlockStart = blockStart + next.nodeSize
  }

  const innerOffset = pos - blockStart
  const targetPos = nextPhotoBlockStart + innerOffset
  if (targetPos >= 0 && targetPos < tr.doc.content.size) {
    try {
      tr.setSelection(NodeSelection.create(tr.doc, targetPos))
    } catch {
      tr.setSelection(TextSelection.near(tr.doc.resolve(nextPhotoBlockStart)))
    }
  }
  view.dispatch(tr.scrollIntoView())
  view.focus()
  return true
}

function movePhotoBlockToIndex(view, sourcePos, targetBlockIndex) {
  const { state } = view
  const $pos = state.doc.resolve(sourcePos)
  if ($pos.depth < 1) return false
  const fromIndex = $pos.index(0)
  if (targetBlockIndex === fromIndex || targetBlockIndex === fromIndex + 1) return false

  const blockStart = $pos.before(1)
  const blockEnd = $pos.after(1)
  const block = state.doc.child(fromIndex)
  const innerOffset = sourcePos - blockStart

  // Calculate destination offset in original document
  let destPos = 0
  const clampedTarget = Math.max(0, Math.min(state.doc.childCount, targetBlockIndex))
  for (let i = 0; i < clampedTarget; i++) {
    destPos += state.doc.child(i).nodeSize
  }

  const tr = closeHistory(state.tr)
  if (destPos > blockEnd) {
    tr.insert(destPos, block)
    tr.delete(blockStart, blockEnd)
    const finalStart = destPos - block.nodeSize
    try {
      tr.setSelection(NodeSelection.create(tr.doc, finalStart + innerOffset))
    } catch {}
  } else {
    tr.delete(blockStart, blockEnd)
    tr.insert(destPos, block)
    try {
      tr.setSelection(NodeSelection.create(tr.doc, destPos + innerOffset))
    } catch {}
  }
  view.dispatch(tr.scrollIntoView())
  view.focus()
  return true
}

function deletePhotoNode(view, pos) {
  const { state } = view
  const $pos = state.doc.resolve(pos)
  const tr = closeHistory(state.tr)
  if ($pos.depth >= 1 && $pos.parent.type.name === 'paragraph' && $pos.parent.childCount === 1) {
    const from = $pos.before(1)
    const to = $pos.after(1)
    tr.delete(from, to)
    if (tr.doc.childCount === 0) {
      tr.insert(0, state.schema.nodes.paragraph.create())
    }
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(from, tr.doc.content.size))))
  } else {
    const node = state.doc.nodeAt(pos)
    if (!node) return false
    tr.delete(pos, pos + node.nodeSize)
  }
  view.dispatch(tr.scrollIntoView())
  view.focus()
  return true
}

function focusAfterPhoto(view, pos) {
  const { state } = view
  const $pos = state.doc.resolve(pos)
  const after = $pos.depth >= 1 ? $pos.after(1) : pos + 1
  if (after >= state.doc.content.size) {
    const tr = state.tr.insert(after, state.schema.nodes.paragraph.create())
    tr.setSelection(TextSelection.create(tr.doc, after + 1))
    view.dispatch(tr.scrollIntoView())
  } else {
    const tr = state.tr.setSelection(TextSelection.near(state.doc.resolve(after), 1))
    view.dispatch(tr.scrollIntoView())
  }
  view.focus()
}

function photoNodeView(initial, view, getPos, { getPhoto, onSetCover, dragState }) {
  let current = initial
  let composing = false

  const dom = document.createElement('span')
  dom.className = 'live-photo'
  dom.contentEditable = 'false'

  const frame = document.createElement('span')
  frame.className = 'live-photo-frame'

  const image = document.createElement('img')
  image.loading = 'lazy'
  image.decoding = 'async'
  image.referrerPolicy = 'no-referrer'
  image.draggable = false

  /* Floating Toolbar: Reorder + Size + Align + Cover/Delete */
  const tools = document.createElement('span')
  tools.className = 'live-photo-tools'
  tools.setAttribute('role', 'toolbar')
  tools.setAttribute('aria-label', '照片位置与大小')

  const dragBtn = makeToolButton('drag', '按住拖动以调整照片位置', 'live-photo-drag-handle')
  dragBtn.draggable = true
  const upButton = makeToolButton('up', '上移一段')
  const downButton = makeToolButton('down', '下移一段')

  const sizeButtons = [
    makeTextToolButton('小', '小图（适合手机截图/细节）', 'sm'),
    makeTextToolButton('中', '中图（与正文等宽）', 'md'),
    makeTextToolButton('大', '大图（宽幅画廊）', 'lg'),
    makeTextToolButton('满', '通栏大图（沉浸宽幅）', 'full'),
  ]

  const alignLeftBtn = makeToolButton('alignLeft', '居左对齐', 'live-photo-align-btn')
  alignLeftBtn.dataset.align = 'left'
  const alignCenterBtn = makeToolButton('alignCenter', '居中对齐', 'live-photo-align-btn')
  alignCenterBtn.dataset.align = 'center'
  const alignRightBtn = makeToolButton('alignRight', '居右对齐', 'live-photo-align-btn')
  alignRightBtn.dataset.align = 'right'
  const alignButtons = [alignLeftBtn, alignCenterBtn, alignRightBtn]

  const captionButton = makeTextToolButton('图注', '添加或编辑图片说明', 'caption')
  const coverButton = makeToolButton('cover', '设为封面')
  const removeButton = makeToolButton('remove', '删除照片', 'is-danger')

  tools.append(
    dragBtn, upButton, downButton,
    makeToolSep(),
    ...sizeButtons,
    makeToolSep(),
    ...alignButtons,
    makeToolSep(),
    captionButton, coverButton, removeButton,
  )

  /* Interactive Right-edge Drag Resize Handle */
  const resizeHandle = document.createElement('span')
  resizeHandle.className = 'live-photo-resizer'
  resizeHandle.title = '左右拖动调整图片大小'
  resizeHandle.setAttribute('role', 'separator')
  resizeHandle.setAttribute('aria-orientation', 'vertical')
  resizeHandle.setAttribute('aria-label', '拖动调整图片大小')

  const sizeBadge = document.createElement('span')
  sizeBadge.className = 'live-photo-size-badge'
  sizeBadge.hidden = true

  frame.append(image, tools, resizeHandle, sizeBadge)

  const captionWrap = document.createElement('span')
  captionWrap.className = 'live-photo-caption-wrap'
  const captionInput = document.createElement('input')
  captionInput.type = 'text'
  captionInput.className = 'live-photo-caption-input'
  captionInput.placeholder = '添加图注…'
  captionInput.setAttribute('aria-label', '图片说明')
  captionWrap.append(captionInput)

  dom.append(frame, captionWrap)

  const updateNodeAttrs = (patch) => {
    const position = getPos()
    if (typeof position !== 'number') return
    const liveNode = view.state.doc.nodeAt(position)
    if (!liveNode || liveNode.type !== current.type) return
    view.dispatch(view.state.tr.setNodeMarkup(position, null, { ...liveNode.attrs, ...patch }))
  }

  const updateLayout = (mutate) => {
    const layout = parsePhotoLayout(current.attrs.title)
    mutate(layout)
    const nextTitle = serializePhotoLayout(layout)
    if (nextTitle !== (current.attrs.title || '')) {
      updateNodeAttrs({ title: nextTitle })
    }
  }

  const commitCaption = () => {
    const position = getPos()
    if (typeof position !== 'number') return
    const nextAlt = captionInput.value
    const liveNode = view.state.doc.nodeAt(position)
    if (!liveNode || liveNode.type !== current.type) return
    if (nextAlt !== liveNode.attrs.alt) {
      view.dispatch(view.state.tr.setNodeMarkup(position, null, { ...liveNode.attrs, alt: nextAlt }))
    }
  }

  const applyFrameStyle = (node) => {
    const { src, title } = node.attrs
    const inline = inlineEmoji(src)
    if (inline) {
      dom.removeAttribute('data-size')
      dom.removeAttribute('data-align')
      dom.removeAttribute('data-kind')
      frame.style.removeProperty('--custom-w')
      return
    }
    const photo = localPhoto(src) ? getPhoto?.(src) : null
    const kind = autoKindForPhoto(photo, image)
    const layout = parsePhotoLayout(title)
    dom.dataset.kind = kind
    dom.dataset.size = layout.size
    dom.dataset.align = layout.align
    if (layout.size === 'custom' && layout.widthPct) {
      frame.style.setProperty('--custom-w', `${layout.widthPct}%`)
    } else {
      frame.style.removeProperty('--custom-w')
    }

    sizeButtons.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(layout.size === btn.dataset.size))
    })
    alignButtons.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(layout.align === btn.dataset.align))
    })
  }

  const refresh = (node) => {
    current = node
    const { src, alt } = node.attrs
    const inline = inlineEmoji(src)
    dom.classList.toggle('live-photo-inline', inline)
    dom.dataset.hasCaption = alt ? 'true' : 'false'
    image.alt = alt
    tools.hidden = inline
    resizeHandle.hidden = inline
    captionWrap.hidden = inline
    coverButton.hidden = inline || !localPhoto(src)

    if (!inline && document.activeElement !== captionInput) {
      captionInput.value = alt || ''
    }

    if (localPhoto(src)) {
      const photo = getPhoto?.(src)
      const address = photo?.small && localPhoto(photo.small) ? photo.small : src
      if (image.getAttribute('src') !== address) image.setAttribute('src', address)
      if (photo?.width > 0 && photo?.height > 0) {
        image.width = photo.width
        image.height = photo.height
      }
    } else if (remotePhoto(src)) {
      if (image.getAttribute('src') !== src) image.setAttribute('src', src)
    } else {
      image.removeAttribute('src')
    }
    applyFrameStyle(node)
  }

  image.addEventListener('load', () => applyFrameStyle(current))
  refresh(initial)

  /* Prevent focus theft on buttons EXCEPT the native drag handle */
  const preventSteal = (event) => {
    if (dragBtn.contains(event.target)) return
    event.preventDefault()
    event.stopPropagation()
  }
  tools.addEventListener('mousedown', preventSteal)

  /* Drag-and-drop vertical reorder */
  dragBtn.addEventListener('dragstart', (event) => {
    const pos = getPos()
    if (typeof pos !== 'number') return
    dragState.sourcePos = pos
    dom.classList.add('is-dragging')
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-tripod-photo', String(pos))
    event.dataTransfer.setDragImage(frame, Math.min(80, frame.clientWidth / 2), 24)
  })
  dragBtn.addEventListener('dragend', () => {
    dragState.sourcePos = null
    dragState.clearIndicator()
    dom.classList.remove('is-dragging')
  })

  upButton.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    const pos = getPos()
    if (typeof pos === 'number') movePhotoBlock(view, pos, -1)
  })
  downButton.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    const pos = getPos()
    if (typeof pos === 'number') movePhotoBlock(view, pos, 1)
  })

  sizeButtons.forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const picked = btn.dataset.size
      updateLayout((layout) => {
        layout.album = null
        layout.widthPct = null
        layout.size = layout.size === picked ? 'auto' : picked
        if (layout.size === 'full' || layout.size === 'lg') layout.align = 'center'
      })
    })
  })

  alignButtons.forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const picked = btn.dataset.align
      updateLayout((layout) => {
        layout.album = null
        layout.align = picked
        // If user left/right aligns a full-width landscape photo, step it to medium so alignment is immediately visible.
        if (picked !== 'center' && (layout.size === 'full' || layout.size === 'lg' || (layout.size === 'auto' && dom.dataset.kind === 'landscape'))) {
          layout.size = 'md'
          layout.widthPct = null
        }
      })
    })
  })

  captionButton.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    dom.dataset.editingCaption = 'true'
    captionInput.focus()
    captionInput.select()
  })
  coverButton.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    onSetCover?.(current.attrs.src)
  })
  removeButton.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    const pos = getPos()
    if (typeof pos === 'number') deletePhotoNode(view, pos)
  })

  /* Interactive edge drag-to-resize */
  resizeHandle.addEventListener('pointerdown', (event) => {
    event.preventDefault()
    event.stopPropagation()
    const containerWidth = dom.clientWidth || view.dom.clientWidth || 780
    const startX = event.clientX
    const startWidth = frame.getBoundingClientRect().width
    const align = dom.dataset.align || 'center'
    const multiplier = align === 'center' ? 2 : align === 'right' ? -1 : 1
    let latestPct = Math.round((startWidth / containerWidth) * 100)

    dom.classList.add('is-resizing')
    sizeBadge.hidden = false
    sizeBadge.textContent = `${Math.max(25, Math.min(100, latestPct))}%`
    resizeHandle.setPointerCapture?.(event.pointerId)

    const onMove = (moveEvent) => {
      const dx = (moveEvent.clientX - startX) * multiplier
      const nextWidth = Math.max(containerWidth * 0.25, Math.min(containerWidth, startWidth + dx))
      latestPct = Math.round((nextWidth / containerWidth) * 100)
      dom.dataset.size = 'custom'
      frame.style.setProperty('--custom-w', `${latestPct}%`)
      sizeBadge.textContent = `${latestPct}%`
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dom.classList.remove('is-resizing')
      sizeBadge.hidden = true
      updateLayout((layout) => {
        layout.album = null
        if (latestPct >= 97) {
          layout.size = 'lg'
          layout.widthPct = null
        } else {
          layout.size = 'custom'
          layout.widthPct = Math.max(25, Math.min(100, latestPct))
        }
      })
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  })

  captionInput.addEventListener('compositionstart', () => { composing = true })
  captionInput.addEventListener('compositionend', () => {
    composing = false
    commitCaption()
  })
  captionInput.addEventListener('input', () => {
    dom.dataset.hasCaption = captionInput.value ? 'true' : 'false'
    if (!composing) commitCaption()
  })
  captionInput.addEventListener('blur', () => {
    delete dom.dataset.editingCaption
    commitCaption()
  })
  captionInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commitCaption()
      const pos = getPos()
      if (typeof pos === 'number') focusAfterPhoto(view, pos)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      commitCaption()
      captionInput.blur()
      view.focus()
    }
  })

  const onDblClick = (event) => {
    if (inlineEmoji(current.attrs.src)) return
    if (event.target === captionInput || tools.contains(event.target) || event.target === resizeHandle) return
    event.preventDefault()
    captionInput.focus()
    captionInput.select()
  }
  dom.addEventListener('dblclick', onDblClick)

  return {
    dom,
    stopEvent(event) {
      return event.target === captionInput
        || captionWrap.contains(event.target)
        || tools.contains(event.target)
        || event.target === resizeHandle
    },
    ignoreMutation() {
      return true
    },
    update(node) {
      if (node.type !== current.type) return false
      refresh(node)
      return true
    },
    destroy() {
      dom.removeEventListener('dblclick', onDblClick)
      tools.removeEventListener('mousedown', preventSteal)
    },
  }
}

function hasMark(state, markType) {
  if (!markType) return false
  const { from, $from, to, empty } = state.selection
  if (empty) return Boolean(markType.isInSet(state.storedMarks || $from.marks()))
  return state.doc.rangeHasMark(from, to, markType)
}

function activeLinkHref(state) {
  const linkType = state.schema.marks.link
  if (!linkType) return ''
  const { from, $from, to, empty } = state.selection
  if (empty) {
    const mark = linkType.isInSet(state.storedMarks || $from.marks())
    return mark?.attrs.href || ''
  }
  let href = ''
  state.doc.nodesBetween(from, to, (node) => {
    if (href) return false
    const mark = linkType.isInSet(node.marks)
    if (mark) href = mark.attrs.href || ''
  })
  return href
}

function findLinkRange(state) {
  const linkType = state.schema.marks.link
  const { $from } = state.selection
  const mark = linkType?.isInSet($from.marks())
  if (!mark) return null
  const parent = $from.parent
  const parentStart = $from.start()
  let index = $from.index()
  if (index >= parent.childCount && index > 0) index -= 1
  if (!parent.childCount) return null
  const offsetAt = (targetIdx) => {
    let offset = parentStart
    for (let i = 0; i < targetIdx; i++) offset += parent.child(i).nodeSize
    return offset
  }
  let left = index
  while (left > 0 && linkType.isInSet(parent.child(left - 1).marks)?.attrs.href === mark.attrs.href) {
    left -= 1
  }
  let right = index
  while (right + 1 < parent.childCount && linkType.isInSet(parent.child(right + 1).marks)?.attrs.href === mark.attrs.href) {
    right += 1
  }
  return { from: offsetAt(left), to: offsetAt(right) + parent.child(right).nodeSize, href: mark.attrs.href }
}

function hasAncestor(state, nodeName) {
  const { $from } = state.selection
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === nodeName) return true
  }
  return false
}

function readSelectionState(state) {
  const { selection } = state
  const { from, to, $from } = selection
  const parent = $from.parent
  const image = selection instanceof NodeSelection && selection.node.type.name === 'image' && !inlineEmoji(selection.node.attrs.src)
  const linkHref = activeLinkHref(state)
  const selectedText = from < to ? state.doc.textBetween(from, to, ' ') : ''
  return {
    from,
    to,
    image,
    linkHref,
    selectedText,
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
    active: {
      heading: parent.type.name === 'heading' && parent.attrs.level === 2,
      heading3: parent.type.name === 'heading' && parent.attrs.level === 3,
      bold: hasMark(state, state.schema.marks.strong),
      italic: hasMark(state, state.schema.marks.emphasis),
      link: Boolean(linkHref),
      list: hasAncestor(state, 'bullet_list'),
      orderedList: hasAncestor(state, 'ordered_list'),
      blockquote: hasAncestor(state, 'blockquote'),
    },
  }
}

export async function createLiveEditor(root, { markdown, onChange, onSelection, onPasteImages, onAppendAlbumPhotos, onSetCover, onRequestLink, getPhoto }) {
  let replacing = false
  let source = markdown
  let view
  let parse
  let command

  /* Shared drag-reorder indicator state */
  const dropLine = document.createElement('div')
  dropLine.className = 'live-drop-indicator'
  dropLine.hidden = true
  root.append(dropLine)

  const dragState = {
    sourcePos: null,
    targetIndex: null,
    clearIndicator() {
      dropLine.hidden = true
      this.targetIndex = null
    },
  }

  function findDropTarget(editorView, clientY) {
    const children = Array.from(editorView.dom.children)
    if (!children.length) return { index: 0, y: 0 }
    const rootRect = root.getBoundingClientRect()
    for (let i = 0; i < children.length; i++) {
      const rect = children[i].getBoundingClientRect()
      const mid = rect.top + rect.height / 2
      if (clientY < mid) {
        return { index: i, y: rect.top - rootRect.top - 4 }
      }
    }
    const last = children[children.length - 1].getBoundingClientRect()
    return { index: children.length, y: last.bottom - rootRect.top + 4 }
  }

  function emitSelection() {
    if (!view) return
    onSelection?.(readSelectionState(view.state))
  }

  function focusSelectedCaption() {
    const { selection } = view.state
    if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image' || inlineEmoji(selection.node.attrs.src)) {
      return false
    }
    const domNode = view.nodeDOM(selection.from)
    const input = domNode instanceof Element ? domNode.querySelector('.live-photo-caption-input') : null
    if (input instanceof HTMLInputElement) {
      input.focus()
      input.select()
      return true
    }
    return false
  }

  function format(action, payload) {
    if (action === 'caption') {
      return focusSelectedCaption()
    }
    view.focus()
    const { state } = view
    if (action === 'undo') {
      const ran = undo(state, view.dispatch)
      emitSelection()
      return ran
    }
    if (action === 'redo') {
      const ran = redo(state, view.dispatch)
      emitSelection()
      return ran
    }
    if (action === 'bold') return command.call(toggleStrongCommand.key)
    if (action === 'italic') return command.call(toggleEmphasisCommand.key)
    if (action === 'heading') {
      const node = state.selection.$from.parent
      const level = node.type.name === 'heading' && node.attrs.level === 2 ? 0 : 2
      return command.call(wrapInHeadingCommand.key, level)
    }
    if (action === 'heading3') {
      const node = state.selection.$from.parent
      const level = node.type.name === 'heading' && node.attrs.level === 3 ? 0 : 3
      return command.call(wrapInHeadingCommand.key, level)
    }
    if (action === 'blockquote') {
      if (hasAncestor(state, 'blockquote')) return lift(state, view.dispatch)
      return command.call(wrapInBlockquoteCommand.key)
    }
    if (action === 'list') {
      const { $from } = state.selection
      const { list_item: item, bullet_list: list } = state.schema.nodes
      for (let depth = $from.depth; depth > 0; depth--) {
        if ($from.node(depth).type === list) return liftListItem(item)(state, view.dispatch)
      }
      return command.call(wrapInBulletListCommand.key)
    }
    if (action === 'orderedList') {
      const { $from } = state.selection
      const { list_item: item, ordered_list: list } = state.schema.nodes
      for (let depth = $from.depth; depth > 0; depth--) {
        if ($from.node(depth).type === list) return liftListItem(item)(state, view.dispatch)
      }
      return command.call(wrapInOrderedListCommand.key)
    }
    if (action === 'hr') {
      return command.call(insertHrCommand.key)
    }
    if (action === 'link') {
      const linkType = state.schema.marks.link
      const url = typeof payload?.href === 'string' ? payload.href.trim() : ''
      const label = typeof payload?.text === 'string' ? payload.text.trim() : ''
      if (!url) {
        const range = state.selection.empty ? findLinkRange(state) : { from: state.selection.from, to: state.selection.to }
        if (!range) return false
        view.dispatch(state.tr.removeMark(range.from, range.to, linkType))
        return true
      }
      if (!linkAddress(url)) return false
      const mark = linkType.create({ href: url })
      if (!state.selection.empty) {
        const { from, to } = state.selection
        if (label && label !== state.doc.textBetween(from, to, ' ')) {
          view.dispatch(state.tr.replaceWith(from, to, state.schema.text(label, [mark])).scrollIntoView())
        } else {
          view.dispatch(state.tr.removeMark(from, to, linkType).addMark(from, to, mark).scrollIntoView())
        }
        return true
      }
      const existing = findLinkRange(state)
      if (existing) {
        const text = label || state.doc.textBetween(existing.from, existing.to, ' ')
        view.dispatch(state.tr.replaceWith(existing.from, existing.to, state.schema.text(text, [mark])).scrollIntoView())
        return true
      }
      view.dispatch(state.tr.replaceSelectionWith(state.schema.text(label || url, [mark]), false).scrollIntoView())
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
      decorations(state) {
        const groups = findAlbumGroups(state.doc, getPhoto)
        if (!groups.length) return DecorationSet.empty
        const decos = []
        for (const group of groups) {
          decos.push(Decoration.widget(
            group.startPos,
            () => buildAlbumHeader(group, () => view, onAppendAlbumPhotos),
            { side: -1, ignoreSelection: true, key: `album-${group.startPos}-${group.photoCount}-${group.videoCount}-${group.albumId || 'auto'}` },
          ))
          group.blocks.forEach((block, idx) => {
            const cls = [
              'live-album-block',
              idx === 0 ? 'live-album-block-first' : '',
              idx === group.blocks.length - 1 ? 'live-album-block-last' : '',
            ].filter(Boolean).join(' ')
            decos.push(Decoration.node(block.from, block.to, { class: cls }))
          })
        }
        return DecorationSet.create(state.doc, decos)
      },
      nodeViews: {
        image: (node, editorView, getPos) => photoNodeView(node, editorView, getPos, { getPhoto, onSetCover, dragState }),
      },
      handleDOMEvents: {
        paste(_view, event) {
          const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
          if (!files.length || !onPasteImages) return false
          event.preventDefault()
          onPasteImages(files)
          return true
        },
        dragover(editorView, event) {
          if (dragState.sourcePos === null) return false
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          const { index, y } = findDropTarget(editorView, event.clientY)
          dragState.targetIndex = index
          dropLine.style.top = `${y}px`
          dropLine.hidden = false
          return true
        },
        dragleave(editorView, event) {
          if (dragState.sourcePos === null) return false
          if (!editorView.dom.contains(event.relatedTarget)) {
            dragState.clearIndicator()
          }
          return false
        },
        drop(editorView, event) {
          if (dragState.sourcePos !== null) {
            event.preventDefault()
            const fromPos = dragState.sourcePos
            const targetIndex = dragState.targetIndex ?? findDropTarget(editorView, event.clientY).index
            dragState.sourcePos = null
            dragState.clearIndicator()
            movePhotoBlockToIndex(editorView, fromPos, targetIndex)
            return true
          }
          const files = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith('image/'))
          if (!files.length || !onPasteImages) return false
          event.preventDefault()
          const coords = editorView.posAtCoords({ left: event.clientX, top: event.clientY })
          if (coords && Number.isInteger(coords.pos)) {
            const tr = editorView.state.tr.setSelection(TextSelection.near(editorView.state.doc.resolve(coords.pos)))
            editorView.dispatch(tr)
          }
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
      handleKeyDown(editorView, event) {
        if (event.isComposing) return false
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
          event.preventDefault()
          onRequestLink?.(readSelectionState(editorView.state))
          return true
        }
        const { selection } = editorView.state
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          const link = selection.$from.marks().find(mark => mark.type.name === 'link')
          if (link && localVideo(link.attrs.href)) {
            playVideo(link.attrs.href)
            return true
          }
        }
        if (event.key === 'Enter' && selection instanceof NodeSelection && selection.node.type.name === 'image') {
          event.preventDefault()
          return focusSelectedCaption()
        }
        return false
      },
    },
    view() {
      return {
        update(editorView, previous) {
          if (replacing) return
          const docChanged = !previous.doc.eq(editorView.state.doc)
          const selectionChanged = !previous.selection.eq(editorView.state.selection)
          if (docChanged) {
            source = ctx.get(serializerCtx)(editorView.state.doc)
            onChange?.(source)
          }
          if (docChanged || selectionChanged) {
            onSelection?.(readSelectionState(editorView.state))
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

  emitSelection()

  return {
    getMarkdown() { return source },
    getSelectionState() { return readSelectionState(view.state) },
    setMarkdown(markdown) {
      const doc = parse(markdown)
      replacing = true
      try {
        view.updateState(EditorState.create({ doc, plugins: view.state.plugins }))
        source = markdown
      } finally {
        replacing = false
      }
      emitSelection()
    },
    destroy() {
      dropLine.remove()
      return editor.destroy()
    },
    headings() {
      const list = []
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'heading' && node.attrs.level === 2 && node.textContent.trim()) {
          list.push({ text: node.textContent, pos: pos + 1 })
        }
      })
      return list
    },
    activeHeadingIndex(thresholdY) {
      const nodes = Array.from(view.dom.querySelectorAll('h2')).filter((el) => el.textContent.trim())
      let active = -1
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].getBoundingClientRect().top <= thresholdY) active = i
        else break
      }
      return active
    },
    jump(pos) {
      const { state } = view
      if (!Number.isInteger(pos) || pos < 0 || pos > state.doc.content.size) return
      const domPos = view.domAtPos(pos)
      const heading = domPos.node instanceof Element
        ? domPos.node.closest('h2')
        : domPos.node.parentElement?.closest('h2')
      view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(pos))))
      if (heading) {
        heading.scrollIntoView({ behavior: 'auto', block: 'start' })
      } else {
        view.dispatch(view.state.tr.scrollIntoView())
      }
      view.focus()
    },
    focusStart() {
      const { state } = view
      view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(0))))
      view.focus()
    },
    format,
    insertPhotos(photos, { albumId } = {}) {
      const { state } = view
      const { paragraph, image } = state.schema.nodes
      const title = albumId ? `album=${albumId}` : ''
      const nodes = photos.filter(photo => localPhoto(photo.src)).map(photo =>
        paragraph.create(null, image.create({ src: photo.src, alt: photo.caption ?? '', title })))
      if (!nodes.length) return
      const content = new Slice(Fragment.fromArray(nodes), 0, 0)
      const { selection } = state
      const { $from } = selection
      const tr = closeHistory(state.tr)
      if (selection.empty && $from.depth === 1 && $from.parent.isTextblock &&
        ($from.parentOffset === 0 || $from.parentOffset === $from.parent.content.size)) {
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
    insertAlbum(photos, albumId) {
      return this.insertPhotos(photos, { albumId })
    },
    appendToAlbum(photos, { afterPos, albumId }) {
      const { state } = view
      const { paragraph, image } = state.schema.nodes
      const title = albumId ? `album=${albumId}` : ''
      const nodes = photos.filter(photo => localPhoto(photo.src)).map(photo =>
        paragraph.create(null, image.create({ src: photo.src, alt: photo.caption ?? '', title })))
      if (!nodes.length) return
      const pos = Math.max(0, Math.min(state.doc.content.size, afterPos))
      const tr = closeHistory(state.tr).insert(pos, Fragment.fromArray(nodes))
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos + nodes.reduce((s, n) => s + n.nodeSize, 0), tr.doc.content.size)), -1))
      view.dispatch(tr.scrollIntoView())
      view.focus()
    },
    focus() { view.focus() },
  }
}
