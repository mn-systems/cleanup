/**
 * TVDigitalFeed - Standalone Digital Feed Engine for TV Shows
 * Requires: firebase-app-compat.js, firebase-firestore-compat.js, (optional) hls.js
 */
(function (global) {
  "use strict";

  const SLOT_KEY_REGEX = /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/;
  const DEFAULT_PROXIES = [
    "https://pipedapi.kavin.rocks",
    "https://inv.nadeko.net",
    "https://invidious.nerdvpn.de"
  ];

  class TVDigitalFeed {
    constructor(options = {}) {
      this.firebaseConfig = options.firebaseConfig || null;
      this.ytApiKey = options.ytApiKey || "";
      this.channelId = options.channelId || "";
      this.preloadLeadMs = options.preloadLeadMs || 15000;
      this.proxies = options.proxies || DEFAULT_PROXIES;

      // Callbacks for your original player
      this.onItemChange = options.onItemChange || (() => {});
      this.onPreloadNext = options.onPreloadNext || (() => {});
      this.onScheduleUpdate = options.onScheduleUpdate || (() => {});
      this.onTick = options.onTick || (() => {});
      this.onStatus = options.onStatus || (() => {});
      this.onError = options.onError || ((err) => console.error("[TVDigitalFeed]", err));

      // Init Firebase safely (reuse if already initialized in your player)
      if (!global.firebase) {
        throw new Error("Firebase Compat SDK must be loaded before tv-digital-feed.js");
      }
      if (!global.firebase.apps.length) {
        if (!this.firebaseConfig) throw new Error("firebaseConfig is required");
        global.firebase.initializeApp(this.firebaseConfig);
      }
      this.db = global.firebase.firestore();

      // Internal state
      this.channelData = null;
      this.showsMap = new Map();
      this.episodesCache = new Map();
      this.introCache = new Map();
      this.streamCache = new Map();
      this.timeline = [];
      this.currentItem = null;
      this.preloadedItemId = null;
      this.tickTimer = null;
      this.isCheckingSync = false;
      this.lastResetDayStr = "";
    }

    // ---------- Public API ----------
    async getChannels() {
      const snap = await this.db.collection("Digital-Feed").get();
      const list = [];
      snap.forEach((d) => {
        const data = d.data();
        list.push({ id: d.id, name: data.Name || data.ChannelName || d.id, logo: data.Logo || "", data });
      });
      return list.sort((a, b) => a.name.localeCompare(b.name));
    }

    async start(channelId = null) {
      if (channelId) this.channelId = channelId;
      if (!this.channelId) {
        const params = new URLSearchParams(global.location.search);
        this.channelId = params.get("c") || params.get("channel") || "";
      }

      await this._loadShowsCatalog();

      if (!this.channelId) {
        const channels = await this.getChannels();
        this.channelId = (channels.find((c) => c.id === "disney-jr") || channels[0])?.id || "disney-jr";
      }

      await this.switchChannel(this.channelId);
    }

    async switchChannel(channelId) {
      this.stopClock();
      this.channelId = channelId;
      this.currentItem = null;
      this.preloadedItemId = null;

      try {
        this.onStatus(`Loading channel "${this.channelId}"...`);
        const snap = await this.db.collection("Digital-Feed").doc(this.channelId).get();
        if (!snap.exists) {
          throw new Error(`Channel "${this.channelId}" not found in Digital-Feed`);
        }

        this.channelData = snap.data();
        const now = Date.now();
        this.timeline = await this._buildCompactTimeline(now);
        this.onScheduleUpdate(this.getSchedule(), this.getChannelInfo());

        if (this.timeline.length === 0) {
          throw new Error(`No playable episodes found for "${this.channelId}"`);
        }

        const liveItem = this.timeline.find((it) => it.startTime <= now && now < it.endTime) || this.timeline[0];
        if (liveItem.startTime <= now) {
          this._emitItemChange(liveItem, now);
        } else {
          this.onStatus(`Off-Air. Next: "${liveItem.title}" at ${new Date(liveItem.startTime).toLocaleTimeString()}`);
        }

        this._startClock();
        return this.getNowPlaying();
      } catch (err) {
        this.onError(err);
        throw err;
      }
    }

    getChannelInfo() {
      return {
        id: this.channelId,
        name: this.channelData?.Name || this.channelData?.ChannelName || this.channelId,
        logo: this.channelData?.Logo || "",
        raw: this.channelData
      };
    }

    getSchedule() {
      const now = Date.now();
      return this.timeline.filter((it) => it.endTime > now);
    }

    getNowPlaying() {
      if (!this.currentItem) return null;
      const now = Date.now();
      const seekSeconds = (this.currentItem.initialOffset || 0) + Math.max(0, (now - this.currentItem.startTime) / 1000);
      const nextItem = this.timeline.find((it) => it.startTime >= this.currentItem.endTime - 500 && it.itemId !== this.currentItem.itemId) || null;
      return { item: this.currentItem, seekSeconds, nextItem };
    }

    // Resolves direct MP4/HLS stream (or YouTube proxy stream + videoId fallback)
    async resolveStream(item) {
      if (!item) return null;
      if (item.stream) {
        return {
          url: item.stream,
          type: item.stream.includes(".m3u8") ? "hls" : "mp4",
          videoId: null,
          source: "direct"
        };
      }
      if (!item.videoId) return null;
      if (this.streamCache.has(item.videoId)) return this.streamCache.get(item.videoId);

      try {
        const resolved = await Promise.any(this.proxies.map((p) => this._querySingleProxy(p, item.videoId)));
        this.streamCache.set(item.videoId, resolved);
        return resolved;
      } catch (_) {
        return { url: null, type: "youtube", videoId: item.videoId, source: "youtube-fallback" };
      }
    }

    // Call this from your player's <video> "ended" event as a backup to wall-clock switching
    notifyEnded() {
      if (!this.currentItem) return;
      const now = Date.now();
      const next = this.timeline.find((it) => it.startTime > this.currentItem.startTime && it.itemId !== this.currentItem.itemId);
      if (next) this._emitItemChange(next, now, true);
    }

    stopClock() {
      if (this.tickTimer) {
        clearInterval(this.tickTimer);
        this.tickTimer = null;
      }
    }

    destroy() {
      this.stopClock();
      this.episodesCache.clear();
      this.introCache.clear();
      this.streamCache.clear();
    }

    // ---------- Internal Clock & Events ----------
    _emitItemChange(item, nowMs, forceFromOffset = false) {
      this.currentItem = item;
      if (item.slotType === "filler" && typeof item.adCursorIndex === "number") {
        this.db.collection("Digital-Feed").doc(this.channelId).update({ Promo_Last_Index: item.adCursorIndex + 1 }).catch(() => {});
      }
      const seekSeconds = (item.initialOffset || 0) + (forceFromOffset ? 0 : Math.max(0, (nowMs - item.startTime) / 1000));
      this.onItemChange(item, seekSeconds, this.getChannelInfo());
      this.onScheduleUpdate(this.getSchedule(), this.getChannelInfo());
    }

    _startClock() {
      this.stopClock();
      this.tickTimer = setInterval(async () => {
        const now = Date.now();
        const todayStr = this._formatUDATE(new Date(now));

        if (!this.isCheckingSync && (todayStr !== this.lastResetDayStr || this.timeline.filter((it) => it.endTime > now).length <= 2)) {
          this.isCheckingSync = true;
          try {
            this.timeline = await this._buildCompactTimeline(now);
            this.onScheduleUpdate(this.getSchedule(), this.getChannelInfo());
          } finally {
            this.isCheckingSync = false;
          }
        }

        if (!this.currentItem) {
          const liveNow = this.timeline.find((it) => it.startTime <= now && now < it.endTime);
          if (liveNow) this._emitItemChange(liveNow, now);
          return;
        }

        if (now >= this.currentItem.endTime) {
          const next = this.timeline.find((it) => it.startTime <= now && now < it.endTime);
          if (next && next.slotKey !== this.currentItem.slotKey && next.slotType !== "filler") {
            this.timeline = await this._buildCompactTimeline(now);
            const syncedNext = this.timeline.find((it) => it.startTime <= now && now < it.endTime);
            if (syncedNext) this._emitItemChange(syncedNext, now);
          } else if (next) {
            this._emitItemChange(next, now);
          } else {
            this.timeline = await this._buildCompactTimeline(now);
            if (this.timeline[0] && this.timeline[0].startTime <= now) {
              this._emitItemChange(this.timeline[0], now);
            }
          }
          return;
        }

        const elapsedSec = Math.max(0, (now - this.currentItem.startTime) / 1000);
        const durationSec = Math.max(1, this.currentItem.durationSec);
        this.onTick({
          item: this.currentItem,
          elapsedSec,
          durationSec,
          progressPct: Math.min(100, (elapsedSec / durationSec) * 100)
        });

        // Preload trigger
        if (this.currentItem.endTime - now <= this.preloadLeadMs) {
          const nextItem = this.timeline.find((it) => it.startTime >= this.currentItem.endTime - 500 && it.itemId !== this.currentItem.itemId);
          if (nextItem && this.preloadedItemId !== nextItem.itemId) {
            this.preloadedItemId = nextItem.itemId;
            this.onPreloadNext(nextItem, nextItem.initialOffset || 0);
          }
        }
      }, 500);
    }

    // ---------- Helpers ----------
    _safeGet(k) { try { return global.localStorage.getItem(k); } catch (_) { return null; } }
    _safeSet(k, v) { try { global.localStorage.setItem(k, v); } catch (_) {} }

    _toMin(hhmm) {
      const [h, m] = String(hhmm || "0:00").split(":").map(Number);
      return (h || 0) * 60 + (m || 0);
    }

    _parseSlotRange(key) {
      const [s, e] = key.split("-");
      const st = this._toMin(s);
      let en = this._toMin(e);
      if (en <= st) en += 1440;
      return { st, en };
    }

    _formatUDATE(d) {
      return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
    }

    _formatFullClock(ms) {
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    }

    _parseUDATE(str) {
      const m = String(str || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      return m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
    }

    _parseISO8601(iso) {
      if (!iso) return 0;
      const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
      return m ? parseInt(m[1] || 0, 10) * 3600 + parseInt(m[2] || 0, 10) * 60 + parseInt(m[3] || 0, 10) : 0;
    }

    _extractPlaylistId(input) {
      const raw = String(input || "").trim();
      const match = raw.match(/[?&]list=([^&#]+)/);
      if (match) return match[1];
      return /^[a-zA-Z0-9_-]{10,}$/.test(raw) ? raw : "";
    }

    _extractVideoId(input) {
      const raw = String(input || "").trim();
      const m = raw.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([a-zA-Z0-9_-]{11})/);
      if (m) return m[1];
      return /^[a-zA-Z0-9_-]{11}$/.test(raw) ? raw : "";
    }

    _toShortSeasonTag(label) {
      const m = String(label || "").match(/\d+/);
      return m ? `S${m[0]}` : String(label || "S1").trim();
    }

    _getSlotType(obj) {
      if (String(obj.Fresh).toLowerCase() === "true") return "fresh";
      if (String(obj.Repeat).toLowerCase() === "true") return "repeat";
      return "archive";
    }

    _isAdFree(obj) {
      return String(obj["Ad-Free"] || obj.AdFree || "").toLowerCase() === "true";
    }

    _seededShuffle(items, seedStr) {
      const copy = [...items];
      let h = 2166136261 >>> 0;
      for (let i = 0; i < seedStr.length; i++) {
        h ^= seedStr.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      let a = h >>> 0;
      const rng = () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    }

    // ---------- Cursor & Where Parsers ----------
    _resolveTokenToIndex0(token, kind, episodes, defaultSeasonShort = "") {
      const clean = String(token || "").replace(/:+$/, "").trim();
      if (!clean || /^latest$/i.test(clean)) return 0;

      const stMatch = clean.match(/^(?:S|Season\s*)(\d+)\s*:\s*(\d+)$/i);
      if (stMatch && episodes.length > 0) {
        const targetShort = `S${stMatch[1]}`.toUpperCase();
        const localIdx = parseInt(stMatch[2], 10);
        const found = episodes.findIndex((ep) => ep.seasonShort?.toUpperCase() === targetShort && ep.seasonLocalIdx === localIdx);
        if (found >= 0) return found;
      }

      const num = parseInt(clean, 10);
      if (!Number.isFinite(num)) return 0;

      if (defaultSeasonShort && episodes.length > 0) {
        const found = episodes.findIndex((ep) => ep.seasonShort?.toUpperCase() === defaultSeasonShort.toUpperCase() && ep.seasonLocalIdx === num);
        if (found >= 0) return found;
      }
      return kind === "ARRAY" ? Math.max(0, num) : Math.max(0, num - 1);
    }

    _parseCursorExpr(str, episodes = []) {
      const raw = String(str || "");
      const udateMatch = raw.match(/UDATE\s+(\d{1,2}\/\d{1,2}\/\d{4})/i);
      const udate = udateMatch ? this._parseUDATE(udateMatch[1]) : null;
      const udateStr = udate ? this._formatUDATE(udate) : null;

      const kindPrefixMatch = raw.match(/(VIDEO|VID|Array)\s*:/i);
      const rawKind = kindPrefixMatch ? kindPrefixMatch[1].toUpperCase() : "VIDEO";
      const kind = rawKind === "ARRAY" ? "ARRAY" : "VIDEO";
      const labelPrefix = rawKind === "ARRAY" ? "Array" : rawKind === "VID" ? "VID" : "VIDEO";

      const seasonBraceMatch = raw.match(/(?:S|Season\s*)(\d+)\s*:\s*\{([^}]+)\}/i);
      const braceMatch = raw.match(/\{([^}]+)\}/);
      const defaultSeasonShort = seasonBraceMatch ? `S${seasonBraceMatch[1]}` : "";
      const seasonTagged = /S\d+\s*:/i.test(raw);

      if (braceMatch) {
        const rawTokens = braceMatch[1].split(",").map((t) => t.trim()).filter(Boolean);
        const resolvedIndices0 = rawTokens.map((t) => this._resolveTokenToIndex0(t, kind, episodes, defaultSeasonShort));
        const safe = resolvedIndices0.length > 0 ? resolvedIndices0 : [0];
        return { kind, labelPrefix, hasBraceList: true, seasonTagged, resolvedIndices0: safe, index0: safe[0], lastIndex0: safe[safe.length - 1], udate, udateStr };
      }

      const singleMatch = raw.match(/(?:VIDEO|VID|Array)\s*:\s*([^,]+)/i);
      const token = singleMatch ? singleMatch[1].trim() : (kind === "ARRAY" ? "0" : "1");
      const idx0 = this._resolveTokenToIndex0(token, kind, episodes, "");
      return { kind, labelPrefix, hasBraceList: false, seasonTagged, resolvedIndices0: [idx0], index0: idx0, lastIndex0: idx0, udate, udateStr };
    }

    _formatCursorList(batch, parsedCursor, dateStr) {
      if (!batch || batch.length === 0) return null;
      const tokens = batch.map((ep) => {
        if (parsedCursor.kind === "ARRAY" && parsedCursor.seasonTagged && ep.seasonShort) {
          return `${ep.seasonShort}:${ep.seasonLocalIdx}`;
        }
        return parsedCursor.kind === "ARRAY" ? String(ep.epIndex0) : String(ep.epNum1Based);
      });
      return `${parsedCursor.labelPrefix}: {${tokens.join(",")}} , UDATE ${dateStr}`;
    }

    _parseWhereExpr(str) {
      const m = String(str || "").trim().match(/^(\d{1,2}:\d{2}-\d{1,2}:\d{2})\s*(?:L_Stopped\s*([+-]\s*\d+)?)?/i);
      return m ? { targetSlotKey: m[1], offset: m[2] ? parseInt(m[2].replace(/\s+/g, ""), 10) : 0 } : null;
    }

    // ---------- Catalog & Duration Probing ----------
    async _loadShowsCatalog() {
      if (this.showsMap.size > 0) return;
      for (const colName of ["TV Shows", "Shows", "Shows.1"]) {
        try {
          const snap = await this.db.collection(colName).get();
          snap.forEach((d) => {
            const data = d.data();
            const entry = { id: d.id, collection: colName, name: data.Name || d.id, data };
            this.showsMap.set(d.id.toLowerCase(), entry);
            if (data.Name) this.showsMap.set(String(data.Name).trim().toLowerCase(), entry);
          });
        } catch (_) {}
      }
    }

    _findShow(contentName) {
      const norm = String(contentName || "").trim().toLowerCase();
      if (!norm) return null;
      if (this.showsMap.has(norm)) return this.showsMap.get(norm);
      const slug = norm.replace(/\s+/g, "-");
      if (this.showsMap.has(slug)) return this.showsMap.get(slug);
      for (const [k, v] of this.showsMap.entries()) {
        if (k.startsWith(norm) || norm.startsWith(k)) return v;
      }
      return null;
    }

    _probeWithHls(url, timeoutMs = 12000) {
      return new Promise((resolve) => {
        if (!global.Hls || !global.Hls.isSupported()) return resolve(null);
        const v = document.createElement("video");
        v.muted = true;
        const hls = new global.Hls({ maxBufferLength: 1, maxMaxBufferLength: 2, enableWorker: false });
        let done = false;
        const finish = (d) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          try { hls.destroy(); } catch (_) {}
          v.removeAttribute("src");
          v.load();
          resolve(Number.isFinite(d) && d > 3 ? Math.round(d) : null);
        };
        const t = setTimeout(() => finish(null), timeoutMs);
        hls.on(global.Hls.Events.LEVEL_LOADED, (_, data) => { if (data?.details?.totalduration > 3) finish(data.details.totalduration); });
        hls.on(global.Hls.Events.ERROR, (_, data) => { if (data?.fatal) finish(null); });
        v.addEventListener("loadedmetadata", () => { if (v.duration > 3) finish(v.duration); }, { once: true });
        hls.loadSource(url);
        hls.attachMedia(v);
      });
    }

    _probeWithNative(url, timeoutMs = 12000) {
      return new Promise((resolve) => {
        const v = document.createElement("video");
        v.preload = "metadata";
        v.muted = true;
        v.playsInline = true;
        let done = false;
        const finish = (d) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          v.removeAttribute("src");
          v.load();
          resolve(Number.isFinite(d) && d > 3 ? Math.round(d) : null);
        };
        const t = setTimeout(() => finish(null), timeoutMs);
        v.addEventListener("loadedmetadata", () => finish(v.duration), { once: true });
        v.addEventListener("durationchange", () => { if (Number.isFinite(v.duration) && v.duration > 3) finish(v.duration); });
        v.addEventListener("error", () => finish(null), { once: true });
        v.src = url;
        v.load();
      });
    }

    async _probeDurationCached(url, fallbackSec = 1320) {
      const key = `df_dur_${url}`;
      const cached = Number(this._safeGet(key) || 0);
      if (cached > 3) return cached;

      let dur = url.includes(".m3u8") ? await this._probeWithHls(url) : await this._probeWithNative(url);
      if (!dur) dur = url.includes(".m3u8") ? await this._probeWithNative(url, 8000) : await this._probeWithHls(url, 8000);
      if (dur && dur > 3) {
        this._safeSet(key, String(dur));
        return dur;
      }
      return fallbackSec;
    }

    async _fetchSingleYouTubeVideo(videoId, label) {
      if (!this.ytApiKey) return [];
      const key = `df_yt_vid_${videoId}`;
      try {
        const cached = JSON.parse(this._safeGet(key) || "null");
        if (cached && cached.durationSec > 0) return [cached];
      } catch (_) {}

      const res = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${encodeURIComponent(videoId)}&key=${this.ytApiKey}`);
      const data = await res.json();
      if (data.error || !data.items?.length) return [];
      const item = data.items[0];
      const durationSec = this._parseISO8601(item.contentDetails?.duration);
      if (durationSec <= 0) return [];
      const obj = {
        videoId,
        title: item.snippet?.title || videoId,
        season: label,
        thumbnail: item.snippet?.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        durationSec
      };
      this._safeSet(key, JSON.stringify(obj));
      return [obj];
    }

    async _fetchYouTubePlaylist(playlistInput, seasonLabel) {
      const playlistId = this._extractPlaylistId(playlistInput);
      if (!playlistId) {
        const vid = this._extractVideoId(playlistInput);
        if (vid) return this._fetchSingleYouTubeVideo(vid, seasonLabel);
        if (/^https?:\/\//i.test(String(playlistInput || "").trim())) {
          const url = String(playlistInput).trim();
          return [{ title: seasonLabel || "Episode", stream: url, season: seasonLabel, thumbnail: "", durationSec: await this._probeDurationCached(url) }];
        }
        return [];
      }
      if (!this.ytApiKey) return [];

      const key = `df_yt_pl_${playlistId}`;
      try {
        const cached = JSON.parse(this._safeGet(key) || "null");
        if (cached && Date.now() - cached.savedAt < 6 * 3600 * 1000 && cached.videos?.length > 0) return cached.videos;
      } catch (_) {}

      const rawItems = [];
      let pageToken = "";
      let pages = 0;

      do {
        const url = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
        url.searchParams.set("part", "snippet,contentDetails");
        url.searchParams.set("maxResults", "50");
        url.searchParams.set("playlistId", playlistId);
        url.searchParams.set("key", this.ytApiKey);
        if (pageToken) url.searchParams.set("pageToken", pageToken);

        const res = await fetch(url);
        const data = await res.json();
        if (data.error) return [];

        for (const item of data.items || []) {
          const videoId = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
          const title = item.snippet?.title || "";
          if (!videoId || title === "Private video" || title === "Deleted video") continue;
          const thumbs = item.snippet?.thumbnails || {};
          rawItems.push({ videoId, title, season: seasonLabel, thumbnail: thumbs.medium?.url || thumbs.default?.url || "" });
        }
        pageToken = data.nextPageToken || "";
        pages++;
      } while (pageToken && pages < 40);

      const durMap = new Map();
      for (let i = 0; i < rawItems.length; i += 50) {
        const ids = rawItems.slice(i, i + 50).map((v) => v.videoId);
        const vRes = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${ids.join(",")}&key=${this.ytApiKey}`);
        const vData = await vRes.json();
        for (const v of vData.items || []) {
          const d = this._parseISO8601(v.contentDetails?.duration);
          if (d > 0) durMap.set(v.id, d);
        }
      }

      const videos = rawItems.map((it) => ({ ...it, durationSec: durMap.get(it.videoId) || 0 })).filter((it) => it.durationSec > 0);
      if (videos.length > 0) this._safeSet(key, JSON.stringify({ savedAt: Date.now(), videos }));
      return videos;
    }

    _collectPlaylists(mapObj) {
      const entries = [];
      if (!mapObj || typeof mapObj !== "object") return entries;
      const keys = Object.keys(mapObj).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
      for (const label of keys) {
        const val = mapObj[label];
        if (typeof val === "string" && val.trim()) entries.push({ label, url: val.trim() });
        else if (Array.isArray(val)) val.forEach((u) => { if (typeof u === "string" && u.trim()) entries.push({ label, url: u.trim() }); });
      }
      return entries;
    }

    async _loadShowIntro(contentName) {
      const show = this._findShow(contentName);
      if (!show) return null;
      const raw = String(show.data.Intro || show.data.intro || "").trim();
      if (!raw) return null;
      if (this.introCache.has(show.id)) return this.introCache.get(show.id);

      const vid = this._extractVideoId(raw);
      let introObj = null;
      if (vid) {
        const list = await this._fetchSingleYouTubeVideo(vid, "Show Intro");
        if (list.length > 0) introObj = { ...list[0], title: `${show.name} Intro` };
      } else if (/^https?:\/\//i.test(raw)) {
        introObj = { title: `${show.name} Intro`, stream: raw, season: "Show Intro", thumbnail: show.data["Poster.h"] || "", durationSec: await this._probeDurationCached(raw, 20) };
      }
      this.introCache.set(show.id, introObj);
      return introObj;
    }

    async _loadPromosAndAds() {
      const raw = this.channelData["Promo & Ads"] ?? this.channelData["Promo & ads"] ?? this.channelData.PromoAndAds;
      const urls = [];

      if (Array.isArray(raw)) {
        raw.forEach((item) => {
          if (typeof item === "string" && /^https?:\/\//i.test(item.trim())) urls.push({ url: item.trim(), title: "" });
          else if (item && typeof item === "object" && (item.Stream || item.stream)) urls.push({ url: (item.Stream || item.stream).trim(), title: item.Name || item.title || "", dur: item.Duration });
        });
      } else if (typeof raw === "string" && raw.trim()) {
        if (/youtube\.com|youtu\.be|list=/i.test(raw)) return await this._fetchYouTubePlaylist(raw, "Promo & Ads");
        raw.split(",").forEach((u) => { if (/^https?:\/\//i.test(u.trim())) urls.push({ url: u.trim(), title: "" }); });
      }

      if (urls.length === 0) return [];
      const ads = [];
      for (let i = 0; i < urls.length; i += 3) {
        const chunk = urls.slice(i, i + 3);
        const probed = await Promise.all(
          chunk.map(async (entry, idx) => ({
            adIdx: i + idx,
            title: entry.title || `Promo & Ad #${i + idx + 1}`,
            stream: entry.url,
            season: "Promo & Ads",
            thumbnail: "",
            durationSec: typeof entry.dur === "number" ? entry.dur : await this._probeDurationCached(entry.url, 30)
          }))
        );
        ads.push(...probed);
      }
      return ads;
    }

    async _loadEpisodesForSlot(slotObj) {
      try {
        const sourceRaw = String(slotObj.Source || "").trim();
        const lastExpr = this._parseCursorExpr(slotObj.Last_Stopped || slotObj.Repeat_From || "");

        if (/youtube\.com|youtu\.be|list=/i.test(sourceRaw)) {
          const k = `DIRECT_PL_${sourceRaw}`;
          if (this.episodesCache.has(k)) return this.episodesCache.get(k);
          const vids = await this._fetchYouTubePlaylist(sourceRaw, slotObj.Content || "Playlist");
          const tagged = vids.map((v, idx) => ({ ...v, epIndex0: idx, epNum1Based: idx + 1, seasonShort: "S1", seasonLocalIdx: idx }));
          this.episodesCache.set(k, tagged);
          return tagged;
        }

        const show = this._findShow(slotObj.Content);
        if (!show) return [];

        const forceArray = sourceRaw.toLowerCase() === "array" || lastExpr.kind === "ARRAY";
        const forcePlaylist = sourceRaw.toLowerCase().includes("playlist") || lastExpr.kind === "VIDEO";
        const cacheKey = `${show.id}_${forceArray ? "ARRAY" : "YT"}`;
        if (this.episodesCache.has(cacheKey)) return this.episodesCache.get(cacheKey);

        const d = show.data;
        const episodes = [];
        const arrayFields = Object.entries(d)
          .filter(([, val]) => Array.isArray(val) && val.length > 0 && typeof val[0] === "object" && (val[0].Stream || val[0].stream))
          .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
        const playlistEntries = [...this._collectPlaylists(d.Playlists), ...this._collectPlaylists(d["Episodes Playlists"])];

        if ((forceArray || (!forcePlaylist && playlistEntries.length === 0)) && arrayFields.length > 0) {
          const poster = d["Poster.h"] || d.Banner || "";
          for (const [seasonLabel, arr] of arrayFields) {
            const sShort = this._toShortSeasonTag(seasonLabel);
            for (let i = 0; i < arr.length; i += 3) {
              const chunk = arr.slice(i, i + 3);
              const batch = await Promise.all(
                chunk.map(async (ep, offsetIdx) => {
                  const localIdx = i + offsetIdx;
                  const stream = ep.Stream || ep.stream;
                  return {
                    title: (ep.Name || ep.name || "").trim() || `${show.name} — ${seasonLabel} Ep ${localIdx}`,
                    stream,
                    season: seasonLabel,
                    seasonShort: sShort,
                    seasonLocalIdx: localIdx,
                    thumbnail: poster,
                    durationSec: typeof ep.Duration === "number" ? ep.Duration : await this._probeDurationCached(stream, 1320)
                  };
                })
              );
              episodes.push(...batch);
            }
          }
        } else if (playlistEntries.length > 0) {
          for (const { label, url } of playlistEntries) {
            try {
              const vids = await this._fetchYouTubePlaylist(url, label);
              const sShort = this._toShortSeasonTag(label);
              vids.forEach((v, localIdx) => episodes.push({ ...v, seasonShort: sShort, seasonLocalIdx: localIdx }));
            } catch (_) {}
          }
        }

        episodes.forEach((ep, flatIdx) => {
          ep.epIndex0 = flatIdx;
          ep.epNum1Based = flatIdx + 1;
        });

        this.episodesCache.set(cacheKey, episodes);
        return episodes;
      } catch (err) {
        return [];
      }
    }

    // ---------- Timeline & Ad-Break Builder ----------
    _getBlockSec(epDurSec, isAdFree) {
      if (isAdFree) return epDurSec;
      return epDurSec <= 40 * 60 ? Math.max(epDurSec, 30 * 60) : Math.max(epDurSec, 60 * 60);
    }

    _simulateWindow(episodes, startCursor, windowSec, isAdFree) {
      if (episodes.length === 0 || windowSec <= 0) return { batch: [], nextCursor: startCursor };
      let cursor = ((startCursor % episodes.length) + episodes.length) % episodes.length;
      let used = 0;
      const batch = [];
      let safety = 0;

      while (safety < episodes.length + 5) {
        safety++;
        const ep = episodes[cursor % episodes.length];
        const blockSec = this._getBlockSec(ep.durationSec, isAdFree);
        if (windowSec - used <= 0) break;
        if (blockSec <= windowSec - used) {
          batch.push({ ...ep, blockSec });
          used += blockSec;
          cursor = (cursor + 1) % episodes.length;
        } else {
          break;
        }
      }

      if (batch.length === 0 && windowSec >= 60) {
        const ep = episodes[cursor % episodes.length];
        batch.push({ ...ep, blockSec: this._getBlockSec(ep.durationSec, isAdFree) });
        cursor = (cursor + 1) % episodes.length;
      }
      return { batch, nextCursor: cursor };
    }

    _computeSlotBatches(episodes, parsedCursor, slotDurSec, introDurSec, todayMidnightMs, isAdFree) {
      const effectiveSlotSec = Math.max(60, slotDurSec - introDurSec);
      if (episodes.length === 0) return { yesterdayBatch: [], todayBatch: [], tomorrowBatch: [], needsFirestoreUpdate: false };

      const todayStr = this._formatUDATE(new Date(todayMidnightMs));
      const daysDiff = parsedCursor.udate ? Math.max(0, Math.round((todayMidnightMs - parsedCursor.udate.getTime()) / 86400000)) : 0;

      if (parsedCursor.udateStr === todayStr && parsedCursor.hasBraceList) {
        const todayBatch = parsedCursor.resolvedIndices0.map((idx0) => {
          const ep = episodes[((idx0 % episodes.length) + episodes.length) % episodes.length];
          return { ...ep, blockSec: this._getBlockSec(ep.durationSec, isAdFree) };
        });
        const lastIdx0 = todayBatch[todayBatch.length - 1].epIndex0;
        const tmrSim = this._simulateWindow(episodes, (lastIdx0 + 1) % episodes.length, effectiveSlotSec, isAdFree);
        return { yesterdayBatch: todayBatch, todayBatch, tomorrowBatch: tmrSim.batch, needsFirestoreUpdate: false };
      }

      const dayBatches = [];
      let cursor = 0;

      if (parsedCursor.hasBraceList && daysDiff >= 1) {
        const udateBatch = parsedCursor.resolvedIndices0.map((idx0) => {
          const ep = episodes[((idx0 % episodes.length) + episodes.length) % episodes.length];
          return { ...ep, blockSec: this._getBlockSec(ep.durationSec, isAdFree) };
        });
        dayBatches.push(udateBatch);
        cursor = (udateBatch[udateBatch.length - 1].epIndex0 + 1) % episodes.length;
        for (let d = 1; d <= daysDiff + 1; d++) {
          const sim = this._simulateWindow(episodes, cursor, effectiveSlotSec, isAdFree);
          dayBatches.push(sim.batch);
          cursor = sim.nextCursor;
        }
      } else {
        cursor = parsedCursor.index0 % episodes.length;
        for (let d = 0; d <= daysDiff + 1; d++) {
          const sim = this._simulateWindow(episodes, cursor, effectiveSlotSec, isAdFree);
          dayBatches.push(sim.batch);
          cursor = sim.nextCursor;
        }
      }

      const todayBatch = dayBatches[daysDiff] || dayBatches[0] || [];
      return {
        yesterdayBatch: daysDiff >= 1 ? (dayBatches[daysDiff - 1] || todayBatch) : todayBatch,
        todayBatch,
        tomorrowBatch: dayBatches[daysDiff + 1] || todayBatch,
        needsFirestoreUpdate: true
      };
    }

    _createRandomAdDispenser(ads, initialCursor = 0, daySeed = "") {
      let pool = this._seededShuffle(ads, `${this.channelId}_${daySeed}_0`);
      let cursor = ((initialCursor % Math.max(1, pool.length)) + Math.max(1, pool.length)) % Math.max(1, pool.length);
      let cycle = 1;

      return {
        pack: (startMs, endMs, label) => {
          const items = [];
          if (endMs - startMs <= 1000 || pool.length === 0) return items;
          let t = startMs;
          let guard = 0;

          while (t < endMs - 500 && guard < 150) {
            guard++;
            if (cursor >= pool.length) {
              const lastUrl = pool[pool.length - 1]?.stream;
              pool = this._seededShuffle(ads, `${this.channelId}_${daySeed}_${cycle}`);
              if (pool.length > 1 && pool[0]?.stream === lastUrl) pool.push(pool.shift());
              cursor = 0;
              cycle++;
            }
            const ad = pool[cursor];
            const segEnd = Math.min(t + Math.max(5, Number(ad.durationSec || 30)) * 1000, endMs);
            items.push({
              itemId: `ad_${t}_${cursor}`,
              slotType: "filler",
              adCursorIndex: cursor,
              showName: label || "Promo & Ads",
              title: ad.title || "Promo & Ad",
              season: "Promo & Ads",
              videoId: ad.videoId || "",
              stream: ad.stream || "",
              thumbnail: ad.thumbnail || "",
              durationSec: Math.max(1, Math.round((segEnd - t) / 1000)),
              initialOffset: 0,
              startTime: t,
              endTime: segEnd
            });
            t = segEnd;
            cursor++;
          }
          return items;
        }
      };
    }

    async _buildCompactTimeline(nowMs) {
      const slotEntries = Object.entries(this.channelData)
        .filter(([k, v]) => SLOT_KEY_REGEX.test(k) && v && typeof v === "object")
        .sort(([a], [b]) => this._parseSlotRange(a).st - this._parseSlotRange(b).st);

      if (slotEntries.length === 0) return [];

      const adsPool = await this._loadPromosAndAds();
      const todayMidnight = new Date(nowMs);
      todayMidnight.setHours(0, 0, 0, 0);
      const todayMidnightMs = todayMidnight.getTime();
      const todayStr = this._formatUDATE(todayMidnight);
      this.lastResetDayStr = todayStr;

      const adDispenser = this._createRandomAdDispenser(adsPool, Number(this.channelData.Promo_Last_Index || 0), todayStr);
      const slotEpisodesMap = new Map();
      const slotIntroMap = new Map();

      await Promise.all(
        slotEntries.map(async ([key, obj]) => {
          const [eps, intro] = await Promise.all([this._loadEpisodesForSlot(obj), this._loadShowIntro(obj.Content)]);
          slotEpisodesMap.set(key, eps);
          slotIntroMap.set(key, intro);
        })
      );

      const slotState = new Map();
      const pendingUpdates = {};

      for (const [key, obj] of slotEntries) {
        const type = this._getSlotType(obj);
        if (type === "repeat" || obj.Where) continue;

        const adFree = this._isAdFree(obj);
        const eps = slotEpisodesMap.get(key) || [];
        const intro = slotIntroMap.get(key) || null;
        const { st, en } = this._parseSlotRange(key);
        const slotDurSec = (en - st) * 60;
        const todaySlotStartMs = todayMidnightMs + st * 60000;

        const defaultExpr = String(obj.Source).toLowerCase() === "array" ? "Array: 0" : "VID: 1";
        const parsed = this._parseCursorExpr(obj.Last_Stopped || defaultExpr, eps);
        const computed = this._computeSlotBatches(eps, parsed, slotDurSec, intro ? intro.durationSec : 0, todayMidnightMs, adFree);

        slotState.set(key, { eps, intro, parsed, adFree, ...computed });

        if (computed.needsFirestoreUpdate && nowMs >= todaySlotStartMs && computed.todayBatch.length > 0) {
          const newLast = this._formatCursorList(computed.todayBatch, parsed, todayStr);
          const luStr = `${this._formatFullClock(nowMs)}, ${todayStr}`;
          pendingUpdates[`${key}.Last_Stopped`] = newLast;
          pendingUpdates[`${key}.Last_Updated`] = luStr;
          pendingUpdates[`${key}.Last_Updated_Ms`] = todaySlotStartMs;
          obj.Last_Stopped = newLast;
          obj.Last_Updated = luStr;
          obj.Last_Updated_Ms = todaySlotStartMs;
        }
      }

      for (const [key, obj] of slotEntries) {
        const type = this._getSlotType(obj);
        if (type === "repeat" || !obj.Where) continue;

        const adFree = this._isAdFree(obj);
        const eps = slotEpisodesMap.get(key) || [];
        const intro = slotIntroMap.get(key) || null;
        const { st, en } = this._parseSlotRange(key);
        const slotDurSec = (en - st) * 60;
        const effectiveSlotSec = Math.max(60, slotDurSec - (intro ? intro.durationSec : 0));
        const todaySlotStartMs = todayMidnightMs + st * 60000;

        const defaultExpr = String(obj.Source).toLowerCase() === "array" ? "Array: 0" : "VID: 1";
        const parsedSelf = this._parseCursorExpr(obj.Last_Stopped || defaultExpr, eps);

        let computed;
        if (parsedSelf.udateStr === todayStr && parsedSelf.hasBraceList && obj.Last_Stopped) {
          computed = this._computeSlotBatches(eps, parsedSelf, slotDurSec, intro ? intro.durationSec : 0, todayMidnightMs, adFree);
        } else {
          const whereParsed = this._parseWhereExpr(obj.Where);
          const targetState = whereParsed ? slotState.get(whereParsed.targetSlotKey) : null;
          const targetObj = whereParsed ? this.channelData[whereParsed.targetSlotKey] : null;

          let startIdx0 = 0;
          if (targetState?.todayBatch?.length > 0 && eps.length > 0) {
            startIdx0 = (targetState.todayBatch[targetState.todayBatch.length - 1].epIndex0 + (whereParsed.offset || 0)) % eps.length;
          } else if (targetObj?.Last_Stopped && eps.length > 0) {
            startIdx0 = (this._parseCursorExpr(targetObj.Last_Stopped, eps).lastIndex0 + (whereParsed.offset || 0)) % eps.length;
          }

          const simToday = this._simulateWindow(eps, startIdx0, effectiveSlotSec, adFree);
          const simTmr = this._simulateWindow(eps, simToday.nextCursor, effectiveSlotSec, adFree);
          computed = { yesterdayBatch: simToday.batch, todayBatch: simToday.batch, tomorrowBatch: simTmr.batch, needsFirestoreUpdate: true };
        }

        slotState.set(key, { eps, intro, parsed: parsedSelf, adFree, ...computed });

        if (computed.needsFirestoreUpdate && nowMs >= todaySlotStartMs && computed.todayBatch.length > 0) {
          const newLast = this._formatCursorList(computed.todayBatch, parsedSelf, todayStr);
          const luStr = `${this._formatFullClock(nowMs)}, ${todayStr}`;
          pendingUpdates[`${key}.Last_Stopped`] = newLast;
          pendingUpdates[`${key}.Last_Updated`] = luStr;
          pendingUpdates[`${key}.Last_Updated_Ms`] = todaySlotStartMs;
          obj.Last_Stopped = newLast;
          obj.Last_Updated = luStr;
          obj.Last_Updated_Ms = todaySlotStartMs;
        }
      }

      if (Object.keys(pendingUpdates).length > 0) {
        this.db.collection("Digital-Feed").doc(this.channelId).update(pendingUpdates).catch(() => {});
      }

      const rawTimeline = [];
      for (let dayOffset = -1; dayOffset <= 1; dayOffset++) {
        const dayDate = new Date(todayMidnight);
        dayDate.setDate(dayDate.getDate() + dayOffset);

        for (const [key, obj] of slotEntries) {
          const type = this._getSlotType(obj);
          const adFree = this._isAdFree(obj);
          const { st, en } = this._parseSlotRange(key);
          const slotStartMs = dayDate.getTime() + st * 60000;
          const slotEndMs = dayDate.getTime() + en * 60000;
          const intro = slotIntroMap.get(key) || null;
          let batch = [];

          if (type === "repeat") {
            const repExpr = String(obj.Repeat_From || "");
            let targetKey = SLOT_KEY_REGEX.test(repExpr) ? repExpr : null;
            if (!targetKey) {
              const matchEntry =
                slotEntries.find(([k, o]) => k !== key && String(o.Content || "").toLowerCase() === String(obj.Content || "").toLowerCase() && this._getSlotType(o) === "fresh") ||
                slotEntries.find(([k, o]) => k !== key && String(o.Content || "").toLowerCase() === String(obj.Content || "").toLowerCase());
              targetKey = matchEntry ? matchEntry[0] : null;
            }
            if (targetKey && slotState.has(targetKey)) {
              const tState = slotState.get(targetKey);
              const targetSt = this._parseSlotRange(targetKey).st;
              batch = dayOffset === -1 ? tState.yesterdayBatch : dayOffset === 0 ? (st < targetSt ? tState.yesterdayBatch : tState.todayBatch) : (st < targetSt ? tState.todayBatch : tState.tomorrowBatch);
            }
          } else {
            const stObj = slotState.get(key);
            if (stObj) batch = dayOffset === -1 ? stObj.yesterdayBatch : dayOffset === 0 ? stObj.todayBatch : stObj.tomorrowBatch;
          }

          let cursor = slotStartMs;
          if (rawTimeline.length > 0 && rawTimeline[rawTimeline.length - 1].endTime > cursor) cursor = rawTimeline[rawTimeline.length - 1].endTime;

          if (intro && batch.length > 0) {
            const introEnd = cursor + intro.durationSec * 1000;
            rawTimeline.push({
              itemId: `${key}_intro_${dayOffset}_${cursor}`,
              slotKey: key,
              slotType: "intro",
              showName: obj.Content || "Show",
              title: intro.title,
              season: "Show Intro",
              videoId: intro.videoId || "",
              stream: intro.stream || "",
              thumbnail: intro.thumbnail || "",
              durationSec: intro.durationSec,
              initialOffset: 0,
              startTime: cursor,
              endTime: introEnd
            });
            cursor = introEnd;
          }

          for (const ep of batch) {
            const blockSec = adFree ? ep.durationSec : (ep.blockSec || this._getBlockSec(ep.durationSec, false));
            const adSecNeeded = adFree ? 0 : Math.max(0, blockSec - ep.durationSec);

            if (!adFree && adSecNeeded > 5 && adsPool.length > 0) {
              const numBreaks = adSecNeeded < 120 ? 1 : (blockSec >= 3600 ? 4 : 3);
              const numParts = numBreaks + 1;
              const basePartSec = Math.floor(ep.durationSec / numParts);
              const baseAdSec = Math.floor(adSecNeeded / numBreaks);
              let epOffset = 0;

              for (let p = 0; p < numParts; p++) {
                const isLastPart = p === numParts - 1;
                const partSec = isLastPart ? (ep.durationSec - epOffset) : basePartSec;
                const partEnd = cursor + partSec * 1000;

                rawTimeline.push({
                  itemId: `${key}_${dayOffset}_${ep.epIndex0}_p${p + 1}_${cursor}`,
                  slotKey: key,
                  slotType: type,
                  epIndex0: ep.epIndex0,
                  epNum1Based: ep.epNum1Based,
                  showName: obj.Content || "Show",
                  title: `${ep.title} (Part ${p + 1}/${numParts})`,
                  season: ep.season || "",
                  videoId: ep.videoId || "",
                  stream: ep.stream || "",
                  thumbnail: ep.thumbnail || "",
                  durationSec: partSec,
                  initialOffset: epOffset,
                  startTime: cursor,
                  endTime: partEnd
                });
                cursor = partEnd;
                epOffset += partSec;

                if (!isLastPart) {
                  const thisAdSec = p === numBreaks - 1 ? (adSecNeeded - baseAdSec * (numBreaks - 1)) : baseAdSec;
                  const adEnd = cursor + thisAdSec * 1000;
                  rawTimeline.push(...adDispenser.pack(cursor, adEnd, `${obj.Content || "Show"} • Ad Break ${p + 1}`));
                  cursor = adEnd;
                }
              }
            } else {
              const epEnd = cursor + ep.durationSec * 1000;
              rawTimeline.push({
                itemId: `${key}_${dayOffset}_${ep.epIndex0}_${cursor}`,
                slotKey: key,
                slotType: type,
                epIndex0: ep.epIndex0,
                epNum1Based: ep.epNum1Based,
                showName: obj.Content || "Show",
                title: ep.title,
                season: ep.season || "",
                videoId: ep.videoId || "",
                stream: ep.stream || "",
                thumbnail: ep.thumbnail || "",
                durationSec: ep.durationSec,
                initialOffset: 0,
                startTime: cursor,
                endTime: epEnd
              });
              cursor = epEnd;
            }
          }

          if (!adFree && cursor < slotEndMs - 2000 && adsPool.length > 0) {
            rawTimeline.push(...adDispenser.pack(cursor, slotEndMs, `${obj.Content || "Show"} • Promo & Ads`));
          }
        }
      }

      rawTimeline.sort((a, b) => a.startTime - b.startTime);
      const completed = [];
      for (const item of rawTimeline) {
        if (completed.length > 0 && adsPool.length > 0) {
          const prev = completed[completed.length - 1];
          if (item.startTime - prev.endTime > 3000) {
            completed.push(...adDispenser.pack(prev.endTime, item.startTime, "Promo & Ads"));
          }
        }
        completed.push(item);
      }

      return completed.filter((it) => it.endTime > nowMs && it.startTime < nowMs + 12 * 3600 * 1000);
    }

    async _querySingleProxy(rawBase, videoId) {
      const base = rawBase.replace(/\/+$/, "");
      const host = new URL(base).hostname;
      const fetchJson = async (u) => {
        const c = new AbortController();
        const t = setTimeout(() => c.abort(), 3000);
        try {
          const r = await fetch(u, { signal: c.signal });
          if (!r.ok) throw new Error(r.status);
          return await r.json();
        } finally {
          clearTimeout(t);
        }
      };

      try {
        const d = await fetchJson(`${base}/streams/${encodeURIComponent(videoId)}`);
        if (d?.hls) return { url: d.hls, type: "hls", videoId, source: host };
        if (Array.isArray(d?.videoStreams)) {
          const m = d.videoStreams.filter((s) => s.videoOnly === false && s.url).sort((a, b) => parseInt(b.quality || "0", 10) - parseInt(a.quality || "0", 10));
          if (m.length > 0) return { url: m[0].url, type: "mp4", videoId, source: host };
        }
      } catch (_) {}

      const d = await fetchJson(`${base}/api/v1/videos/${encodeURIComponent(videoId)}`);
      if (d?.hlsUrl) return { url: d.hlsUrl, type: "hls", videoId, source: host };
      if (Array.isArray(d?.formatStreams)) {
        const m = d.formatStreams.filter((s) => s.url && (!s.type || s.type.includes("mp4"))).sort((a, b) => parseInt(b.resolution || "0", 10) - parseInt(a.resolution || "0", 10));
        if (m.length > 0) return { url: m[0].url, type: "mp4", videoId, source: host };
      }
      throw new Error("No stream");
    }
  }

  global.TVDigitalFeed = TVDigitalFeed;
})(window);