import { collection, getDocs } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

const REC_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const catalogMemoryCache = new Map();

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have',
  'are', 'was', 'were', 'has', 'had', 'her', 'his', 'she', 'him', 'they',
  'them', 'their', 'about', 'after', 'before', 'when', 'where', 'while', 'which',
  'who', 'will', 'been', 'being', 'more', 'most', 'also', 'than', 'then', 'out',
  'over', 'only', 'some', 'such', 'what', 'there', 'here', 'each', 'other'
]);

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

function splitCsvList(val) {
  if (!val) return [];
  const arr = Array.isArray(val) ? val : String(val).split(',');
  return arr.map(s => String(s).trim().toLowerCase()).filter(Boolean);
}

function splitDisplayList(val) {
  if (!val) return [];
  const arr = Array.isArray(val) ? val : String(val).split(',');
  return arr.map(s => String(s).trim()).filter(Boolean);
}

function tokenizeDescription(text) {
  if (!text) return new Set();
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
  const tokens = new Set();
  for (const w of words) {
    if (w.length >= 3 && !STOP_WORDS.has(w)) tokens.add(w);
  }
  return tokens;
}

function computeSetOverlap(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function parseRatingNormalized(val) {
  if (!val) return 0;
  const num = parseFloat(String(val).replace(/[^\d.]/g, ''));
  if (isNaN(num) || num <= 0) return 0;
  return Math.min(1, num / 10);
}

export function parseAgeLimitValue(val) {
  if (val === null || val === undefined || val === '') return 0;
  const str = String(val).trim().toUpperCase();
  if (!str || str === 'U' || str === 'ALL' || str === 'G') return 0;
  if (str === 'PG') return 7;
  if (str === 'A' || str === 'R' || str === 'NC-17') return 18;
  const numMatch = str.match(/(\d{1,2})/);
  if (numMatch) return parseInt(numMatch[1], 10);
  return 0;
}

export function resolveUserAgeLimit(userObj, profileObj) {
  const explicitLimit =
    profileObj?.Age_Limit ?? profileObj?.AgeLimit ?? profileObj?.Age_Rating ?? profileObj?.Maturity ?? profileObj?.Max_Age ??
    userObj?.Age_Limit ?? userObj?.AgeLimit ?? userObj?.Max_Age ?? localStorage.getItem('user_age_limit');

  if (explicitLimit !== undefined && explicitLimit !== null && explicitLimit !== '') {
    return parseAgeLimitValue(explicitLimit);
  }

  const isKids =
    profileObj?.Kids === true || profileObj?.Is_Kids === true || profileObj?.isKids === true ||
    String(profileObj?.Type || profileObj?.Profile_Type || '').toLowerCase() === 'kids' ||
    String(profileObj?.Name || '').toLowerCase() === 'kids';
  if (isKids) return 12;

  const numericAge = Number(profileObj?.Age ?? userObj?.Age);
  if (!isNaN(numericAge) && numericAge > 0) return numericAge;

  const dobStr = profileObj?.DOB || userObj?.DOB;
  if (dobStr) {
    const dob = new Date(dobStr);
    if (!isNaN(dob.getTime())) {
      const ageDiff = Math.floor((Date.now() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
      if (ageDiff > 0) return ageDiff;
    }
  }

  return 18;
}

function getVerticalImage(c) {
  if (!c) return '';
  return safeUrl(c["Poster.v"] || c.Poster_v || c.poster_v || c.Poster || c["Poster.h"] || c.Banner || '');
}

function stripCatalogItem(id, data) {
  return {
    id,
    Name: data.Name || data.Title || '',
    Discription: data.Discription || data.Description || '',
    Genres: data.Genres || data.genres || '',
    Tags: data.Tags || data.tags || '',
    Studio: data.Studio || '',
    Langauge: data.Langauge || data.Language || '',
    Rating: data.Rating || '',
    Age_Rating: data.Age_Rating || '',
    Banner: data.Banner || '',
    Poster: data.Poster || '',
    "Poster.h": data["Poster.h"] || '',
    "Poster.v": data["Poster.v"] || ''
  };
}

async function getCachedCollectionCatalog(db, colName) {
  const mem = catalogMemoryCache.get(colName);
  if (mem && (Date.now() - mem.ts) < REC_CACHE_TTL_MS) {
    return mem.items;
  }

  const storageKey = `rec_catalog_v1_${colName}`;
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.items) && (Date.now() - parsed.ts) < REC_CACHE_TTL_MS) {
        catalogMemoryCache.set(colName, parsed);
        return parsed.items;
      }
    }
  } catch (e) {}

  const snap = await getDocs(collection(db, colName));
  const items = [];
  snap.forEach(d => items.push(stripCatalogItem(d.id, d.data())));

  const payload = { ts: Date.now(), items };
  catalogMemoryCache.set(colName, payload);
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(payload));
  } catch (e) {}

  return items;
}

function scoreMoreLikeThis(targetMeta, cand) {
  // Weights: Genres 40%, Discription 20%, Language 15%, Tags 10%, Studio 5%, Rating 10%
  const candGenres = new Set(splitCsvList(cand.Genres));
  const genreSim = computeSetOverlap(targetMeta.genres, candGenres);

  const candDescTokens = tokenizeDescription(cand.Discription || cand.Description || '');
  const descSim = computeSetOverlap(targetMeta.descTokens, candDescTokens);

  const candLangs = new Set(splitCsvList(cand.Langauge || cand.Language));
  const langSim = computeSetOverlap(targetMeta.langs, candLangs);

  const candStudio = String(cand.Studio || '').trim().toLowerCase();
  const studioSim = (
    targetMeta.studio &&
    candStudio &&
    (candStudio === targetMeta.studio || candStudio.includes(targetMeta.studio) || targetMeta.studio.includes(candStudio))
  ) ? 1 : 0;

  const ratingNorm = parseRatingNormalized(cand.Rating);

  let totalWeight = 40 + 20 + 15 + 5 + 10; // 90 without Tags
  let weightedSum = (genreSim * 40) + (descSim * 20) + (langSim * 15) + (studioSim * 5) + (ratingNorm * 10);

  // If Tags is empty, skip it
  if (targetMeta.tags.size > 0) {
    const candTags = new Set(splitCsvList(cand.Tags));
    const tagSim = computeSetOverlap(targetMeta.tags, candTags);
    weightedSum += tagSim * 10;
    totalWeight += 10;
  }

  return totalWeight > 0 ? (weightedSum / totalWeight) * 100 : 0;
}

function renderVerticalPosterCards(items, previewBaseUrl = 'preview.html?preview=') {
  return items.map(c => {
    const primary = getVerticalImage(c);
    const fallback = safeUrl(c["Poster.h"] || c.Banner || c.Poster || '');
    const title = c.Name || 'Title';

    return `
      <a class="rec-v-card ${primary ? '' : 'no-poster'}" href="${previewBaseUrl}${encodeURIComponent(c.id)}">
        ${primary ? `
          <img
            src="${primary}"
            alt="${escapeHtml(title)}"
            loading="lazy"
            decoding="async"
            onerror="if('${fallback}' && this.src!=='${fallback}'){this.src='${fallback}';}else{this.style.display='none';this.parentElement.classList.add('no-poster');}"
          >
        ` : ''}
        <div class="rec-v-fallback-title">${escapeHtml(title)}</div>
      </a>
    `;
  }).join('');
}

export function renderRecommendationsFromCatalog({ catalog, currentItem, userAgeLimit = 18, elements, previewBaseUrl = 'preview.html?preview=' }) {
  const {
    mltSection, mltGrid,
    langSection, langTitle, langGrid,
    studioSection, studioTitle, studioGrid
  } = elements;

  if (!currentItem || !Array.isArray(catalog)) {
    if (mltSection) mltSection.style.display = 'none';
    if (langSection) langSection.style.display = 'none';
    if (studioSection) studioSection.style.display = 'none';
    return;
  }

  // Filter out current title & titles above user's age limit
  const eligible = catalog.filter(c => {
    if (!c || c.id === currentItem.id) return false;
    return parseAgeLimitValue(c.Age_Rating) <= userAgeLimit;
  });

  const usedIds = new Set([currentItem.id]);

  const targetMeta = {
    genres: new Set(splitCsvList(currentItem.Genres)),
    descTokens: tokenizeDescription(currentItem.Discription || currentItem.Description || ''),
    langs: new Set(splitCsvList(currentItem.Langauge || currentItem.Language)),
    tags: new Set(splitCsvList(currentItem.Tags)),
    studio: String(currentItem.Studio || '').trim().toLowerCase()
  };

  // 1. More Like This (main row)
  const moreLikeThisItems = eligible
    .map(c => ({ item: c, score: scoreMoreLikeThis(targetMeta, c) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map(s => s.item);

  moreLikeThisItems.forEach(c => usedIds.add(c.id));

  if (moreLikeThisItems.length > 0 && mltSection && mltGrid) {
    mltGrid.classList.toggle('single-row', moreLikeThisItems.length <= 4);
    mltGrid.innerHTML = renderVerticalPosterCards(moreLikeThisItems, previewBaseUrl);
    mltSection.style.display = 'block';
  } else if (mltSection) {
    mltSection.style.display = 'none';
  }

  // 2. More in [Language]
  const displayLangs = splitDisplayList(currentItem.Langauge || currentItem.Language);
  const primaryLangDisplay = displayLangs[0] || '';
  const primaryLangLower = primaryLangDisplay.toLowerCase();

  let moreLangItems = [];
  if (primaryLangLower) {
    moreLangItems = eligible
      .filter(c => {
        if (usedIds.has(c.id)) return false;
        const cLangs = splitCsvList(c.Langauge || c.Language);
        return cLangs.some(l => l === primaryLangLower || l.includes(primaryLangLower) || primaryLangLower.includes(l));
      })
      .sort((a, b) => parseRatingNormalized(b.Rating) - parseRatingNormalized(a.Rating))
      .slice(0, 12);
  }

  if (moreLangItems.length > 0 && langSection && langGrid) {
    moreLangItems.forEach(c => usedIds.add(c.id));
    if (langTitle) langTitle.innerText = `More in ${primaryLangDisplay}`;
    langGrid.innerHTML = renderVerticalPosterCards(moreLangItems, previewBaseUrl);
    langSection.style.display = 'block';
  } else if (langSection) {
    langSection.style.display = 'none';
  }

  // 3. More from [Studio]
  const studioDisplay = String(currentItem.Studio || '').trim();
  const studioLower = studioDisplay.toLowerCase();

  let moreStudioItems = [];
  if (studioLower) {
    moreStudioItems = eligible
      .filter(c => {
        if (usedIds.has(c.id)) return false;
        const cStudio = String(c.Studio || '').trim().toLowerCase();
        return cStudio && (cStudio === studioLower || cStudio.includes(studioLower) || studioLower.includes(cStudio));
      })
      .sort((a, b) => parseRatingNormalized(b.Rating) - parseRatingNormalized(a.Rating))
      .slice(0, 12);
  }

  if (moreStudioItems.length > 0 && studioSection && studioGrid) {
    moreStudioItems.forEach(c => usedIds.add(c.id));
    if (studioTitle) studioTitle.innerText = `More from ${studioDisplay}`;
    studioGrid.innerHTML = renderVerticalPosterCards(moreStudioItems, previewBaseUrl);
    studioSection.style.display = 'block';
  } else if (studioSection) {
    studioSection.style.display = 'none';
  }
}

export function wireRecommendationCarouselArrows(arrows = []) {
  arrows.forEach(([prevBtn, nextBtn, grid]) => {
    if (prevBtn && grid) prevBtn.onclick = () => grid.scrollBy({ left: -540, behavior: 'smooth' });
    if (nextBtn && grid) nextBtn.onclick = () => grid.scrollBy({ left: 540, behavior: 'smooth' });
  });
}

export async function loadAndRenderRecommendations({ db, collectionName, currentItem, userAgeLimit = 18, elements, arrows = [], previewBaseUrl = 'preview.html?preview=' }) {
  wireRecommendationCarouselArrows(arrows);
  try {
    const catalog = await getCachedCollectionCatalog(db, collectionName);
    renderRecommendationsFromCatalog({ catalog, currentItem, userAgeLimit, elements, previewBaseUrl });
    return catalog;
  } catch (err) {
    console.error('Failed to load recommendations:', err);
    return [];
  }
}
