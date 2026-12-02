const { Plugin, ItemView, Modal, Notice, requestUrl, setIcon } = require('obsidian');

const VIEW_TYPE = 'movies-series-gallery-view';

// Maps whatever is in a note's Type property to a gallery section.
const TYPE_MAP = {
  movie: 'Movie', movies: 'Movie', film: 'Movie', films: 'Movie',
  series: 'Series', show: 'Series', shows: 'Series', tv: 'Series'
};

// The properties shown under each card, in order. These are read from the
// note's own frontmatter exactly as written; the gallery never edits an
// existing note. The New button is the one agreed exception: it creates
// a brand-new note, it never changes one that already exists.
const PROPS_BY_TYPE = {
  Movie: ['Status', 'Platform', 'Duration', 'Released', 'Creator(s)'],
  Series: ['Status', 'Platform', 'Duration', 'Released', 'Creator(s)']
};

// Folder for notes created by the New button.
const NEW_NOTE_FOLDER = 'Media Log/Movies & Series';

function normalizeType(raw) {
  if (!raw) return null;
  const key = String(raw).trim().toLowerCase();
  return TYPE_MAP[key] || null;
}

function displayValue(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(String).join(', ');
  return String(value);
}

function hueFromString(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) % 360;
  }
  return hash;
}

// ---------- Poster lookup (free sources, no API keys) ----------

function normalizeTitle(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\((\d{4})\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function yearIn(text) {
  const match = String(text || '').match(/\b(18|19|20)\d{2}\b/);
  return match ? parseInt(match[0], 10) : null;
}

function cleanSearchTitle(title) {
  return String(title || '').replace(/\s*\(\d{4}\)\s*/g, ' ').trim();
}

async function fetchJson(url) {
  // Bulk lookups can trip rate limits (HTTP 429) on the poster sources.
  // Retry those, and server errors, with a growing wait instead of
  // giving up on the title.
  const waits = [900, 2200, 4000];
  let lastError = new Error('Request failed');
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    let retryable = false;
    try {
      const response = await requestUrl({ url: url, method: 'GET', throw: false });
      if (response.status === 200) return response.json;
      lastError = new Error('HTTP ' + response.status);
      retryable = response.status === 429 || response.status >= 500;
    } catch (e) {
      lastError = e;
      retryable = true;
    }
    if (!retryable) break;
    if (attempt < waits.length) {
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
  throw lastError;
}

async function findItunesPoster(title, year) {
  const params = 'term=' + encodeURIComponent(title) + '&media=movie&limit=10';
  const data = await fetchJson('https://itunes.apple.com/search?' + params);
  const results = (data && data.results) || [];
  let best = null;
  let bestScore = -1;
  for (const r of results) {
    const name = r.trackName || r.collectionName || '';
    if (!r.artworkUrl100) continue;
    let score = 0;
    if (normalizeTitle(name) === normalizeTitle(title)) score += 2;
    const releaseYear = yearIn(r.releaseDate);
    if (year && releaseYear && releaseYear === year) score += 2;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  if (!best || bestScore <= 0) return '';
  return best.artworkUrl100.replace('100x100bb.jpg', '600x600bb.jpg');
}

async function findTvMazePoster(title, year) {
  const data = await fetchJson('https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(title));
  if (!Array.isArray(data)) return '';
  let best = null;
  let bestScore = -1;
  for (const entry of data) {
    const show = entry.show || {};
    if (!show.image || !(show.image.original || show.image.medium)) continue;
    let score = entry.score || 0;
    if (normalizeTitle(show.name) === normalizeTitle(title)) score += 2;
    const premieredYear = yearIn(show.premiered);
    if (year && premieredYear && premieredYear === year) score += 2;
    if (score > bestScore) { bestScore = score; best = show; }
  }
  if (!best) return '';
  return best.image.original || best.image.medium || '';
}

function stripDisambiguation(text) {
  return String(text || '').replace(/\s*\([^)]*\)\s*$/, '');
}

async function findWikipediaPoster(title, kind, year) {
  const queries = [];
  if (kind === 'Movie') queries.push(title + ' film');
  const colonTitle = title.replace(/ - /g, ': ');
  if (colonTitle !== title) queries.push(colonTitle + (kind === 'Movie' ? ' film' : ''));
  if (kind === 'Movie' && year) queries.push(title + ' ' + year + ' film');
  queries.push(title);

  const wanted = normalizeTitle(title);
  for (const query of queries) {
    let data;
    try {
      data = await fetchJson(
        'https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrlimit=5&prop=info&format=json&gsrsearch=' +
        encodeURIComponent(query)
      );
    } catch (e) {
      continue;
    }
    const pages = (data && data.query && data.query.pages) || {};
    const ordered = Object.values(pages)
      .filter((p) => p && p.title)
      .sort((a, b) => (a.index || 99) - (b.index || 99));
    if (ordered.length === 0) continue;
    let chosen = null;
    for (const page of ordered) {
      if (normalizeTitle(stripDisambiguation(page.title)) === wanted) {
        chosen = page.title;
        break;
      }
    }
    if (!chosen) chosen = ordered[0].title;
    let summary;
    try {
      summary = await fetchJson(
        'https://en.wikipedia.org/api/rest_v1/page/summary/' +
        encodeURIComponent(chosen.replace(/ /g, '_'))
      );
    } catch (e) {
      continue;
    }
    const source =
      (summary && summary.originalimage && summary.originalimage.source) ||
      (summary && summary.thumbnail && summary.thumbnail.source) ||
      '';
    if (source) return source.split('?')[0];
  }
  return '';
}

async function findPosterForItem(item) {
  const title = cleanSearchTitle(item.title);
  const year = yearIn(item.title) || yearIn(displayValue(item.fm.Released));
  const attempts = [];
  if (item.type === 'Series') {
    attempts.push(() => findTvMazePoster(title, year));
    attempts.push(() => findWikipediaPoster(title, 'Series', year));
  } else {
    attempts.push(() => findItunesPoster(title, year));
    attempts.push(() => findWikipediaPoster(title, 'Movie', year));
  }
  for (const attempt of attempts) {
    try {
      const url = await attempt();
      if (url) return url;
    } catch (e) {
      // Source unavailable; fall through to the next one.
    }
  }
  return '';
}

// ---------- Detail lookup (Released / Duration / Creator(s)) ----------
// Fills only properties that are empty on a note, and only after the user
// approves the proposed values in a review list. Nothing already set is
// ever overwritten. Duration formats: movies "X hours Y minutes";
// series "X Seasons, Y Episodes", or just "X Episodes" when a show has a
// single season; Creator(s) is the main creator only, at most two names.

function formatRuntime(ms) {
  const totalMin = Math.round((ms || 0) / 60000);
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  return hours + (hours === 1 ? ' hour ' : ' hours ') + minutes + (minutes === 1 ? ' minute' : ' minutes');
}

function formatSeriesDuration(seasons, episodes) {
  if (seasons > 1) {
    return seasons + ' Seasons, ' + episodes + ' Episodes';
  }
  return episodes + ' Episodes';
}

function capNames(value) {
  const names = String(value || '')
    .replace(/\([^)]*\)/g, '')
    .split(/,| and | & /)
    .map((s) => s.trim())
    .filter(Boolean);
  return names.slice(0, 2).join(', ');
}

async function findMovieDetails(title, year) {
  const params = 'term=' + encodeURIComponent(cleanSearchTitle(title)) + '&media=movie&limit=10';
  let best = null;
  let bestScore = -1;
  try {
    const data = await fetchJson('https://itunes.apple.com/search?' + params);
    for (const r of (data && data.results) || []) {
      const name = r.trackName || r.collectionName || '';
      let score = 0;
      if (normalizeTitle(name) === normalizeTitle(title)) score += 2;
      const releaseYear = yearIn(r.releaseDate);
      if (year && releaseYear && releaseYear === year) score += 2;
      if (r.trackTimeMillis) score += 1;
      if (score > bestScore) { bestScore = score; best = r; }
    }
  } catch (e) {
    best = null;
  }
  if (!best || bestScore <= 0) return null;
  const out = {};
  if (best.releaseDate) out.Released = String(best.releaseDate).slice(0, 10);
  if (best.trackTimeMillis) out.Duration = formatRuntime(best.trackTimeMillis);
  if (best.artistName) out['Creator(s)'] = capNames(best.artistName);
  return out;
}

// Wikipedia infobox values are the reliable source for who directed a
// film or created a show; the article text is too chatty to parse
// ("directed by X in their debut..."). Infobox fields can span lines
// and use Plainlist templates, so the value is cleaned up before use.
async function fetchWikitext(page) {
  const data = await fetchJson(
    'https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=' +
    encodeURIComponent(page) + '&format=json&formatversion=2'
  );
  const p = (data && data.query && data.query.pages && data.query.pages[0]) || {};
  return (p.revisions && p.revisions[0] && p.revisions[0].slots && p.revisions[0].slots.main && p.revisions[0].slots.main.content) || '';
}

function cleanWikiValue(raw) {
  let text = String(raw || '');
  text = text.replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '').replace(/<ref[^>]*\/>/gi, '');
  text = text.replace(/\{\{Plainlist\|/gi, '').replace(/\{\{Ubl\|/gi, '');
  text = text.replace(/\{\{[^}]*\}\}/g, '').replace(/\}\}/g, '');
  text = text.replace(/<br\s*\/?>/gi, ', ');
  text = text.replace(/\n/g, ', ');
  text = text.replace(/\*/g, '');
  text = text.replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, '$2');
  text = text.replace(/\[\[([^\]]+)\]\]/g, '$1');
  text = text.replace(/'''/g, '').replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, '');
  text = text.replace(/\s+/g, ' ').replace(/^[,\s]+/, '').replace(/[,\s]+$/, '').trim();
  return text;
}

async function infoboxRaw(pages, field) {
  for (const page of pages) {
    let text = '';
    try {
      text = await fetchWikitext(page);
    } catch (e) {
      text = '';
    }
    if (!text) continue;
    const m = text.match(
      new RegExp('\\|\\s*' + field + '\\s*=\\s*([\\s\\S]*?)(?=\\n\\s*(\\||\\}\\}))', 'i')
    );
    if (m) {
      const value = cleanWikiValue(m[1]);
      if (value) return value;
    }
  }
  return '';
}

async function infoboxField(pages, field) {
  const value = await infoboxRaw(pages, field);
  return value ? capNames(value) : '';
}

// "128 minutes" or "2 hours 8 minutes" -> minutes.
function parseRuntimeToMinutes(text) {
  const s = String(text || '');
  const hm = s.match(/(\d+)\s*h(?:ou)?r?s?\s*(\d+)?\s*m/i);
  if (hm) return parseInt(hm[1], 10) * 60 + (parseInt(hm[2] || '0', 10) || 0);
  const m = s.match(/(\d+)\s*min/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

async function findWikipediaMovieDetails(title) {
  let summary = null;
  for (const page of [title + ' (film)', title]) {
    try {
      summary = await fetchJson(
        'https://en.wikipedia.org/api/rest_v1/page/summary/' +
        encodeURIComponent(page.replace(/ /g, '_'))
      );
      if (summary && summary.extract) break;
      summary = null;
    } catch (e) {
      summary = null;
    }
  }
  if (!summary || !summary.extract) return null;
  const out = {};
  const year = yearIn(summary.extract);
  if (year) out.Released = String(year);
  const director = await infoboxField([title + ' (film)', title], 'director');
  if (director) out['Creator(s)'] = director;
  const runtime = await infoboxRaw([title + ' (film)', title], 'runtime');
  if (runtime) {
    const minutes = parseRuntimeToMinutes(runtime);
    if (minutes) out.Duration = formatRuntime(minutes * 60000);
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function findWikipediaCreator(title) {
  // TVmaze does not list who created a show, so read it from Wikipedia.
  // Manga and anime pages use "author" instead of "creator".
  const fromInfobox = await infoboxField(
    [title + ' (TV series)', title], 'creator'
  ) || await infoboxField([title + ' (TV series)', title], 'author');
  if (fromInfobox) return fromInfobox;
  for (const page of [title + ' (TV series)', title]) {
    let summary = null;
    try {
      summary = await fetchJson(
        'https://en.wikipedia.org/api/rest_v1/page/summary/' +
        encodeURIComponent(page.replace(/ /g, '_'))
      );
    } catch (e) {
      summary = null;
    }
    if (summary && summary.extract) {
      const created = summary.extract.match(/created by ([^.]+)/i);
      if (created) {
        return capNames(created[1].split(/\s+(for|in|who|which)\s+/i)[0]);
      }
      return '';
    }
  }
  return '';
}

async function findSeriesDetails(title, year) {
  let show = null;
  let bestScore = -1;
  try {
    const data = await fetchJson(
      'https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(cleanSearchTitle(title))
    );
    for (const entry of (data || [])) {
      const s = entry.show || {};
      let score = entry.score || 0;
      if (normalizeTitle(s.name) === normalizeTitle(title)) score += 2;
      const premieredYear = yearIn(s.premiered);
      if (year && premieredYear && premieredYear === year) score += 2;
      if (score > bestScore) { bestScore = score; show = s; }
    }
  } catch (e) {
    show = null;
  }
  if (!show) return null;
  const out = {};
  if (show.premiered) out.Released = show.premiered;
  try {
    const episodes = await fetchJson('https://api.tvmaze.com/shows/' + show.id + '/episodes');
    if (Array.isArray(episodes) && episodes.length > 0) {
      // Season 0 holds specials on TVmaze; it does not count as a season.
      const seasons = new Set(
        episodes.map((ep) => ep.season).filter((n) => n && n > 0)
      ).size;
      out.Duration = formatSeriesDuration(seasons, episodes.length);
    }
  } catch (e) {
    // Episode counts are a bonus; the premiere date still stands.
  }
  const creator = await findWikipediaCreator(title);
  if (creator) out['Creator(s)'] = creator;
  return out;
}

// ---------- Local poster files ----------
// Posters are downloaded into a folder inside this plugin's own folder,
// one file per title, so the gallery works offline. The plugin's data
// file then stores the local path instead of the web address. Because
// the files live under .obsidian, they never show in the file explorer;
// the gallery is the only place they are visible.

// The folder name must match this plugin's folder name.
function getPosterFolder(app) {
  return app.vault.configDir + '/plugins/movies-series-gallery/posters';
}

async function downloadPosterFile(plugin, item, url) {
  const waits = [1000];
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    try {
      const response = await requestUrl({ url: url, method: 'GET', throw: false });
      if (response.status === 200 && response.arrayBuffer) {
        const headers = response.headers || {};
        const ct = headers['content-type'] || headers['Content-Type'] || '';
        let ext = '.jpg';
        if (ct.includes('png')) ext = '.png';
        else if (ct.includes('webp')) ext = '.webp';
        else if (ct.includes('gif')) ext = '.gif';
        else {
          const m = url.split('?')[0].match(/\.(png|webp|gif|jpe?g)$/i);
          if (m) ext = '.' + m[1].toLowerCase().replace('jpeg', 'jpg');
        }
        const posterFolder = getPosterFolder(plugin.app);
        if (!(await plugin.app.vault.adapter.exists(posterFolder))) {
          await plugin.app.vault.createFolder(posterFolder);
        }
        const base = item.title.replace(/[\\/:*?"<>|]/g, '').trim() || 'poster';
        let path = posterFolder + '/' + base + ext;
        const takenByOther = Object.keys(plugin.posters).some(
          (p) => plugin.posters[p] === path && p !== item.file.path
        );
        if (takenByOther) {
          let hash = 0;
          const s = item.file.path;
          for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) % 9973;
          path = posterFolder + '/' + base + ' ' + hash + ext;
        }
        await plugin.app.vault.adapter.writeBinary(path, response.arrayBuffer);
        return path;
      }
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable) return '';
    } catch (e) {
      // Fall through to the retry below.
    }
    if (attempt < waits.length) {
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
  return '';
}

// ---------- Pretty Properties colors ----------
// Pretty Properties stores the colors a user picks for property values in
// its own settings file. The gallery reads that file (read-only) and paints
// Status values with the same colors. It never writes to that file.

const PP_THEME_COLORS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink'];

function ppKeyForms(value) {
  const raw = String(value || '');
  const lower = raw.toLowerCase();
  const dashed = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return [raw, lower, dashed];
}

function ppColorToCss(color, isBackground) {
  if (!color || color === 'default') return '';
  if (color === 'none') return isBackground ? 'transparent' : '';
  if (typeof color === 'string' && PP_THEME_COLORS.includes(color)) {
    return isBackground
      ? 'rgba(var(--color-' + color + '-rgb), 0.2)'
      : 'rgb(var(--color-' + color + '-rgb))';
  }
  if (typeof color === 'object' && typeof color.h === 'number') {
    if (isBackground) {
      return 'hsla(' + color.h + ', ' + color.s + '%, ' + color.l + '%, 0.28)';
    }
    return 'hsl(' + color.h + ', ' + color.s + '%, ' + color.l + '%)';
  }
  return '';
}

function ppPillStyle(setting) {
  if (!setting) return null;
  const style = {};
  const bg = ppColorToCss(setting.pillColor, true);
  if (bg) style.background = bg;
  let text = ppColorToCss(setting.textColor, false);
  if (!text && setting.pillColor && setting.pillColor !== 'none' && setting.pillColor !== 'default') {
    // Only a background color was picked: reuse it for the text, the way
    // the tinted pills look in his Bases.
    if (typeof setting.pillColor === 'string' && PP_THEME_COLORS.includes(setting.pillColor)) {
      text = 'rgb(var(--color-' + setting.pillColor + '-rgb))';
    } else if (typeof setting.pillColor === 'object' && typeof setting.pillColor.h === 'number') {
      const c = setting.pillColor;
      const l = c.l >= 55 ? Math.max(18, c.l - 28) : Math.min(82, c.l + 28);
      text = 'hsl(' + c.h + ', ' + c.s + '%, ' + l + '%)';
    }
  }
  if (text) style.color = text;
  if (!style.background && !style.color) return null;
  return style;
}

class PosterModal extends Modal {
  constructor(app, title, currentUrl, onSubmit) {
    super(app);
    this.noteTitle = title;
    this.currentUrl = currentUrl || '';
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: 'Poster for ' + this.noteTitle });
    contentEl.createEl('p', {
      text: 'Paste an image link. The image is saved with the plugin so it also works offline and stays out of your file list. Your note is not changed.',
      cls: 'mg-modal-note'
    });
    const input = contentEl.createEl('input', {
      type: 'text',
      placeholder: 'https://...',
      cls: 'mg-modal-input'
    });
    input.value = this.currentUrl;
    const row = contentEl.createDiv({ cls: 'mg-modal-row' });
    const saveBtn = row.createEl('button', { text: 'Save poster', cls: 'mod-cta' });
    saveBtn.addEventListener('click', () => {
      this.onSubmit(input.value.trim());
      this.close();
    });
    if (this.currentUrl) {
      const removeBtn = row.createEl('button', { text: 'Remove poster' });
      removeBtn.addEventListener('click', () => {
        this.onSubmit('');
        this.close();
      });
    }
    input.focus();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class MediaGalleryView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.tab = 'All';
    this.query = '';
    this.status = 'All';
    this.sort = 'title';
    this.refreshTimer = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Movies & Series Gallery'; }
  getIcon() { return 'film'; }

  async onOpen() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass('mg-container');

    this.toolbarEl = container.createDiv({ cls: 'mg-toolbar' });
    this.tabsEl = this.toolbarEl.createDiv({ cls: 'mg-tabs' });
    const controls = this.toolbarEl.createDiv({ cls: 'mg-controls' });

    this.searchEl = controls.createEl('input', {
      type: 'search',
      placeholder: 'Search titles...',
      cls: 'mg-search'
    });
    this.searchEl.addEventListener('input', () => {
      this.query = this.searchEl.value.trim().toLowerCase();
      this.renderGrid();
    });

    this.statusEl = controls.createEl('select', { cls: 'mg-select' });
    this.statusEl.addEventListener('change', () => {
      this.status = this.statusEl.value;
      this.renderGrid();
    });

    this.sortEl = controls.createEl('select', { cls: 'mg-select' });
    this.sortEl.createEl('option', { text: 'Sort: Title A-Z', value: 'title' });
    this.sortEl.createEl('option', { text: 'Sort: Newest release', value: 'released' });
    this.sortEl.createEl('option', { text: 'Sort: Status', value: 'status' });
    this.sortEl.addEventListener('change', () => {
      this.sort = this.sortEl.value;
      this.renderGrid();
    });

    this.newBtn = controls.createEl('button', {
      text: '+ New',
      cls: 'mg-tab mg-new-btn'
    });
    this.newBtn.addEventListener('click', () => this.createNewItem());

    this.autofillBtn = controls.createEl('button', {
      text: 'Auto-fill posters',
      cls: 'mg-tab'
    });
    this.autofillBtn.addEventListener('click', () => this.autofillPosters());

    this.downloadBtn = controls.createEl('button', {
      text: 'Download posters',
      cls: 'mg-tab'
    });
    this.downloadBtn.addEventListener('click', () => this.downloadPosters());

    this.fillBtn = controls.createEl('button', {
      text: 'Fill missing details',
      cls: 'mg-tab'
    });
    this.fillBtn.addEventListener('click', () => this.fillMissingDetails());

    this.countEl = container.createDiv({ cls: 'mg-count' });
    this.gridEl = container.createDiv({ cls: 'mg-grid' });

    this.registerEvent(this.app.metadataCache.on('changed', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('create', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('delete', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('rename', () => this.scheduleRefresh()));

    this.render();
  }

  async onClose() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
  }

  scheduleRefresh() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.render(), 300);
  }

  collectItems() {
    const items = [];
    const files = this.app.vault.getMarkdownFiles();
    for (const file of files) {
      const cache = this.app.metadataCache.getFileCache(file);
      const fm = cache && cache.frontmatter ? cache.frontmatter : null;
      if (!fm) continue;
      const type = normalizeType(fm.Type);
      if (!type) continue;
      items.push({ file: file, title: file.basename, type: type, fm: fm });
    }
    return items;
  }

  render() {
    this.allItems = this.collectItems();
    this.renderTabs();
    this.renderStatusOptions();
    this.renderGrid();
    this.plugin.loadPrettyColors().then((changed) => {
      if (changed) this.renderGrid();
    });
  }

  renderTabs() {
    this.tabsEl.empty();
    const counts = { All: this.allItems.length, Movie: 0, Series: 0 };
    for (const item of this.allItems) counts[item.type]++;
    const tabs = [
      ['All', 'All'],
      ['Movie', 'Movies'],
      ['Series', 'Series']
    ];
    for (const [key, label] of tabs) {
      const btn = this.tabsEl.createEl('button', {
        text: label + ' (' + counts[key] + ')',
        cls: 'mg-tab' + (this.tab === key ? ' mg-tab-active' : '')
      });
      btn.addEventListener('click', () => {
        this.tab = key;
        this.status = 'All';
        this.renderTabs();
        this.renderStatusOptions();
        this.renderGrid();
      });
    }
  }

  itemsForTab() {
    if (this.tab === 'All') return this.allItems;
    return this.allItems.filter((item) => item.type === this.tab);
  }

  renderStatusOptions() {
    const statuses = new Set();
    for (const item of this.itemsForTab()) {
      const value = displayValue(item.fm.Status);
      if (value) statuses.add(value);
    }
    const sorted = Array.from(statuses).sort();
    this.statusEl.empty();
    this.statusEl.createEl('option', { text: 'All statuses', value: 'All' });
    for (const s of sorted) {
      this.statusEl.createEl('option', { text: s, value: s });
    }
    if (this.status !== 'All' && !statuses.has(this.status)) this.status = 'All';
    this.statusEl.value = this.status;
  }

  filteredItems() {
    let items = this.itemsForTab();
    if (this.status !== 'All') {
      items = items.filter((item) => displayValue(item.fm.Status) === this.status);
    }
    if (this.query) {
      items = items.filter((item) => item.title.toLowerCase().includes(this.query));
    }
    if (this.sort === 'released') {
      items = items.slice().sort((a, b) => {
        const da = Date.parse(displayValue(a.fm.Released)) || 0;
        const db = Date.parse(displayValue(b.fm.Released)) || 0;
        return db - da;
      });
    } else if (this.sort === 'status') {
      const rank = (item) => {
        const s = displayValue(item.fm.Status).trim().toLowerCase();
        if (s === 'not started') return 0;
        if (s === 'in progress') return 1;
        if (s === 'completed') return 3;
        return 2;
      };
      items = items.slice().sort((a, b) => {
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff;
        return a.title.localeCompare(b.title);
      });
    } else {
      items = items.slice().sort((a, b) => a.title.localeCompare(b.title));
    }
    return items;
  }

  renderGrid() {
    if (!this.gridEl) return;
    const items = this.filteredItems();
    this.countEl.setText(items.length + (items.length === 1 ? ' title' : ' titles'));
    this.gridEl.empty();
    if (items.length === 0) {
      this.gridEl.createDiv({
        text: 'Nothing here yet. Notes with a Type of Movie or Series will show up automatically.',
        cls: 'mg-empty'
      });
      return;
    }
    for (const item of items) {
      this.gridEl.appendChild(this.buildCard(item));
    }
  }

  async createNewItem() {
    const defaultType = this.tab === 'Movie' || this.tab === 'Series' ? this.tab : 'Movie';
    new NewItemModal(this.app, defaultType, async (title, type, status, platform) => {
      const clean = String(title || '').trim().replace(/[\\/:*?"<>|]/g, '').replace(/[. ]+$/, '').trim();
      if (!clean) {
        new Notice('Give the new title a name first.');
        return;
      }
      const safeStatus = ['Not Started', 'In Progress', 'Completed'].includes(status) ? status : 'Not Started';
      const safePlatform = String(platform || '').trim().replace(/"/g, "'").replace(/\n/g, ' ');
      try {
        if (!this.app.vault.getAbstractFileByPath(NEW_NOTE_FOLDER)) {
          await this.app.vault.createFolder(NEW_NOTE_FOLDER);
        }
        let path = NEW_NOTE_FOLDER + '/' + clean + '.md';
        let n = 2;
        while (this.app.vault.getAbstractFileByPath(path)) {
          path = NEW_NOTE_FOLDER + '/' + clean + ' ' + n + '.md';
          n++;
        }
        const frontmatter = '---\nType: "' + type + '"\nStatus: "' + safeStatus + '"\nPlatform: "' + safePlatform + '"\nDuration: ""\nReleased: ""\nCreator(s): ""\n---\n';
        const file = await this.app.vault.create(path, frontmatter);
        new Notice('Created ' + file.basename + '.');
        this.app.workspace.getLeaf('tab').openFile(file);
        this.render();
      } catch (e) {
        new Notice('Could not create that note: ' + (e && e.message ? e.message : e));
      }
    }).open();
  }

  async autofillPosters() {
    const missing = this.itemsForTab().filter(
      (item) => !this.plugin.getPoster(item.file.path)
    );
    if (missing.length === 0) {
      new Notice('Every card in this view already has a poster.');
      return;
    }
    this.autofillBtn.disabled = true;
    const originalLabel = this.autofillBtn.textContent;
    this.autofillBtn.textContent = 'Filling posters...';
    const updates = {};
    let found = 0;
    for (let i = 0; i < missing.length; i++) {
      const item = missing[i];
      this.countEl.setText(
        'Auto-filling posters... ' + (i + 1) + ' of ' + missing.length +
        ' (' + found + ' found)'
      );
      const url = await findPosterForItem(item);
      if (url) {
        updates[item.file.path] = await this.plugin.localizePoster(item, url);
        found++;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (Object.keys(updates).length > 0) {
      await this.plugin.setPosters(updates);
    }
    this.autofillBtn.disabled = false;
    this.autofillBtn.textContent = originalLabel;
    new Notice(
      'Posters filled: ' + found + '. Not found: ' + (missing.length - found) +
      '. Those keep their title cards.'
    );
    this.render();
  }

  async downloadPosters() {
    const targets = this.allItems.filter((item) => {
      const stored = this.plugin.getPoster(item.file.path);
      return stored && stored.startsWith('http');
    });
    if (targets.length === 0) {
      new Notice('All your posters are already saved in the vault.');
      return;
    }
    this.downloadBtn.disabled = true;
    const originalLabel = this.downloadBtn.textContent;
    this.downloadBtn.textContent = 'Downloading...';
    const updates = {};
    let saved = 0;
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      this.countEl.setText(
        'Downloading posters... ' + (i + 1) + ' of ' + targets.length +
        ' (' + saved + ' saved)'
      );
      const local = await downloadPosterFile(
        this.plugin, item, this.plugin.getPoster(item.file.path)
      );
      if (local) {
        updates[item.file.path] = local;
        saved++;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (Object.keys(updates).length > 0) {
      await this.plugin.setPosters(updates);
    }
    this.downloadBtn.disabled = false;
    this.downloadBtn.textContent = originalLabel;
    new Notice(
      'Posters saved to the vault: ' + saved + '. Still online only: ' +
      (targets.length - saved) + '.'
    );
    this.render();
  }

  async fillMissingDetails() {
    const fields = ['Released', 'Duration', 'Creator(s)'];
    const targets = this.itemsForTab().filter((item) => {
      return fields.some((f) => !displayValue(item.fm[f]).trim());
    });
    if (targets.length === 0) {
      new Notice('No missing details in this view.');
      return;
    }
    this.fillBtn.disabled = true;
    const originalLabel = this.fillBtn.textContent;
    this.fillBtn.textContent = 'Looking up details...';
    const proposals = [];
    let notFound = 0;
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      this.countEl.setText(
        'Looking up details... ' + (i + 1) + ' of ' + targets.length
      );
      const year = yearIn(displayValue(item.fm.Released)) || null;
      let found = null;
      try {
        if (item.type === 'Movie') {
          // Merge the two movie sources instead of either/or: iTunes
          // knows the exact runtime, Wikipedia knows the director and
          // the year, and either one can be missing on its own.
          found = await findMovieDetails(item.title, year);
          const wiki = await findWikipediaMovieDetails(item.title);
          if (wiki) {
            if (!found) found = {};
            for (const f of fields) {
              if (!found[f] && wiki[f]) found[f] = wiki[f];
            }
          }
        } else {
          found = await findSeriesDetails(item.title, year);
        }
      } catch (e) {
        found = null;
      }
      const wanted = {};
      if (found) {
        for (const f of fields) {
          if (!displayValue(item.fm[f]).trim() && found[f]) wanted[f] = found[f];
        }
      }
      if (Object.keys(wanted).length > 0) {
        proposals.push({ file: item.file, title: item.title, fields: wanted });
      } else {
        notFound++;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    this.fillBtn.disabled = false;
    this.fillBtn.textContent = originalLabel;
    if (proposals.length === 0) {
      new Notice(
        'Nothing found to fill. ' + notFound + ' title(s) had no missing details found online.'
      );
      this.render();
      return;
    }
    new FillDetailsModal(this.app, proposals, async (selected) => {
      let written = 0;
      for (const p of proposals) {
        const apply = {};
        for (const [field, value] of Object.entries(p.fields)) {
          if (selected.has(p.file.path + '|' + field)) apply[field] = value;
        }
        if (Object.keys(apply).length === 0) continue;
        await this.app.fileManager.processFrontMatter(p.file, (fm) => {
          for (const [field, value] of Object.entries(apply)) fm[field] = value;
        });
        written++;
      }
      new Notice('Details written to ' + written + ' note(s).');
      this.render();
    }).open();
    this.render();
  }

  buildCard(item) {
    const card = document.createElement('div');
    card.className = 'mg-card';

    const posterWrap = document.createElement('div');
    posterWrap.className = 'mg-poster';
    const posterUrl = this.plugin.getPoster(item.file.path);
    let posterSrc = '';
    if (posterUrl) {
      if (posterUrl.startsWith('http')) {
        posterSrc = posterUrl;
      } else {
        // Posters live under .obsidian, which Obsidian's vault index
        // does not track, so resolve them by path on the adapter
        // instead of by file in the index.
        posterSrc = this.app.vault.adapter.getResourcePath(posterUrl);
      }
    }
    if (posterSrc) {
      const img = document.createElement('img');
      img.src = posterSrc;
      img.alt = item.title;
      img.loading = 'lazy';
      // If the app refuses to serve a file from under .obsidian, load
      // the bytes directly and show them from a blob URL instead.
      let retried = false;
      img.addEventListener('error', async () => {
        if (retried || posterUrl.startsWith('http')) return;
        retried = true;
        try {
          const buf = await this.app.vault.adapter.readBinary(posterUrl);
          const ext = posterUrl.split('.').pop().toLowerCase();
          const type = ext === 'png' ? 'image/png'
            : ext === 'webp' ? 'image/webp'
            : ext === 'gif' ? 'image/gif' : 'image/jpeg';
          img.src = URL.createObjectURL(new Blob([buf], { type }));
        } catch (e) {
          // Leave the image as-is; the card still shows its title.
        }
      });
      posterWrap.appendChild(img);
    } else {
      const hue = hueFromString(item.title);
      const fallback = document.createElement('div');
      fallback.className = 'mg-poster-fallback';
      fallback.style.background =
        'linear-gradient(160deg, hsl(' + hue + ', 42%, 34%), hsl(' + ((hue + 40) % 360) + ', 45%, 20%))';
      const ft = document.createElement('div');
      ft.className = 'mg-poster-fallback-title';
      ft.textContent = item.title;
      fallback.appendChild(ft);
      posterWrap.appendChild(fallback);
    }

    const badge = document.createElement('div');
    badge.className = 'mg-badge';
    badge.textContent = item.type;
    posterWrap.appendChild(badge);

    const posterBtn = document.createElement('button');
    posterBtn.className = 'mg-poster-btn';
    if (posterUrl) {
      posterBtn.addClass('mg-icon-btn');
      setIcon(posterBtn, 'pencil');
      posterBtn.setAttribute('aria-label', 'Change poster');
      posterBtn.setAttribute('title', 'Change poster');
      posterBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        new PosterModal(this.app, item.title, posterUrl, async (url) => {
          const stored = url ? await this.plugin.localizePoster(item, url) : '';
          await this.plugin.setPoster(item.file.path, stored);
          this.renderGrid();
        }).open();
      });
    } else {
      posterBtn.textContent = 'Get poster';
      posterBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        posterBtn.disabled = true;
        posterBtn.textContent = 'Finding...';
        const url = await findPosterForItem(item);
        if (url) {
          const stored = await this.plugin.localizePoster(item, url);
          await this.plugin.setPoster(item.file.path, stored);
          new Notice('Poster added for ' + item.title + '.');
          this.renderGrid();
        } else {
          new Notice('No poster found for ' + item.title + '. Paste a link instead.');
          new PosterModal(this.app, item.title, '', async (manualUrl) => {
            const stored = manualUrl
              ? await this.plugin.localizePoster(item, manualUrl)
              : '';
            await this.plugin.setPoster(item.file.path, stored);
            this.renderGrid();
          }).open();
          posterBtn.disabled = false;
          posterBtn.textContent = 'Get poster';
        }
      });
    }
    posterWrap.appendChild(posterBtn);
    card.appendChild(posterWrap);

    const body = document.createElement('div');
    body.className = 'mg-card-body';
    const title = document.createElement('div');
    title.className = 'mg-card-title';
    title.textContent = item.title;
    body.appendChild(title);

    const propNames = PROPS_BY_TYPE[item.type] || [];
    for (const name of propNames) {
      let value = displayValue(item.fm[name]);
      if (!value && name === 'Creator(s)') {
        // Fall back to the plain Creator spelling if a note uses it.
        value = displayValue(item.fm['Creator']);
      }
      if (!value) continue;
      const row = document.createElement('div');
      row.className = 'mg-prop';
      const label = document.createElement('span');
      label.className = 'mg-prop-label';
      label.textContent = name;
      const val = document.createElement('span');
      val.className = 'mg-prop-value';
      val.textContent = value;
      const style = ppPillStyle(this.plugin.getPrettyColorSetting(name, value));
      if (style) {
        val.classList.add('mg-status-pill');
        if (style.background) val.style.background = style.background;
        if (style.color) val.style.color = style.color;
      }
      row.appendChild(label);
      row.appendChild(val);
      body.appendChild(row);
    }
    card.appendChild(body);

    card.addEventListener('click', () => {
      this.app.workspace.getLeaf('tab').openFile(item.file);
    });

    return card;
  }
}

// Ask for a title, a type, a status, and a platform, then hand them
// back to createNewItem. The type defaults to the tab the gallery is
// on, so on the Movies tab it is Movie and on the Series tab it is
// Series. Released, Duration, and Creator(s) stay out on purpose:
// Fill missing details finds those.
class NewItemModal extends Modal {
  constructor(app, defaultType, onCreate) {
    super(app);
    this.defaultType = defaultType;
    this.onCreate = onCreate;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'New movie or series' });
    const titleInput = contentEl.createEl('input', {
      type: 'text',
      placeholder: 'Title',
      cls: 'mg-modal-input'
    });
    const typeSelect = contentEl.createEl('select', { cls: 'mg-modal-input' });
    for (const t of ['Movie', 'Series']) {
      const opt = typeSelect.createEl('option', { text: t, value: t });
      if (t === this.defaultType) opt.selected = true;
    }
    const statusSelect = contentEl.createEl('select', { cls: 'mg-modal-input' });
    for (const s of ['Not Started', 'In Progress', 'Completed']) {
      const opt = statusSelect.createEl('option', { text: s, value: s });
      if (s === 'Not Started') opt.selected = true;
    }
    const platformInput = contentEl.createEl('input', {
      type: 'text',
      placeholder: 'Platform',
      cls: 'mg-modal-input'
    });
    const submit = () => {
      const title = titleInput.value;
      const type = typeSelect.value;
      const status = statusSelect.value;
      const platform = platformInput.value;
      this.close();
      this.onCreate(title, type, status, platform);
    };
    titleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
    });
    platformInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
    });
    const btnRow = contentEl.createDiv({ cls: 'mg-review-actions' });
    const createBtn = btnRow.createEl('button', {
      text: 'Create note',
      cls: 'mod-cta'
    });
    createBtn.addEventListener('click', submit);
    const cancelBtn = btnRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this.close());
    titleInput.focus();
  }

  onClose() {
    this.contentEl.empty();
  }
}

// Review list shown before any detail is written. Every proposed value
// starts checked; uncheck anything to skip it. Only the checked values
// are written, and only into properties that are empty on the note.
class FillDetailsModal extends Modal {
  constructor(app, proposals, onApply) {
    super(app);
    this.proposals = proposals;
    this.onApply = onApply;
    this.selected = new Set();
    for (const p of proposals) {
      for (const field of Object.keys(p.fields)) {
        this.selected.add(p.file.path + '|' + field);
      }
    }
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Fill missing details' });
    contentEl.createEl('p', {
      text: 'These values were found online. Only the checked items are written, and only into properties that are empty. Nothing you already have is changed.',
      cls: 'mg-modal-note'
    });
    for (const p of this.proposals) {
      contentEl.createEl('h3', { text: p.title });
      for (const [field, value] of Object.entries(p.fields)) {
        const key = p.file.path + '|' + field;
        const label = contentEl.createEl('label', { cls: 'mg-review-row' });
        const box = label.createEl('input', { type: 'checkbox' });
        box.checked = true;
        box.addEventListener('change', () => {
          if (box.checked) this.selected.add(key);
          else this.selected.delete(key);
        });
        label.createSpan({ text: field + ': ' + value });
      }
    }
    const btnRow = contentEl.createDiv({ cls: 'mg-review-actions' });
    const applyBtn = btnRow.createEl('button', {
      text: 'Apply selected',
      cls: 'mod-cta'
    });
    applyBtn.addEventListener('click', () => {
      this.close();
      this.onApply(this.selected);
    });
    const cancelBtn = btnRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this.close());
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = class MediaGalleryPlugin extends Plugin {
  async onload() {
    const data = (await this.loadData()) || {};
    this.posters = data.posters || {};
    await this.healPosterPaths();

    // Keep poster assignments attached when a note is moved or renamed,
    // including when its whole folder is renamed (Obsidian fires a
    // rename event for every file inside the folder).
    this.registerEvent(
      this.app.vault.on('rename', async (file, oldPath) => {
        if (this.posters[oldPath]) {
          this.posters[file.path] = this.posters[oldPath];
          delete this.posters[oldPath];
          await this.saveData({ posters: this.posters });
        }
      })
    );
    this.ppData = {};
    this.ppSerialized = '';
    this.ppLoadedAt = 0;
    await this.loadPrettyColors();

    this.registerView(VIEW_TYPE, (leaf) => new MediaGalleryView(leaf, this));

    this.addRibbonIcon('film', 'Movies & Series Gallery', () => this.activateView());

    this.addCommand({
      id: 'open-movies-series-gallery',
      name: 'Open movies & series gallery',
      callback: () => this.activateView()
    });
  }

  onunload() {}

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  // Poster assignments are keyed by note path. If notes were moved or a
  // folder was renamed while the plugin was off or on an older version,
  // re-key any poster whose saved path no longer exists to the note with
  // the same file name, when exactly one such note exists.
  async healPosterPaths() {
    const byBasename = new Map();
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!byBasename.has(file.basename)) byBasename.set(file.basename, []);
      byBasename.get(file.basename).push(file);
    }
    let changed = false;
    for (const key of Object.keys(this.posters)) {
      if (this.app.vault.getAbstractFileByPath(key)) continue;
      const base = key.split('/').pop().replace(/\.md$/, '');
      const matches = byBasename.get(base) || [];
      if (matches.length === 1) {
        this.posters[matches[0].path] = this.posters[key];
        delete this.posters[key];
        changed = true;
      }
    }
    // Posters used to live in Media Log/Posters. They now live inside
    // this plugin's own folder. Move each saved poster file there on
    // first load and point the entry at its new home. If a move fails,
    // the old path is left alone and the poster keeps working from it.
    const posterFolder = getPosterFolder(this.app);
    for (const key of Object.keys(this.posters)) {
      const value = this.posters[key];
      if (!value || value.startsWith('http')) continue;
      if (value.startsWith(posterFolder + '/')) continue;
      if (!this.app.vault.getAbstractFileByPath(value)) continue;
      const name = value.split('/').pop();
      const target = posterFolder + '/' + name;
      if (await this.app.vault.adapter.exists(target)) continue;
      if (!(await this.app.vault.adapter.exists(posterFolder))) {
        await this.app.vault.createFolder(posterFolder);
      }
      try {
        await this.app.vault.adapter.rename(value, target);
        this.posters[key] = target;
        changed = true;
      } catch (e) {
        // Leave the old path in place; the poster still loads from it.
      }
    }
    if (changed) await this.saveData({ posters: this.posters });
  }

  getPoster(path) {
    return this.posters[path] || '';
  }

  async loadPrettyColors() {
    const now = Date.now();
    if (now - (this.ppLoadedAt || 0) < 5000) return false;
    this.ppLoadedAt = now;
    const path = this.app.vault.configDir + '/plugins/pretty-properties/data.json';
    let parsed = null;
    try {
      if (await this.app.vault.adapter.exists(path)) {
        parsed = JSON.parse(await this.app.vault.adapter.read(path));
      }
    } catch (e) {
      parsed = null;
    }
    const serialized = JSON.stringify(parsed || {});
    const changed = serialized !== this.ppSerialized;
    this.ppSerialized = serialized;
    this.ppData = parsed || {};
    return changed;
  }

  getPrettyColorSetting(propertyName, value) {
    if (!this.ppData) return null;
    // Current Pretty Properties versions store colors under propertyColors,
    // grouped by property name and then by the exact value.
    const byProperty = this.ppData.propertyColors;
    if (byProperty && typeof byProperty === 'object') {
      const forProperty = byProperty[propertyName];
      if (forProperty && typeof forProperty === 'object') {
        for (const key of ppKeyForms(value)) {
          if (forProperty[key]) return forProperty[key];
        }
      }
    }
    // Older versions used flat lists keyed by value alone.
    const lists = ['propertyPillColors', 'propertyLongtextColors'];
    for (const listName of lists) {
      const list = this.ppData[listName];
      if (!list || typeof list !== 'object') continue;
      for (const key of ppKeyForms(value)) {
        if (list[key]) return list[key];
      }
    }
    return null;
  }

  async localizePoster(item, url) {
    if (!url || !url.startsWith('http')) return url;
    const local = await downloadPosterFile(this, item, url);
    return local || url;
  }

  async setPoster(path, url) {
    const old = this.posters[path];
    if (url) {
      this.posters[path] = url;
    } else {
      delete this.posters[path];
    }
    await this.saveData({ posters: this.posters });
    // If the old poster was a downloaded file and it was replaced or
    // removed, delete the old file so no orphans pile up in the folder.
    if (old && !old.startsWith('http') && old !== url) {
      try {
        await this.app.vault.adapter.remove(old);
      } catch (e) {
        // File already gone; nothing to clean up.
      }
    }
  }

  async setPosters(map) {
    for (const path of Object.keys(map)) {
      this.posters[path] = map[path];
    }
    await this.saveData({ posters: this.posters });
  }
};
