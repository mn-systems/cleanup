// episode.js

const ROUNDED_PLAY_SVG = `<svg viewBox="0 0 24 24"><path d="M7.5 5.6C7.5 4.72 8.46 4.18 9.21 4.64L19.01 10.64C19.73 11.08 19.73 12.12 19.01 12.56L9.21 18.56C8.46 19.02 7.5 18.48 7.5 17.6V5.6Z"/></svg>`;
const CHEVRON_DOWN_SVG = `<svg viewBox="0 0 24 24"><path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"/></svg>`;
const CHEVRON_UP_SVG = `<svg viewBox="0 0 24 24"><path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6 1.41 1.41z"/></svg>`;
const CHECK_SVG = `<svg viewBox="0 0 24 24"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>`;

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_TOKEN_MAP = {
  JAN: 0, JANUARY: 0,
  FEB: 1, FAB: 1, FEBRUARY: 1,
  MAR: 2, MARCH: 2,
  APR: 3, APRL: 3, APRIL: 3,
  MAY: 4,
  JUN: 5, JUNE: 5,
  JUL: 6, JULY: 6,
  AUG: 7, AUGUST: 7,
  SEP: 8, SEPT: 8, SEPTEMBER: 8,
  OCT: 9, OCTOBER: 9,
  NOV: 10, NOVEMBER: 10,
  DEC: 11, DECEMBER: 11
};

function safeUrl(url) {
  if (!url) return '';
  return String(url).trim().replace(/^http:\/\//i, 'https://');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getShowFallbackThumb(item) {
  if (!item) return '';
  return safeUrl(
    item["Poster.h"] || item.Poster_h || item.poster_h ||
    item.Banner || item.banner || item.Poster || item["Poster.v"] || ''
  );
}

function getEpisodeOwnBanner(ep) {
  if (!ep) return '';
  return safeUrl(
    ep.Banner || ep.banner ||
    ep.Thumbnail || ep.thumbnail ||
    ep["Poster.h"] || ep.Poster_h ||
    ep.Poster || ep.poster || ''
  );
}

function getEpisodeStreamUrl(ep) {
  if (!ep) return '';
  return safeUrl(ep.Stream || ep.stream || ep.Video || ep.video || ep.Link || ep.link || ep.URL || ep.url || '');
}

// ==========================================================
// DATE & YEAR/MONTH PARSING
// ==========================================================

export function parseMonthYearKey(key) {
  const m = String(key || '').trim().match(/^([A-Za-z]+)[-_ ]+(\d{4})$/);
  if (!m) return null;
  const monthIdx = MONTH_TOKEN_MAP[m[1].toUpperCase()];
  if (monthIdx === undefined) return null;
  return { monthIdx, year: m[2] };
}

function parseDateToYearMonth(val) {
  if (!val) return null;
  const str = String(val).trim();

  const keyMatch = parseMonthYearKey(str);
  if (keyMatch) return keyMatch;

  let m = str.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/);
  if (m) {
    const monthIdx = parseInt(m[2], 10) - 1;
    if (monthIdx >= 0 && monthIdx <= 11) return { year: m[1], monthIdx };
  }

  m = str.match(/^\d{1,2}[-/](\d{1,2})[-/](\d{4})/);
  if (m) {
    const monthIdx = parseInt(m[1], 10) - 1;
    if (monthIdx >= 0 && monthIdx <= 11) return { year: m[2], monthIdx };
  }

  const upper = str.toUpperCase();
  const yearMatch = upper.match(/\b(19\d{2}|20\d{2})\b/);
  if (yearMatch) {
    for (const [token, idx] of Object.entries(MONTH_TOKEN_MAP)) {
      if (new RegExp(`\\b${token}\\b`).test(upper)) {
        return { year: yearMatch[1], monthIdx: idx };
      }
    }
  }
  return null;
}

function parseEpisodeTimestamp(ep, fallbackYear) {
  if (!ep) return 0;
  const raw = ep.Release_Date || ep.Release_date || ep["Release Date"] || ep.Date || '';
  const str = String(raw).trim();
  if (!str) return 0;

  let m = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();

  m = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])).getTime();

  const upper = str.toUpperCase();
  let foundMonth = null;
  for (const [token, idx] of Object.entries(MONTH_TOKEN_MAP)) {
    if (new RegExp(`\\b${token}\\b`).test(upper)) {
      foundMonth = idx;
      break;
    }
  }
  if (foundMonth !== null) {
    const yearM = upper.match(/\b(19\d{2}|20\d{2})\b/);
    const yr = yearM ? Number(yearM[1]) : Number(fallbackYear || 0);
    const dayM = upper.replace(/\b(19\d{2}|20\d{2})\b/, '').match(/\b([0-2]?\d|3[01])\b/);
    const day = dayM ? Number(dayM[1]) : 1;
    if (yr) return new Date(yr, foundMonth, day).getTime();
  }

  const parsed = Date.parse(str);
  return isNaN(parsed) ? 0 : parsed;
}

export function buildTVShowYearMonthData(item) {
  const grouped = {};
  if (!item) return { grouped, years: [] };

  const addEp = (year, monthIdx, epObj, seasonKey, monthKey, epIndex) => {
    if (!epObj || typeof epObj !== 'object') return;
    if (!grouped[year]) grouped[year] = {};
    if (!grouped[year][monthIdx]) grouped[year][monthIdx] = [];
    grouped[year][monthIdx].push({
      ...epObj,
      _seasonKey: seasonKey || '',
      _monthKey: monthKey || '',
      _epIndex: epIndex
    });
  };

  const seasonKeys = Object.keys(item).filter(k => k.toLowerCase().startsWith('season'));

  for (const sKey of seasonKeys) {
    const val = item[sKey];

    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const [mKey, epArr] of Object.entries(val)) {
        const parsed = parseMonthYearKey(mKey);
        if (parsed && Array.isArray(epArr)) {
          epArr.forEach((ep, idx) => addEp(parsed.year, parsed.monthIdx, ep, sKey, mKey, idx));
        }
      }
    } else if (Array.isArray(val)) {
      val.forEach((ep, idx) => {
        const rawDate = ep?.Release_Date || ep?.Release_date || ep?.["Release Date"] || ep?.Date || '';
        const parsed = parseDateToYearMonth(rawDate);
        if (parsed) {
          addEp(parsed.year, parsed.monthIdx, ep, sKey, '', idx);
        }
      });
    }
  }

  for (const [k, val] of Object.entries(item)) {
    const parsed = parseMonthYearKey(k);
    if (parsed && Array.isArray(val)) {
      val.forEach((ep, idx) => addEp(parsed.year, parsed.monthIdx, ep, '', k, idx));
    }
  }

  // Newer episodes come on top for TV Shows date system
  for (const yr of Object.keys(grouped)) {
    for (const mIdx of Object.keys(grouped[yr])) {
      grouped[yr][mIdx].sort((a, b) => {
        const tA = parseEpisodeTimestamp(a, yr);
        const tB = parseEpisodeTimestamp(b, yr);
        if (tA !== tB) return tB - tA;
        return (b._epIndex ?? 0) - (a._epIndex ?? 0);
      });
    }
  }

  const years = Object.keys(grouped).sort((a, b) => Number(b) - Number(a));
  return { grouped, years };
}

// ==========================================================
// FAST RUMBLE THUMBNAIL FALLBACK (ONLY WHEN BANNER IS EMPTY)
// ==========================================================

const rumbleThumbCache = new Map();
const thumbTaskQueue = [];
let activeThumbTasks = 0;
let thumbObserver = null;

function runNextThumbTask() {
  if (activeThumbTasks >= 3 || thumbTaskQueue.length === 0) return;
  const task = thumbTaskQueue.shift();
  activeThumbTasks++;
  task().finally(() => {
    activeThumbTasks--;
    runNextThumbTask();
  });
}

function captureHlsFrame(streamUrl) {
  return new Promise((resolve) => {
    let settled = false;
    let hls = null;
    const vid = document.createElement('video');
    vid.crossOrigin = 'anonymous';
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = 'metadata';

    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hls) {
        try { hls.destroy(); } catch (e) {}
      }
      vid.removeAttribute('src');
      try { vid.load(); } catch (e) {}
      resolve(result);
    };

    const timer = setTimeout(() => cleanup(null), 3200);

    const grabFrame = () => {
      try {
        if (!vid.videoWidth || !vid.videoHeight) return cleanup(null);
        const canvas = document.createElement('canvas');
        const w = Math.min(320, vid.videoWidth);
        const h = Math.round((w / vid.videoWidth) * vid.videoHeight);
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(vid, 0, 0, w, h);
        cleanup(canvas.toDataURL('image/jpeg', 0.75));
      } catch (e) {
        cleanup(null);
      }
    };

    vid.addEventListener('loadeddata', grabFrame, { once: true });
    vid.addEventListener('error', () => cleanup(null), { once: true });

    const HlsLib = window.Hls;
    if (typeof HlsLib !== 'undefined' && HlsLib.isSupported() && streamUrl.includes('.m3u8')) {
      hls = new HlsLib({
        enableWorker: true,
        startPosition: 1,
        startLevel: 0,
        maxBufferLength: 1,
        maxMaxBufferLength: 2,
        maxBufferSize: 1500000
      });
      hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
        try { hls.currentLevel = 0; hls.loadLevel = 0; } catch (e) {}
      });
      hls.on(HlsLib.Events.ERROR, (_, data) => {
        if (data.fatal) cleanup(null);
      });
      hls.loadSource(streamUrl);
      hls.attachMedia(vid);
    } else if (vid.canPlayType('application/vnd.apple.mpegurl') || !streamUrl.includes('.m3u8')) {
      vid.src = streamUrl;
    } else {
      cleanup(null);
    }
  });
}

async function fetchRumbleThumbnail(streamUrl) {
  if (!streamUrl) return null;
  if (rumbleThumbCache.has(streamUrl)) return rumbleThumbCache.get(streamUrl);

  let result = null;

  if (/rumble\.com\/(v[a-z0-9]+|embed\/)/i.test(streamUrl) && !streamUrl.includes('.m3u8')) {
    try {
      const res = await fetch(`https://rumble.com/api/Media/oembed.json?url=${encodeURIComponent(streamUrl)}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.thumbnail_url) result = safeUrl(data.thumbnail_url);
      }
    } catch (e) {}
  }

  if (!result && (streamUrl.includes('.m3u8') || /\.(mp4|webm)(\?|$)/i.test(streamUrl))) {
    result = await captureHlsFrame(streamUrl);
  }

  rumbleThumbCache.set(streamUrl, result);
  return result;
}

function observeEpisodeRumbleThumbs(container) {
  if (thumbObserver) thumbObserver.disconnect();

  const imgs = container.querySelectorAll('img[data-stream]');
  if (imgs.length === 0) return;

  const enqueueImg = (imgEl) => {
    const streamUrl = imgEl.dataset.stream;
    if (!streamUrl) return;

    if (rumbleThumbCache.has(streamUrl)) {
      const cached = rumbleThumbCache.get(streamUrl);
      if (cached) imgEl.src = cached;
      return;
    }

    thumbTaskQueue.push(async () => {
      if (!document.body.contains(imgEl)) return;
      const thumb = await fetchRumbleThumbnail(streamUrl);
      if (thumb && document.body.contains(imgEl)) {
        imgEl.src = thumb;
      }
    });
    runNextThumbTask();
  };

  if ('IntersectionObserver' in window) {
    thumbObserver = new IntersectionObserver((entries, obs) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          obs.unobserve(entry.target);
          enqueueImg(entry.target);
        }
      });
    }, { rootMargin: '180px 0px' });

    imgs.forEach(img => thumbObserver.observe(img));
  } else {
    imgs.forEach(enqueueImg);
  }
}

// ==========================================================
// EPISODES CONTROLLER
// ==========================================================

export function createEpisodesController({ elements, watchBaseUrl = '1.html?watch=' }) {
  const {
    section,
    yearPickerBtn,
    selectedYearText,
    monthTabsRow,
    seasonTabsRow,
    listEl,
    viewMoreBtn,
    yearModalOverlay,
    yearModalCloseBtn,
    yearModalList
  } = elements;

  let currentItem = null;
  let currentCollection = '';
  let currentSeasonKey = null;
  let showAllEpisodes = false;
  let tvEpisodesByYear = {};
  let availableYears = [];
  let selectedYear = null;
  let selectedMonthIdx = null;

  function buildCardHtml({ ep, href, subtext, defaultTitle, showFallbackThumb }) {
    const epBanner = getEpisodeOwnBanner(ep); // Priority 1: Banner from Firestore episode object
    const streamUrl = epBanner ? '' : getEpisodeStreamUrl(ep); // Priority 2: Rumble only when Banner missing
    const cachedRumble = streamUrl ? rumbleThumbCache.get(streamUrl) : null;
    const initialThumb = epBanner || cachedRumble || showFallbackThumb;
    const needsRumble = !epBanner && streamUrl && !cachedRumble;

    return `
      <div class="ep-card">
        <a class="ep-main-link" href="${href}">
          <div class="ep-thumb-wrap">
            <img
              src="${initialThumb}"
              ${needsRumble ? `data-stream="${escapeHtml(streamUrl)}"` : ''}
              alt="${escapeHtml(ep.Name || defaultTitle)}"
              loading="lazy"
              decoding="async"
              onload="this.parentElement.classList.add('thumb-ready')"
              onerror="this.parentElement.classList.add('thumb-ready'); if('${showFallbackThumb}' && this.src!=='${showFallbackThumb}') this.src='${showFallbackThumb}';"
            >
            <div class="ep-play-icon">${ROUNDED_PLAY_SVG}</div>
          </div>
          <div class="ep-info">
            <div class="ep-name">${escapeHtml(ep.Name || ep.Title || defaultTitle)}</div>
            <div class="ep-subtext">${escapeHtml(subtext)}</div>
          </div>
        </a>
      </div>
    `;
  }

  function closeYearModal() {
    if (!yearModalOverlay) return;
    yearModalOverlay.classList.remove('open');
    yearModalOverlay.setAttribute('aria-hidden', 'true');
    if (!document.querySelector('.desc-modal-overlay.open')) {
      document.body.classList.remove('modal-open');
    }
  }

  function openYearModal() {
    if (!yearModalOverlay || !yearModalList) return;

    yearModalList.innerHTML = availableYears.map(yr => {
      const monthsMap = tvEpisodesByYear[yr] || {};
      const totalEps = Object.values(monthsMap).reduce((sum, arr) => sum + arr.length, 0);
      const isActive = yr === selectedYear;

      return `
        <button type="button" class="year-option-row ${isActive ? 'active' : ''}" data-year="${escapeHtml(yr)}">
          <span class="year-option-left">
            <span class="year-check-slot">${isActive ? CHECK_SVG : ''}</span>
            <span>${escapeHtml(yr)}</span>
          </span>
          <span class="year-option-count">${totalEps} Episode${totalEps === 1 ? '' : 's'}</span>
        </button>
      `;
    }).join('');

    yearModalList.querySelectorAll('.year-option-row').forEach(btn => {
      btn.onclick = () => {
        const yr = btn.dataset.year;
        if (yr !== selectedYear) {
          selectedYear = yr;
          const monthsInYear = Object.keys(tvEpisodesByYear[selectedYear] || {}).map(Number).sort((a, b) => a - b);
          if (!monthsInYear.includes(selectedMonthIdx)) {
            selectedMonthIdx = monthsInYear[monthsInYear.length - 1] ?? null;
          }
          showAllEpisodes = false;
          render();
        }
        closeYearModal();
      };
    });

    yearModalOverlay.classList.add('open');
    yearModalOverlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('modal-open');
  }

  if (yearPickerBtn) yearPickerBtn.onclick = openYearModal;
  if (yearModalCloseBtn) yearModalCloseBtn.onclick = closeYearModal;
  if (yearModalOverlay) {
    yearModalOverlay.onclick = (e) => {
      if (e.target === yearModalOverlay) closeYearModal();
    };
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeYearModal();
  });

  function render() {
    if (!currentItem || !section) return;

    const showFallbackThumb = getShowFallbackThumb(currentItem);

    // Mode 1: TV Shows Date System (Year + Months, newer episodes on top)
    if (currentCollection === "TV Shows" && availableYears.length > 0) {
      section.style.display = 'block';
      if (seasonTabsRow) seasonTabsRow.style.display = 'none';
      if (yearPickerBtn) yearPickerBtn.style.display = 'inline-flex';
      if (monthTabsRow) monthTabsRow.style.display = 'flex';
      if (selectedYearText) selectedYearText.innerText = selectedYear;

      const monthsMap = tvEpisodesByYear[selectedYear] || {};
      const availableMonths = Object.keys(monthsMap).map(Number).sort((a, b) => a - b);

      if (selectedMonthIdx === null || !availableMonths.includes(selectedMonthIdx)) {
        selectedMonthIdx = availableMonths[availableMonths.length - 1] ?? 0;
      }

      if (monthTabsRow) {
        monthTabsRow.innerHTML = availableMonths.map(mIdx => `
          <button type="button" class="month-btn ${mIdx === selectedMonthIdx ? 'active' : ''}" data-month-idx="${mIdx}">
            ${MONTH_LABELS[mIdx]}
          </button>
        `).join('');

        monthTabsRow.querySelectorAll('.month-btn').forEach(btn => {
          btn.onclick = () => {
            selectedMonthIdx = Number(btn.dataset.monthIdx);
            showAllEpisodes = false;
            render();
          };
        });

        requestAnimationFrame(() => {
          const activeTab = monthTabsRow.querySelector('.month-btn.active');
          if (activeTab) activeTab.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        });
      }

      const epList = monthsMap[selectedMonthIdx] || [];
      const limit = showAllEpisodes ? epList.length : 8;
      const slice = epList.slice(0, limit);

      listEl.innerHTML = slice.map((ep, idx) => {
        const epDate = ep.Release_Date || ep.Release_date || ep["Release Date"] || `${MONTH_LABELS[selectedMonthIdx]} ${selectedYear}`;
        const epSeasonParam = ep._seasonKey ? `&season=${encodeURIComponent(ep._seasonKey)}` : '';
        const epMonthParam = ep._monthKey ? `&month=${encodeURIComponent(ep._monthKey)}` : '';
        const epNum = (ep._epIndex ?? idx) + 1;
        const seasonPrefix = ep._seasonKey ? `S${ep._seasonKey.replace(/\D/g, '') || '1'} E${epNum} • ` : '';

        return buildCardHtml({
          ep,
          href: `${watchBaseUrl}${encodeURIComponent(currentItem.id)}${epSeasonParam}${epMonthParam}&ep=${epNum}`,
          subtext: `${seasonPrefix}${epDate}${ep.Duration ? ` • ${ep.Duration}` : ''}`,
          defaultTitle: `Episode ${epNum}`,
          showFallbackThumb
        });
      }).join('');

      observeEpisodeRumbleThumbs(listEl);

      if (viewMoreBtn) {
        if (epList.length > 8) {
          viewMoreBtn.style.display = 'flex';
          viewMoreBtn.innerHTML = showAllEpisodes ? `${CHEVRON_UP_SVG}<span>View Less</span>` : `${CHEVRON_DOWN_SVG}<span>View More</span>`;
          viewMoreBtn.onclick = () => {
            showAllEpisodes = !showAllEpisodes;
            render();
          };
        } else {
          viewMoreBtn.style.display = 'none';
        }
      }
      return;
    }

    // Mode 2: Standard Seasons (ascending E1, E2, E3...)
    if (yearPickerBtn) yearPickerBtn.style.display = 'none';
    if (monthTabsRow) monthTabsRow.style.display = 'none';
    if (seasonTabsRow) seasonTabsRow.style.display = 'flex';

    const seasons = Object.keys(currentItem).filter(k => k.toLowerCase().startsWith('season'));
    if (seasons.length === 0) {
      section.style.display = 'none';
      return;
    }

    if (!currentSeasonKey || !seasons.includes(currentSeasonKey)) {
      currentSeasonKey = seasons[0];
    }

    section.style.display = 'block';
    if (seasonTabsRow) {
      seasonTabsRow.innerHTML = seasons.map(s => `
        <button type="button" class="season-btn ${s === currentSeasonKey ? 'active' : ''}" data-season-key="${escapeHtml(s)}">
          ${escapeHtml(s)}
        </button>
      `).join('');

      seasonTabsRow.querySelectorAll('.season-btn').forEach(btn => {
        btn.onclick = () => {
          currentSeasonKey = btn.dataset.seasonKey;
          showAllEpisodes = false;
          render();
        };
      });
    }

    const rawSeasonVal = currentItem[currentSeasonKey];
    const epList = Array.isArray(rawSeasonVal) ? rawSeasonVal : [];
    const seasonNum = currentSeasonKey.replace(/\D/g, '') || '1';
    const limit = showAllEpisodes ? epList.length : 6;
    const slice = epList.slice(0, limit);

    listEl.innerHTML = slice.map((ep, idx) =>
      buildCardHtml({
        ep,
        href: `${watchBaseUrl}${encodeURIComponent(currentItem.id)}&season=${encodeURIComponent(currentSeasonKey)}&ep=${idx + 1}`,
        subtext: `S${seasonNum} E${idx + 1}${ep.Duration ? ` • ${ep.Duration}` : ''}`,
        defaultTitle: `Episode ${idx + 1}`,
        showFallbackThumb
      })
    ).join('');

    observeEpisodeRumbleThumbs(listEl);

    if (viewMoreBtn) {
      if (epList.length > 6) {
        viewMoreBtn.style.display = 'flex';
        viewMoreBtn.innerHTML = showAllEpisodes ? `${CHEVRON_UP_SVG}<span>View Less</span>` : `${CHEVRON_DOWN_SVG}<span>View More</span>`;
        viewMoreBtn.onclick = () => {
          showAllEpisodes = !showAllEpisodes;
          render();
        };
      } else {
        viewMoreBtn.style.display = 'none';
      }
    }
  }

  function setData({ item, collectionName }) {
    currentItem = item;
    currentCollection = collectionName || '';
    showAllEpisodes = false;
    tvEpisodesByYear = {};
    availableYears = [];
    selectedYear = null;
    selectedMonthIdx = null;

    const seasons = Object.keys(item || {}).filter(k => k.toLowerCase().startsWith('season'));
    currentSeasonKey = seasons[0] || 'Season 1';

    if (currentCollection === "TV Shows" && item) {
      const parsed = buildTVShowYearMonthData(item);
      tvEpisodesByYear = parsed.grouped;
      availableYears = parsed.years;
      if (availableYears.length > 0) {
        selectedYear = availableYears[0];
        const monthsInYear = Object.keys(tvEpisodesByYear[selectedYear]).map(Number).sort((a, b) => a - b);
        selectedMonthIdx = monthsInYear[monthsInYear.length - 1] ?? null;
      }
    }
  }

  function getLatestEpisodeInfo() {
    if (!currentItem) return null;

    if (currentCollection === "TV Shows" && availableYears.length > 0) {
      const latestYr = availableYears[0];
      const months = Object.keys(tvEpisodesByYear[latestYr] || {}).map(Number).sort((a, b) => a - b);
      const latestMo = months[months.length - 1];
      const list = tvEpisodesByYear[latestYr]?.[latestMo] || [];
      const latestEp = list[0];
      if (latestEp) {
        const epSeasonParam = latestEp._seasonKey ? `&season=${encodeURIComponent(latestEp._seasonKey)}` : '';
        const epMonthParam = latestEp._monthKey ? `&month=${encodeURIComponent(latestEp._monthKey)}` : '';
        const epNum = (latestEp._epIndex ?? 0) + 1;
        const dateLabel = latestEp.Release_Date || latestEp.Release_date || latestEp["Release Date"] || `${MONTH_LABELS[latestMo]} ${latestYr}`;
        return {
          href: `${watchBaseUrl}${encodeURIComponent(currentItem.id)}${epSeasonParam}${epMonthParam}&ep=${epNum}`,
          subTag: dateLabel
        };
      }
    }

    const seasons = Object.keys(currentItem).filter(k => k.toLowerCase().startsWith('season'));
    if (seasons.length > 0) {
      const lastSeason = seasons[seasons.length - 1];
      const arr = Array.isArray(currentItem[lastSeason]) ? currentItem[lastSeason] : [];
      const sNum = lastSeason.replace(/\D/g, '') || '1';
      const epNum = Math.max(1, arr.length);
      return {
        href: `${watchBaseUrl}${encodeURIComponent(currentItem.id)}&season=${encodeURIComponent(lastSeason)}&ep=${epNum}`,
        subTag: `S${sNum} E${epNum}`
      };
    }
    return null;
  }

  return {
    setData,
    render,
    hide: () => { if (section) section.style.display = 'none'; },
    getLatestEpisodeInfo,
    getActiveSeasonKey: () => currentSeasonKey
  };
}
