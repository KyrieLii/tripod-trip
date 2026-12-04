const progressBar = document.querySelector('.read-progress-bar');
const contents = document.querySelector('.contents');
const coverEl = document.querySelector('.cover');
let rafId = 0;

function readScrollRatio() {
  const max = document.documentElement.scrollHeight - window.innerHeight;
  return max > 0 ? Math.max(0, Math.min(1, window.scrollY / max)) : 0;
}

function updateProgress() {
  const ratio = readScrollRatio();
  if (progressBar) progressBar.style.transform = `scaleX(${ratio})`;
  return ratio;
}

if (contents) {
  const toggle = contents.querySelector('.contents-toggle') || contents.querySelector('button');
  const panel = contents.querySelector('.contents-panel');
  const currentLabel = contents.querySelector('.contents-current');
  const progressLabel = contents.querySelector('.contents-progress');
  const railBadge = contents.querySelector('.contents-rail-badge');
  const list = contents.querySelector('ol');
  const links = Array.from(list.querySelectorAll('a'));
  const headings = links.map(link => document.getElementById(link.hash.slice(1)));
  const pad = links.length >= 10 ? 2 : 1;
  let current = -1;
  let scrollIdleTimer = 0;
  let suppressScrollCollapseUntil = 0;

  function revealCurrent() {
    const link = links[current];
    if (!link || !list.clientHeight) return;
    const bounds = list.getBoundingClientRect();
    const item = link.getBoundingClientRect();
    if (item.top < bounds.top || item.bottom > bounds.bottom) {
      list.scrollTop += item.top - bounds.top - (bounds.height - item.height) / 2;
    }
  }

  function setExpanded(open) {
    toggle.setAttribute('aria-expanded', String(open));
    if (open) revealCurrent();
  }

  function syncCoverOverlap() {
    if (!coverEl || !panel) {
      delete contents.dataset.overCover;
      return;
    }
    const coverBottom = coverEl.getBoundingClientRect().bottom;
    const panelTop = panel.getBoundingClientRect().top || window.innerHeight * 0.2;
    if (coverBottom > panelTop - 16) contents.dataset.overCover = 'true';
    else delete contents.dataset.overCover;
  }

  contents.classList.add('interactive');
  toggle.addEventListener('click', () => setExpanded(toggle.getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('click', event => {
    const anchor = event.target.closest('a');
    if (anchor && contents.contains(anchor)) {
      suppressScrollCollapseUntil = Date.now() + 250;
      delete contents.dataset.scrolling;
      setExpanded(false);
    } else if (!contents.contains(event.target)) {
      setExpanded(false);
    }
  });
  contents.addEventListener('keydown', event => {
    if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
      setExpanded(false);
      toggle.focus();
    }
  });
  contents.addEventListener('focusout', event => {
    if (event.relatedTarget && !contents.contains(event.relatedTarget)) setExpanded(false);
  });

  function updateChapter() {
    const ratio = updateProgress();
    const pct = Math.round(ratio * 100);
    syncCoverOverlap();

    const threshold = Math.min(180, window.innerHeight * 0.24);
    const atEnd = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    const index = atEnd ? links.length - 1 : headings.findLastIndex(heading => heading && heading.getBoundingClientRect().top <= threshold);

    if (progressLabel) {
      progressLabel.textContent = index >= 0
        ? `${index + 1} / ${links.length} · ${pct}%`
        : `${links.length} 节 · ${pct}%`;
    }
    if (railBadge) {
      const curNum = index >= 0 ? String(index + 1).padStart(pad, '0') : '00';
      const totalNum = String(links.length).padStart(pad, '0');
      railBadge.textContent = `${curNum} / ${totalNum}`;
    }

    if (index === current) return;
    current = index;
    links.forEach((link, idx) => {
      if (idx === current) {
        link.setAttribute('aria-current', 'location');
        link.dataset.state = 'current';
      } else {
        link.removeAttribute('aria-current');
        link.dataset.state = idx < current ? 'past' : 'upcoming';
      }
    });
    if (currentLabel) {
      const text = links[current]?.querySelector('.contents-title')?.textContent?.trim() || '';
      currentLabel.textContent = text;
    }
    revealCurrent();
  }

  function markScrolling() {
    if (Date.now() < suppressScrollCollapseUntil) return;
    if (window.scrollY > 40) {
      contents.dataset.scrolling = 'true';
    } else {
      delete contents.dataset.scrolling;
    }
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => {
      delete contents.dataset.scrolling;
    }, 900);
  }

  function scheduleUpdate() {
    markScrolling();
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      updateChapter();
    });
  }

  window.addEventListener('scroll', scheduleUpdate, { passive: true });
  window.addEventListener('resize', () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      updateChapter();
    });
  });
  window.addEventListener('load', updateChapter);
  updateChapter();
} else if (progressBar) {
  const scheduleProgress = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      updateProgress();
    });
  };
  window.addEventListener('scroll', scheduleProgress, { passive: true });
  window.addEventListener('resize', scheduleProgress);
  window.addEventListener('load', updateProgress);
  updateProgress();
}
