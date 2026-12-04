const contents = document.querySelector('.contents');
const toggle = contents.querySelector('button');
const list = contents.querySelector('ol');
const links = Array.from(list.querySelectorAll('a'));
const headings = links.map(link => document.getElementById(link.hash.slice(1)));
let current = -1;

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

contents.classList.add('interactive');
toggle.addEventListener('click', () => setExpanded(toggle.getAttribute('aria-expanded') !== 'true'));
document.addEventListener('click', event => {
  if (!contents.contains(event.target) || event.target.closest('a')) setExpanded(false);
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
  const threshold = toggle.getBoundingClientRect().bottom + 32;
  const atEnd = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
  const index = atEnd ? links.length - 1 : headings.findLastIndex(heading => heading.getBoundingClientRect().top <= threshold);
  if (index === current) return;
  links[current]?.removeAttribute('aria-current');
  current = index;
  links[current]?.setAttribute('aria-current', 'location');
  revealCurrent();
}

window.addEventListener('scroll', updateChapter, { passive: true });
window.addEventListener('resize', updateChapter);
window.addEventListener('load', updateChapter);
updateChapter();
