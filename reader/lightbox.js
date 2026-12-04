const lightbox = document.querySelector('#lightbox');

if (typeof lightbox.showModal === 'function') {
  const image = lightbox.querySelector('img');
  const caption = lightbox.querySelector('figcaption');
  let trigger;

  document.addEventListener('click', (event) => {
    const link = event.target.closest('.photo-link');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey ||
        event.ctrlKey || event.shiftKey || event.altKey) return;

    event.preventDefault();
    trigger = link;
    const description = link.querySelector('img').alt;
    image.alt = description;
    image.referrerPolicy = link.hasAttribute('data-external') ? 'no-referrer' : '';
    image.src = link.href;
    caption.textContent = description;
    caption.hidden = !description;
    lightbox.showModal();
  });

  lightbox.querySelector('button').addEventListener('click', () => lightbox.close());
  lightbox.addEventListener('click', (event) => {
    if (event.target === lightbox) lightbox.close();
  });
  lightbox.addEventListener('close', () => {
    image.removeAttribute('src');
    trigger?.focus();
  });
}
