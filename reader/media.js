/* Photo & Video Album Carousels + Video Cover Frame Enhancement */
(function initMedia() {
  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const total = Math.round(seconds);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function hydrateVideo(figure, onFramePainted) {
    if (figure.dataset.hydrated === 'true') return;
    figure.dataset.hydrated = 'true';
    const video = figure.querySelector('video');
    const stage = figure.querySelector('.video-stage');
    const overlay = figure.querySelector('.video-overlay');
    const durationEl = figure.querySelector('.video-duration');
    if (!video) return;

    const inAlbum = figure.classList.contains('album-slide--video');
    let soughtPreview = false;
    if (overlay) video.controls = false;

    const onMetadata = () => {
      if (!inAlbum && video.videoWidth > 0 && video.videoHeight > 0 && stage) {
        const ratio = video.videoWidth / video.videoHeight;
        stage.style.setProperty('--video-ratio', String(Number(ratio.toFixed(3))));
        stage.classList.toggle('is-portrait', ratio < 0.9);
      }
      if (durationEl && video.duration) {
        const text = formatDuration(video.duration);
        if (text) {
          durationEl.textContent = text;
          durationEl.hidden = false;
        }
      }
      if (!soughtPreview && video.paused && video.currentTime === 0) {
        soughtPreview = true;
        try {
          video.currentTime = Math.min(0.15, video.duration > 0.3 ? 0.15 : 0.01);
        } catch {}
      }
    };

    const onFrameReady = () => {
      figure.dataset.frameReady = 'true';
      onFramePainted?.(video);
    };

    video.addEventListener('loadedmetadata', onMetadata);
    video.addEventListener('loadeddata', onFrameReady);
    video.addEventListener('seeked', onFrameReady);
    if (video.readyState >= 1) onMetadata();
    if (video.readyState >= 2) onFrameReady();

    if (video.preload === 'none') {
      video.preload = 'metadata';
    }

    overlay?.addEventListener('click', () => {
      figure.dataset.playing = 'true';
      video.controls = true;
      if (soughtPreview && video.currentTime <= 0.25) {
        try { video.currentTime = 0; } catch {}
      }
      video.play().catch(() => {});
    });

    video.addEventListener('play', () => {
      figure.dataset.playing = 'true';
      video.controls = true;
    });
  }

  function paintVideoThumb(canvas, video) {
    if (!canvas || !video.videoWidth || !video.videoHeight) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cw = canvas.width;
    const ch = canvas.height;
    const vRatio = video.videoWidth / video.videoHeight;
    const cRatio = cw / ch;
    let sx = 0, sy = 0, sw = video.videoWidth, sh = video.videoHeight;
    if (vRatio > cRatio) {
      sw = video.videoHeight * cRatio;
      sx = (video.videoWidth - sw) / 2;
    } else {
      sh = video.videoWidth / cRatio;
      sy = (video.videoHeight - sh) / 2;
    }
    try {
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, cw, ch);
      canvas.dataset.painted = 'true';
    } catch {}
  }

  /* 1. Interactive Horizontal Photo + Video Albums */
  document.querySelectorAll('.photo-album').forEach((album) => {
    const track = album.querySelector('.album-track');
    const slides = Array.from(album.querySelectorAll('.album-slide'));
    const prevBtn = album.querySelector('.album-prev');
    const nextBtn = album.querySelector('.album-next');
    const captionEl = album.querySelector('.album-caption');
    const counterEl = album.querySelector('.album-counter');
    const thumbsEl = album.querySelector('.album-thumbs');
    if (!track || slides.length < 2) return;

    album.classList.add('interactive');
    const total = slides.length;
    const pad = total >= 10 ? 2 : 1;
    let active = 0;
    let scrollTimer = 0;
    const thumbButtons = [];
    const videoThumbCanvases = new Map();

    function thumbSrcFor(slide) {
      const img = slide.querySelector('img');
      if (!img) return '';
      const srcset = img.getAttribute('srcset');
      if (srcset) {
        const first = srcset.split(',')[0]?.trim().split(/\s+/)[0];
        if (first) return first;
      }
      return img.getAttribute('src') || '';
    }

    if (thumbsEl) {
      slides.forEach((slide, idx) => {
        const isVideo = slide.classList.contains('album-slide--video');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `album-thumb${isVideo ? ' is-video' : ''}`;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-label', isVideo ? `第 ${idx + 1} 项：视频` : `第 ${idx + 1} 张照片`);
        btn.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');

        if (isVideo) {
          const canvas = document.createElement('canvas');
          canvas.width = 116;
          canvas.height = 76;
          const badge = document.createElement('span');
          badge.className = 'album-thumb-play';
          badge.setAttribute('aria-hidden', 'true');
          badge.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
          btn.append(canvas, badge);
          videoThumbCanvases.set(slide, canvas);
        } else {
          const img = document.createElement('img');
          img.src = thumbSrcFor(slide);
          img.alt = '';
          img.loading = 'lazy';
          img.decoding = 'async';
          btn.append(img);
        }

        btn.addEventListener('click', () => goTo(idx));
        thumbsEl.append(btn);
        thumbButtons.push(btn);
      });
    }

    function pauseInactiveVideos(currentIndex) {
      slides.forEach((slide, idx) => {
        if (idx === currentIndex) return;
        const v = slide.querySelector('video');
        if (v && !v.paused) v.pause();
      });
    }

    function syncUI(index) {
      const next = Math.max(0, Math.min(total - 1, index));
      if (next !== active) pauseInactiveVideos(next);
      active = next;
      if (counterEl) {
        counterEl.textContent = `${String(active + 1).padStart(pad, '0')} / ${String(total).padStart(pad, '0')}`;
      }
      if (captionEl) {
        const text = slides[active]?.querySelector('figcaption')?.textContent?.trim() || '';
        captionEl.textContent = text;
        captionEl.dataset.empty = text ? 'false' : 'true';
      }
      if (prevBtn) prevBtn.disabled = active === 0;
      if (nextBtn) nextBtn.disabled = active === total - 1;

      thumbButtons.forEach((btn, idx) => {
        const isCurrent = idx === active;
        btn.setAttribute('aria-selected', String(isCurrent));
        if (isCurrent && thumbsEl && thumbsEl.scrollWidth > thumbsEl.clientWidth) {
          const targetLeft = btn.offsetLeft - (thumbsEl.clientWidth - btn.clientWidth) / 2;
          thumbsEl.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
        }
      });
    }

    function goTo(index) {
      const clamped = Math.max(0, Math.min(total - 1, index));
      const slide = slides[clamped];
      if (!slide) return;
      const farJump = Math.abs(clamped - active) > 2;
      track.scrollTo({ left: slide.offsetLeft, behavior: farJump ? 'instant' : 'smooth' });
      syncUI(clamped);
    }

    function detectCurrent() {
      const width = track.clientWidth;
      if (!width) return;
      const idx = Math.round(track.scrollLeft / width);
      if (idx !== active) syncUI(idx);
    }

    prevBtn?.addEventListener('click', () => goTo(active - 1));
    nextBtn?.addEventListener('click', () => goTo(active + 1));

    track.addEventListener('scroll', () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(detectCurrent, 60);
    }, { passive: true });
    if ('onscrollend' in window) {
      track.addEventListener('scrollend', detectCurrent, { passive: true });
    }
    track.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goTo(active - 1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goTo(active + 1);
      }
    });

    /* Hydrate video slides when the album approaches the viewport */
    const videoSlides = slides.filter((s) => s.classList.contains('album-slide--video'));
    const hydrateAlbumVideos = () => {
      videoSlides.forEach((slide) => {
        const canvas = videoThumbCanvases.get(slide);
        hydrateVideo(slide, (video) => paintVideoThumb(canvas, video));
      });
    };
    if (videoSlides.length) {
      if ('IntersectionObserver' in window) {
        const obs = new IntersectionObserver((entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            hydrateAlbumVideos();
            obs.disconnect();
          }
        }, { rootMargin: '500px 0px' });
        obs.observe(album);
      } else {
        hydrateAlbumVideos();
      }
    }

    syncUI(0);
  });

  /* 2. Standalone Video Figures (outside albums) */
  const standaloneVideos = Array.from(document.querySelectorAll('.video-figure:not(.album-slide--video)'));
  if (!standaloneVideos.length) return;

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        hydrateVideo(entry.target);
        observer.unobserve(entry.target);
      }
    }, { rootMargin: '500px 0px' });
    standaloneVideos.forEach((figure) => observer.observe(figure));
  } else {
    standaloneVideos.forEach((figure) => hydrateVideo(figure));
  }
})();
