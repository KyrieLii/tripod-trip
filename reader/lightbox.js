const lightbox = document.querySelector('#lightbox');

if (lightbox && typeof lightbox.showModal === 'function') {
  const image = lightbox.querySelector('img');
  const caption = lightbox.querySelector('figcaption');
  const counter = lightbox.querySelector('.lightbox-counter');
  const prevBtn = lightbox.querySelector('.lightbox-prev');
  const nextBtn = lightbox.querySelector('.lightbox-next');
  const closeBtn = lightbox.querySelector('.lightbox-close');
  let items = [];
  let activeIndex = -1;
  let trigger;
  let touchStartX = 0;
  let touchStartY = 0;

  function collectItems() {
    return Array.from(document.querySelectorAll('.photo-link')).filter(link => link.querySelector('img'));
  }

  function preload(index) {
    const target = items[index];
    if (!target) return;
    const pre = new Image();
    if (target.hasAttribute('data-external')) pre.referrerPolicy = 'no-referrer';
    pre.src = target.href;
  }

  function showAt(index) {
    if (!items.length) return;
    activeIndex = (index + items.length) % items.length;
    const link = items[activeIndex];
    const description = link.querySelector('img')?.alt || '';
    image.alt = description;
    image.referrerPolicy = link.hasAttribute('data-external') ? 'no-referrer' : '';
    image.src = link.href;
    caption.textContent = description;
    caption.hidden = !description;
    if (counter) {
      counter.textContent = items.length > 1 ? `${activeIndex + 1} / ${items.length}` : '';
      counter.hidden = items.length <= 1;
    }
    const multi = items.length > 1;
    if (prevBtn) prevBtn.hidden = !multi;
    if (nextBtn) nextBtn.hidden = !multi;
    if (multi) {
      preload((activeIndex + 1) % items.length);
      preload((activeIndex - 1 + items.length) % items.length);
    }
  }

  document.addEventListener('click', (event) => {
    const link = event.target.closest('.photo-link');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey ||
        event.ctrlKey || event.shiftKey || event.altKey) return;

    event.preventDefault();
    trigger = link;
    items = collectItems();
    const index = items.indexOf(link);
    showAt(index >= 0 ? index : 0);
    lightbox.showModal();
  });

  prevBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    showAt(activeIndex - 1);
  });
  nextBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    showAt(activeIndex + 1);
  });
  closeBtn?.addEventListener('click', () => lightbox.close());

  lightbox.addEventListener('click', (event) => {
    if (event.target === lightbox) lightbox.close();
  });

  lightbox.addEventListener('keydown', (event) => {
    if (items.length <= 1) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      showAt(activeIndex - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      showAt(activeIndex + 1);
    }
  });

  lightbox.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) return;
    touchStartX = event.touches[0].clientX;
    touchStartY = event.touches[0].clientY;
  }, { passive: true });

  lightbox.addEventListener('touchend', (event) => {
    if (items.length <= 1 || !event.changedTouches.length) return;
    const dx = event.changedTouches[0].clientX - touchStartX;
    const dy = event.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      showAt(dx < 0 ? activeIndex + 1 : activeIndex - 1);
    }
  }, { passive: true });

  lightbox.addEventListener('close', () => {
    image.removeAttribute('src');
    trigger?.focus();
  });
}
