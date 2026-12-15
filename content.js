/**
 * Yandex Music Downloader — Content Script (Manifest V3)
 * Handles DOM injection, metadata resolution, ID3 tagging, and Fluent UI feedback.
 */

const SALT = 'XGRlBW9FXlekgbPrRHuSiA';

const fileInfoCache = {};
/* Последние треки, для которых плеер запрашивал поток (get-file-info).
 * Нужен как fallback для «Моей волны»: бар может показывать «трек (slowed)»,
 * тогда как API-название короче — по самому свежему file-info вычислим id. */
const recentFileInfoTracks = [];

document.addEventListener('ym-ext-file-info', (event) => {
    const detail = event && event.detail;
    if (!detail || !detail.trackId || !detail.info) return;
    const trackId = String(detail.trackId);
    fileInfoCache[trackId] = {
        info: detail.info,
        ts: Date.now()
    };
    const existing = recentFileInfoTracks.findIndex((x) => x.trackId === trackId);
    if (existing !== -1) recentFileInfoTracks.splice(existing, 1);
    recentFileInfoTracks.unshift({ trackId, ts: Date.now() });
    if (recentFileInfoTracks.length > 12) recentFileInfoTracks.length = 12;
});

// OAuth token captured by inject.js (MAIN world) from real page requests
document.addEventListener('ym-ext-token', (event) => {
    const detail = event && event.detail;
    if (!detail || !detail.token) return;
    try {
        chrome.storage.local.set({
            ymToken: detail.token,
            ymTokenAt: Date.now()
        });
    } catch (_) {}
});

/* Индекс треков из API-ответов (для поверхностей без ссылок: «Моя волна») */
const trackMetaByTitle = new Map();
const trackMetaById = new Map();
const recentMetas = [];
const negativeLabelCache = new Set();

/**
 * Диагностика: включить в консоли страницы —
 *   localStorage.setItem('ym-dl-debug', '1')  (выключить: removeItem)
 */
function ymDebugLog(...args) {
    try {
        if (window.localStorage.getItem('ym-dl-debug') === '1') console.log('[YM-DL]', ...args);
    } catch (_) {}
}

function normalizeTitle(t) {
    return String(t || '')
        .toLowerCase()
        .replace(/[\s\u00a0]+/g, ' ')
        .replace(/[^\p{L}\p{N} ]/gu, '')
        .trim();
}

document.addEventListener('ym-ext-track-meta', (event) => {
    const meta = event && event.detail;
    if (!meta || !meta.title || !meta.trackId) return;
    const key = normalizeTitle(meta.title);
    if (key && !trackMetaByTitle.has(key)) {
        trackMetaByTitle.set(key, meta);
        negativeLabelCache.clear();
    }
    if (meta.albumId) {
        trackMetaById.set(String(meta.trackId), meta);
    }
    // порядок важен для fallback-поиска по свежим трекам (vibe-бар)
    const recentIdx = recentMetas.findIndex((x) => String(x.trackId) === String(meta.trackId));
    if (recentIdx !== -1) recentMetas.splice(recentIdx, 1);
    recentMetas.unshift(meta);
    if (recentMetas.length > 20) recentMetas.length = 20;

    ymDebugLog('track-meta:', meta.title, 'id=' + meta.trackId, 'album=' + meta.albumId, '| index=' + trackMetaByTitle.size);
});

async function getYmToken() {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get(['ymToken'], (items) => {
                resolve((items && items.ymToken) || '');
            });
        } catch (_) {
            resolve('');
        }
    });
}

function getCachedFileInfo(trackId) {
    const entry = fileInfoCache[String(trackId)];
    if (!entry) return null;
    if (Date.now() - entry.ts > 5 * 60 * 1000) return null;
    return entry.info;
}

// Dynamic Settings Cache
let appSettings = {
    embedTags: true,
    toasts: true,
    filenamePattern: 'artist-title',
    filenameTemplate: '{artist} — {title}',
    saveAs: false,
    qualityPreference: 'best'
};

// Load saved settings
if (chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(appSettings, (items) => {
        if (items) appSettings = { ...appSettings, ...items };
    });
}

// Listen to messages from popup or background
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'get_current_track') {
        const track = getCurrentPlayingTrackInfo();
        sendResponse({ track });
    } else if (request.action === 'download_track') {
        downloadTrackWithMetadata(request.trackId, request.albumId, request.title);
        sendResponse({ status: 'started' });
    } else if (request.action === 'start_batch_download') {
        openBatchDownloadModal();
        sendResponse({ status: 'modal_opened' });
    } else if (request.action === 'download_context_track') {
        // Контекстное меню (background): качаем трек под последним правым
        // кликом — его метаданные запоминает contextmenu-слушатель ниже.
        if (lastContextTrackMeta && lastContextTrackMeta.trackId) {
            downloadTrackWithMetadata(lastContextTrackMeta.trackId, lastContextTrackMeta.albumId, lastContextTrackMeta.title || 'Трек');
            sendResponse({ status: 'started' });
        } else {
            showToast({
                title: 'Трек не определён',
                artist: 'Yandex Music Downloader',
                statusText: 'Кликните правой кнопкой по строке трека и выберите «Скачать трек»',
                progress: 100,
                state: 'error',
                duration: 3500
            });
            sendResponse({ status: 'no-track' });
        }
    } else if (request.action === 'download_current_player_track') {
        // Горячая клавиша Alt+Shift+S (background commands): трек из плеера.
        // Аннотация бара приходит асинхронно (inject.js раз в 700 мс), а кнопка
        // плеера может появиться раньше неё — поэтому ждём/повторяем, а потом
        // падаем на URL страницы трека и на свежий перехваченный file-info.
        (async () => {
            let info = getCurrentPlayingTrackInfo();
            for (let i = 0; i < 6 && (!info || !info.trackId); i++) {
                await new Promise((r) => setTimeout(r, 600));
                info = getCurrentPlayingTrackInfo();
            }
            if (!info || !info.trackId) {
                const m = location.pathname.match(/\/album\/(\d+)\/track\/(\d+)/);
                if (m) info = { albumId: m[1], trackId: m[2], title: '' };
            }
            if ((!info || !info.trackId) && recentFileInfoTracks.length) {
                const recent = recentFileInfoTracks[0];
                if (Date.now() - recent.ts < 5 * 60 * 1000) {
                    info = { trackId: recent.trackId, albumId: '', title: '' };
                }
            }
            if (info && info.trackId) {
                downloadTrackWithMetadata(info.trackId, info.albumId, info.title || 'Трек');
                sendResponse({ status: 'started' });
            } else {
                showToast({
                    title: 'В плеере нет трека',
                    artist: 'Yandex Music Downloader',
                    statusText: 'Включите трек в плеере или откройте страницу трека',
                    progress: 100,
                    state: 'error',
                    duration: 3500
                });
                sendResponse({ status: 'no-track' });
            }
        })();
        return true;
    } else if (request.action === 'settings_updated') {
        appSettings = { ...appSettings, ...request.settings };
        sendResponse({ status: 'ok' });
    }
});

// Правый клик по строке/карточке трека: запоминаем метаданные для пункта
// контекстного меню «Скачать трек» (сам клик меню приходит из background).
let lastContextTrackMeta = null;
document.addEventListener('contextmenu', (e) => {
    try {
        const row = e.target.closest('[class*="CommonTrack_root"], [class*="TrackPlaylist_track"], .d-track, [class*="HorizontalCardContainer_root"], [class*="EntityCard_root"]');
        let meta = row ? trackMetaForRow(row) : null;
        if (!meta) {
            const link = e.target.closest('a[href*="/album/"][href*="/track/"], a[href*="/track/"]');
            if (link) {
                meta = trackMetaFromHref(link.getAttribute('href'));
                if (meta && !meta.title) meta.title = link.textContent.trim();
            }
        }
        lastContextTrackMeta = meta && meta.trackId ? meta : null;
    } catch (_) {
        lastContextTrackMeta = null;
    }
}, true);

// SVG Icons
const ICONS = {
    download: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`,
    downloadSmall: `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`,
    spinner: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-opacity="0.25"/><path d="M12 3a9 9 0 0 1 9 9" stroke-linecap="round"/></svg>`,
    success: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    error: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`
};

/* ==========================================================================
   Windows 11 Fluent InfoBar / Toast Notification System
   ========================================================================== */

function getOrCreateToastContainer() {
    let container = document.getElementById('ym-ext-toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'ym-ext-toast-container';
        document.body.appendChild(container);
    }
    return container;
}

function showToast({ title, artist, coverUrl, statusText, progress = 30, state = 'loading', duration = 0 }) {
    if (!appSettings.toasts) return null;

    const container = getOrCreateToastContainer();
    const toast = document.createElement('div');
    toast.className = 'ym-ext-toast';

    const fallbackCover = getExtensionAssetUrl('icons/icon48.png');
    const safeCover = coverUrl || fallbackCover;

    toast.innerHTML = `
        <div class="ym-toast-row">
            <img class="ym-toast-cover" src="${safeCover}" alt="Cover">
            <div class="ym-toast-info">
                <div class="ym-toast-title">${escapeHtml(title || 'Трек')}</div>
                <div class="ym-toast-artist">${escapeHtml(artist || 'Яндекс Музыка')}</div>
                <div class="ym-toast-status ym-status-${state}">
                    <span class="ym-status-icon">${state === 'loading' ? ICONS.spinner : state === 'success' ? ICONS.success : ICONS.error}</span>
                    <span class="ym-status-msg">${escapeHtml(statusText)}</span>
                </div>
            </div>
        </div>
        <div class="ym-toast-progress-bar" aria-hidden="true">
            <div class="ym-toast-progress-fill ${progress >= 100 ? 'ym-done' : ''}" style="--ym-fill: ${progress}%"></div>
        </div>
    `;

    container.appendChild(toast);

    const update = ({ newStatus, newProgress, newState, dismissAfter = 0 }) => {
        if (!toast.parentNode) return;
        const msgEl = toast.querySelector('.ym-status-msg');
        const iconEl = toast.querySelector('.ym-status-icon');
        const statusEl = toast.querySelector('.ym-toast-status');
        const fillEl = toast.querySelector('.ym-toast-progress-fill');

        if (newStatus && msgEl) msgEl.textContent = newStatus;
        if (newState && statusEl) {
            statusEl.className = `ym-toast-status ym-status-${newState}`;
            if (iconEl) iconEl.innerHTML = newState === 'loading' ? ICONS.spinner : newState === 'success' ? ICONS.success : ICONS.error;
        }
        if (newProgress !== undefined && fillEl) {
            fillEl.style.setProperty('--ym-fill', `${newProgress}%`);
            if (newProgress >= 100) fillEl.classList.add('ym-done');
        }
        if (dismissAfter > 0) {
            setTimeout(() => {
                toast.classList.add('ym-closing');
                setTimeout(() => toast.remove(), 250);
            }, dismissAfter);
        }
    };

    if (duration > 0) {
        setTimeout(() => {
            toast.classList.add('ym-closing');
            setTimeout(() => toast.remove(), 250);
        }, duration);
    }

    return { toast, update };
}

function getExtensionAssetUrl(path) {
    try {
        return chrome.runtime.getURL(path);
    } catch (e) {
        if (isExtensionContextInvalidated(e)) {
            // Data URI fallback keeps toast rendering even with stale content-script context.
            return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
        }
        return path;
    }
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ==========================================================================
   Direct Stream & Metadata Resolution Pipeline
   ========================================================================== */

function sendBackgroundMessage(payload) {
    return new Promise((resolve, reject) => {
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                const err = chrome.runtime.lastError;
                if (err) {
                    if (isExtensionContextInvalidated(err)) {
                        reject(new Error('Перезагрузите страницу (Ctrl+F5) после обновления расширения'));
                        return;
                    }
                    reject(new Error(err.message));
                    return;
                }
                if (response && response.error) {
                    reject(new Error(response.error));
                    return;
                }
                resolve(response || {});
            });
        } catch (e) {
            reject(e);
        }
    });
}

async function resolveTrackDownload(trackId, albumId, options = {}) {
    const tid = String(trackId);
    const onAttempt = options.onAttempt || (() => {});
    const preference = options.qualityPreference || appSettings.qualityPreference || 'best';

    // Перехваченный из трафика плеера вариант берём только если он совпадает
    // с настройкой качества: кэш в AAC не должен подменять FLAC/MP3 320.
    // Воспроизведение при этом нигде не запускается (v1.6.1).
    const cached = getCachedFileInfo(tid);
    if (cached && cached.url && infoMeetsPreference(cached, preference)) {
        return { info: cached, attempts: [] };
    }

    const signedUrl = findSignedGetFileInfoUrl(tid);
    const token = await getYmToken();

    const response = await sendBackgroundMessage({
        action: 'resolve_track_download',
        trackId: String(trackId),
        signedUrl,
        token,
        qualityPreference: preference
    });
    const info = response && response.info ? response.info : null;
    const attempts = Array.isArray(response && response.attempts) ? response.attempts : [];
    attempts.forEach((a) => onAttempt(a));
    if (info && info.url) return { info, attempts };

    throw new Error('Не удалось получить ссылку на трек. Проверьте авторизацию на music.yandex.ru');
}

/* ---- Качество: только ранжирование, без управления плеером --------------
   Выбор FLAC/MP3/AAC целиком делает фоновый воркер по настройке
   qualityPreference. Никаких кликов по кнопкам воспроизведения или
   «Настройки звука» ради качества здесь нет и быть не должно (v1.6.1):
   скачивание не запускает и не останавливает музыку пользователя. */

// Оценка качества: чем выше, тем лучше. Lossless ценнее всего.
function qualityRank(info) {
    if (!info) return -1;
    const codec = String(info.codec || '').toLowerCase();
    let base = 0;
    if (codec === 'flac') base = 5000;
    else if (codec.includes('flac')) base = 4000;
    else if (codec.includes('mp3')) base = 3000;
    else if (codec.includes('he-aac')) base = 1000;
    else base = 2000; // aac / aac-mp4
    return base + Math.min(Number(info.bitrate || info.bitrateInKbps || 0), 2000) / 10;
}

function isHighQualityInfo(info) {
    return qualityRank(info) >= 3000; // mp3 320 или лучше
}

function isLosslessInfo(info) {
    const codec = String(info?.codec || '').toLowerCase();
    return codec.includes('flac');
}

/** Совпадает ли вариант с настройкой качества ('best'|'mp3'|'small'). */
function infoMeetsPreference(info, preference) {
    if (!info) return false;
    const codec = String(info.codec || '').toLowerCase();
    if (preference === 'mp3') return codec.includes('mp3');
    if (preference === 'small') return codec.includes('aac');
    return codec.includes('flac'); // 'best' по умолчанию
}

/* ==========================================================================
   Tag Writers: M4A (MP4 ilst) и FLAC (Vorbis Comment + Picture)
   ========================================================================== */

const YMTag = (function () {
    'use strict';

    function u32(v) { return [(v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF]; }

    function ascii(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
        return out;
    }

    function utf8(str) { return new TextEncoder().encode(String(str || '')); }

    function concat(chunks) {
        let total = 0;
        for (const c of chunks) total += c.length;
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { out.set(c, off); off += c.length; }
        return out;
    }

    function bytesToU32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
    function bytesToU64(b, o) {
        return bytesToU32(b, o) * 0x100000000 + bytesToU32(b, o + 4);
    }

    /* ------------------------------ MP4 / M4A ------------------------------ */

    function buildDataAtom(typeFlags, payloadBytes) {
        const body = concat([u32(typeFlags), [0, 0, 0, 0], payloadBytes]);
        return concat([u32(body.length + 8), ascii('data'), body]);
    }

    function buildIlstAtom(name, inner) {
        const body = concat([ascii(name), inner]);
        return concat([u32(body.length + 8), body]);
    }

    const MP4_TEXT_FLAGS = 0x00000001;
    const MP4_JPEG_FLAGS = 0x0000000D;
    const MP4_PNG_FLAGS = 0x0000000E;

    function buildIlstPayload(tags) {
        const atoms = [];
        const addText = (name, value) => {
            if (!value) return;
            atoms.push(buildIlstAtom(name, buildDataAtom(MP4_TEXT_FLAGS, utf8(value))));
        };
        addText('\u00A9nam', tags.title);
        addText('\u00A9ART', tags.artist);
        addText('aART', tags.artist);
        addText('\u00A9alb', tags.album);
        addText('\u00A9day', tags.year);
        if (tags.cover) {
            const isPng = tags.cover.length > 8 &&
                tags.cover[0] === 0x89 && tags.cover[1] === 0x50 && tags.cover[2] === 0x4E && tags.cover[3] === 0x47;
            atoms.push(buildIlstAtom('covr', buildDataAtom(isPng ? MP4_PNG_FLAGS : MP4_JPEG_FLAGS, tags.cover)));
        }
        return concat(atoms);
    }

    function walkAtoms(bytes, start, end, cb) {
        let off = start;
        while (off + 8 <= end) {
            let size = bytesToU32(bytes, off);
            const name = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
            let header = 8;
            if (size === 1) {
                size = bytesToU64(bytes, off + 8);
                header = 16;
            } else if (size === 0) {
                size = end - off;
            }
            if (size < header || off + size > end) break;
            cb(name, off, size, header);
            off += size;
        }
    }

    // Рекурсивно ищем stco/co64 на ЛЮБОЙ глубине внутри контейнера
    // (реальный путь: moov/trak/mdia/minf/stbl/stco).
    function findChunkOffsets(bytes, start, end, out) {
        walkAtoms(bytes, start, end, (name, off, size, header) => {
            if (name === 'stco' || name === 'co64') {
                const entryCountOff = off + header + 4;
                const count = bytesToU32(bytes, entryCountOff);
                out.push({ tableOff: entryCountOff + 4, count, isCo64: name === 'co64' });
            } else if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(name)) {
                findChunkOffsets(bytes, off + header, off + size, out);
            }
        });
    }

    function tagM4a(arrayBuffer, tags) {
        const src = new Uint8Array(arrayBuffer);
        if (src.length < 16) throw new Error('Файл слишком мал для MP4');

        let moovOff = -1, moovSize = 0;
        walkAtoms(src, 0, src.length, (name, off, size) => {
            if (name === 'moov') { moovOff = off; moovSize = size; }
        });
        if (moovOff < 0) throw new Error('MP4: атом moov не найден');

        let udtaOff = -1, udtaSize = 0, metaOff = -1, metaSize = 0, metaHeader = 8;
        walkAtoms(src, moovOff + 8, moovOff + moovSize, (name, off, size) => {
            if (name === 'udta') { udtaOff = off; udtaSize = size; }
        });
        if (udtaOff >= 0) {
            walkAtoms(src, udtaOff + 8, udtaOff + udtaSize, (name, off, size, header) => {
                if (name === 'meta') { metaOff = off; metaSize = size; metaHeader = header; }
            });
        }

        const newIlstPayload = buildIlstPayload(tags);
        const newMetaBody = concat([[0, 0, 0, 0], u32(newIlstPayload.length + 8), ascii('ilst'), newIlstPayload]);
        const newMeta = concat([u32(newMetaBody.length + 8), ascii('meta'), newMetaBody]);
        const newUdta = concat([u32(newMeta.length + 8), ascii('udta'), newMeta]);

        let insertAt, removeStart = -1, removeEnd = -1;
        if (udtaOff >= 0) {
            removeStart = udtaOff; removeEnd = udtaOff + udtaSize;
            insertAt = udtaOff;
        } else {
            insertAt = moovOff + moovSize;
        }

        const delta = newUdta.length - (removeStart >= 0 ? removeEnd - removeStart : 0);

        const parts = [src.subarray(0, insertAt)];
        if (removeStart >= 0 && removeEnd > removeStart) {
            parts.push(newUdta);
            parts.push(src.subarray(removeEnd));
        } else {
            parts.push(newUdta);
            parts.push(src.subarray(insertAt));
        }
        const out = concat(parts);

        const newMoovSize = moovSize + delta;
        out[moovOff] = (newMoovSize >>> 24) & 0xFF;
        out[moovOff + 1] = (newMoovSize >>> 16) & 0xFF;
        out[moovOff + 2] = (newMoovSize >>> 8) & 0xFF;
        out[moovOff + 3] = newMoovSize & 0xFF;

        if (delta !== 0) {
            const refs = [];
            findChunkOffsets(out, moovOff, moovOff + newMoovSize, refs);
            for (const ref of refs) {
                for (let i = 0; i < ref.count; i++) {
                    const p = ref.tableOff + i * (ref.isCo64 ? 8 : 4);
                    if (ref.isCo64) {
                        const v = bytesToU64(out, p);
                        if (v > insertAt) {
                            const nv = v + delta;
                            out.set(u32(Math.floor(nv / 0x100000000)), p);
                            out.set(u32(nv >>> 0), p + 4);
                        }
                    } else {
                        const v = bytesToU32(out, p);
                        if (v > insertAt) out.set(u32(v + delta), p);
                    }
                }
            }
        }

        return out.buffer;
    }

    /* -------------------------------- FLAC --------------------------------- */

    function buildVorbisCommentBlock(tags) {
        const vendor = utf8('Yandex Music Downloader');
        const comments = [];
        const push = (k, v) => {
            if (!v) return;
            const kv = concat([utf8(k), utf8('=' + v)]);
            comments.push(concat([u32(kv.length), kv]));
        };
        push('TITLE', tags.title);
        push('ARTIST', tags.artist);
        push('ALBUM', tags.album);
        push('DATE', tags.year);

        const listBody = concat([u32(vendor.length), vendor, u32(comments.length), ...comments]);
        return { block: concat([[0x04], u32(listBody.length), listBody]), type: 4 };
    }

    function buildPictureBlock(cover) {
        const mime = (cover.length > 8 && cover[0] === 0x89 && cover[1] === 0x50) ? 'image/png' : 'image/jpeg';
        const desc = utf8('');
        const body = concat([
            u32(3),
            u32(mime.length), utf8(mime),
            u32(desc.length), desc,
            u32(0), u32(0), u32(0), u32(0),
            u32(cover.length),
            cover
        ]);
        return { block: concat([[0x06], u32(body.length), body]), type: 6 };
    }

    function tagFlac(arrayBuffer, tags) {
        const src = new Uint8Array(arrayBuffer);
        if (src.length < 8 || src[0] !== 0x66 || src[1] !== 0x4C || src[2] !== 0x61 || src[3] !== 0x43) {
            throw new Error('FLAC: неверный заголовок');
        }

        const blocks = [];
        let off = 4;
        let sawLast = false;
        while (off < src.length) {
            const head = src[off];
            const isLast = !!(head & 0x80);
            const type = head & 0x7F;
            const len = (src[off + 1] << 16) | (src[off + 2] << 8) | src[off + 3];
            blocks.push({ type, body: src.slice(off + 4, off + 4 + len) });
            off += 4 + len;
            if (isLast) { sawLast = true; break; }
        }
        if (!sawLast) throw new Error('FLAC: повреждённые метаблоки');

        const kept = blocks.filter(b => b.type !== 0 && b.type !== 4 && b.type !== 6);
        const newBlocks = [
            buildVorbisCommentBlock(tags),
            ...(tags.cover ? [buildPictureBlock(tags.cover)] : [])
        ];

        const all = [
            ...kept.map(b => ({ raw: null, b })),
            ...newBlocks.map(nb => ({ raw: nb.block, b: null }))
        ];

        const parts = [src.slice(0, 4)];
        const total = all.length;
        all.forEach((item, idx) => {
            if (item.b) {
                const flag = (idx === total - 1 ? 0x80 : 0) | item.b.type;
                parts.push(concat([[flag], u32(item.b.body.length), item.b.body]));
            } else {
                const arr = new Uint8Array(item.raw);
                if (idx === total - 1) arr[0] |= 0x80;
                parts.push(arr);
            }
        });
        parts.push(src.slice(off));

        return concat(parts).buffer;
    }

    // Приводим обложку к Uint8Array (fetch отдаёт ArrayBuffer)
    function toBytes(v) {
        if (!v) return null;
        if (v instanceof Uint8Array) return v;
        if (v instanceof ArrayBuffer) return new Uint8Array(v);
        if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        return null;
    }

    return {
        tagM4a,
        tagFlac,
        detectAndTag(arrayBuffer, container, tags) {
            const t = { ...tags, cover: toBytes(tags.cover) };
            if (container === 'm4a') return tagM4a(arrayBuffer, t);
            if (container === 'flac') return tagFlac(arrayBuffer, t);
            throw new Error('Тегирование для контейнера ' + container + ' не поддерживается');
        }
    };
})();

async function getAudioDurationSeconds(arrayBuffer) {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        const ctx = new AudioCtx();
        const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
        const duration = decoded && Number.isFinite(decoded.duration) ? decoded.duration : null;
        await ctx.close();
        return duration;
    } catch (_) {
        return null;
    }
}

function isLikelyPreviewByDuration(actualSec, expectedMs) {
    const expectedSec = Number(expectedMs || 0) / 1000;
    if (!actualSec || !expectedSec || expectedSec < 75) return false;

    // Typical clipped previews are around 30 seconds.
    if (actualSec <= 35 && expectedSec >= 90) return true;
    return actualSec < expectedSec * 0.6;
}

function findSignedGetFileInfoUrl(trackId) {
    const tid = String(trackId);
    const entries = performance.getEntriesByType('resource');
    for (let i = entries.length - 1; i >= 0; i--) {
        const url = entries[i] && entries[i].name;
        if (!url || !url.includes('api.music.yandex.ru/get-file-info')) continue;
        try {
            const parsed = new URL(url);
            const qTrackId = parsed.searchParams.get('trackId');
            const qTrackIds = parsed.searchParams.get('trackIds');
            if (qTrackId === tid) return url;
            if (qTrackIds && qTrackIds.split(',').map(v => v.trim()).includes(tid)) return url;
        } catch (_) {}
    }
    return null;
}

function base64ToArrayBuffer(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
}

function arrayBufferToBase64(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function isExtensionContextInvalidated(error) {
    const message = String(error?.message || error || '').toLowerCase();
    return message.includes('extension context invalidated');
}

async function fetchBufferViaBackground(url) {
    return new Promise((resolve, reject) => {
        try {
            chrome.runtime.sendMessage({ action: 'fetch_data_url', url }, async (response) => {
                if (chrome.runtime.lastError) {
                    if (isExtensionContextInvalidated(chrome.runtime.lastError)) {
                        try {
                            const directRes = await fetch(url, { credentials: 'include' });
                            if (!directRes.ok) throw new Error(`HTTP ${directRes.status}: ${directRes.statusText}`);
                            resolve(await directRes.arrayBuffer());
                        } catch (directErr) {
                            reject(directErr);
                        }
                        return;
                    }
                    return reject(chrome.runtime.lastError.message);
                }
                if (response && response.error) {
                    return reject(new Error(response.error));
                }
                if (response && response.dataUrl) {
                    try {
                        const res = await fetch(response.dataUrl);
                        const buffer = await res.arrayBuffer();
                        resolve(buffer);
                    } catch (e) {
                        reject(e);
                    }
                } else {
                    reject(new Error("Пустой ответ от фонового сервиса"));
                }
            });
        } catch (e) {
            if (isExtensionContextInvalidated(e)) {
                fetch(url, { credentials: 'include' })
                    .then((res) => {
                        if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
                        return res.arrayBuffer();
                    })
                    .then(resolve)
                    .catch(reject);
                return;
            }
            reject(e);
        }
    });
}

function formatFilename(title, artists, album, year) {
    const pattern = appSettings.filenamePattern || 'artist-title';
    let base = '';
    if (pattern === 'custom') {
        base = String(appSettings.filenameTemplate || '{artist} — {title}')
            .replaceAll('{artist}', artists)
            .replaceAll('{title}', title)
            .replaceAll('{album}', album)
            .replaceAll('{year}', String(year || ''));
    } else if (pattern === 'title-artist' && artists) {
        base = `${title} — ${artists}`;
    } else if (pattern === 'title-only' || !artists) {
        base = title;
    } else {
        base = `${artists} — ${title}`;
    }
    return base.replace(/[\\/:*?"<>|]/g, "_").trim();
}

async function downloadTrackWithMetadata(trackId, albumId, fallbackTitle, btnElement = null, opts = {}) {
    // opts.silent — пакетный режим: без тостов на каждый трек (прогресс
    // показывает модалка), результат возвращается boolean'ом.
    const silent = !!(opts && opts.silent);
    let toastHandle = null;

    try {
        if (btnElement) {
            btnElement.classList.add('ym-loading');
            btnElement.innerHTML = ICONS.spinner;
            btnElement.disabled = true;
        }

        // 1. Get track metadata from api.music.yandex.ru (this endpoint still works)
        let trackInfo = null;
        try {
            const metaRes = await fetch(`https://api.music.yandex.ru/tracks?trackIds=${trackId}`, {
                credentials: 'include',
                headers: { 'Accept': 'application/json' }
            });
            if (metaRes.ok) {
                const metaData = await metaRes.json();
                // Response: { result: [ {...track} ] }
                const items = metaData?.result || metaData;
                trackInfo = Array.isArray(items) ? items[0] : items;
            }
        } catch (e) {
            console.warn('Metadata fetch failed:', e);
        }

        let title = fallbackTitle || 'Трек';
        let artists = '';
        let album = '';
        let year = '';
        let coverUrl = '';

        if (trackInfo) {
            title = trackInfo.title || title;
            if (trackInfo.artists && trackInfo.artists.length > 0) {
                artists = trackInfo.artists.map(a => a.name).join(', ');
            }
            if (trackInfo.albums && trackInfo.albums.length > 0) {
                album = trackInfo.albums[0].title || '';
                year = trackInfo.albums[0].year || '';
            }
            if (trackInfo.coverUri) {
                coverUrl = `https://${trackInfo.coverUri.replace('%%', '1000x1000')}`;
            }
        }

        const fileName = formatFilename(title, artists, album, year);

        // Toast: Start
        toastHandle = silent ? null : showToast({
            title,
            artist: artists,
            coverUrl,
            statusText: 'Получение ссылки на трек...',
            progress: 15,
            state: 'loading'
        });

        if (toastHandle) {
            toastHandle.update({ newStatus: 'Запрос ссылки через API Яндекса...', newProgress: 30 });
        }

        let downloadResult = await resolveTrackDownload(trackId, albumId, {
            allowRetry: true,
            onAttempt: (a) => {
                if (toastHandle && !a.ok) {
                    toastHandle.update({
                        newStatus: `Попытка «${a.strategy}»… (${Math.round(a.progress || 0)}%)`,
                        newProgress: Math.min(35 + Math.round(a.progress || 0), 50)
                    });
                }
            }
        });
        let downloadInfo = downloadResult && downloadResult.info ? downloadResult.info : null;
        const attempts = Array.isArray(downloadResult && downloadResult.attempts) ? downloadResult.attempts : [];
        ymDebugLog('resolve result:', JSON.stringify(downloadInfo), '| attempts:', JSON.stringify(attempts.map(a => a.strategy + (a.ok ? ':OK' : ':fail'))));

        // Качество уже выбрано фоновым воркером по настройке qualityPreference
        // (FLAC через get-file-info?quality=lossless при «Максимум»). Плеер
        // для этого не дёргаем: воспроизведение не запускается (v1.6.1).

        const qualityLabel = downloadInfo.codec
            ? String(downloadInfo.codec).toUpperCase()
            : (downloadInfo.key ? 'AAC' : 'MP3');

        if (toastHandle) {
            toastHandle.update({
                newStatus: `Загрузка (${qualityLabel})...`,
                newProgress: 55,
                newState: 'loading'
            });
        }

        const durationMs = trackInfo && trackInfo.durationMs ? trackInfo.durationMs : 0;

        // Скачиваем байты (background расшифровывает encraw при необходимости)
        const fetched = await sendBackgroundMessage({
            action: 'fetch_track_bytes',
            url: downloadInfo.url,
            key: downloadInfo.key,
            expectedSize: downloadInfo.size,
            codec: downloadInfo.codec
        });
        if (fetched && fetched.error) throw new Error(fetched.error);

        let audioBuffer = base64ToArrayBuffer(fetched.bytes);
        const container = fetched.container || 'unknown';
        const ext = fetched.ext || 'mp3';
        const decodedSec = await getAudioDurationSeconds(audioBuffer);

        ymDebugLog('dl: bytes=' + audioBuffer.byteLength + ' decoded=' + decodedSec + ' dur=' + durationMs + ' codec=' + downloadInfo.codec + ' size=' + downloadInfo.size + ' transport=' + downloadInfo.transport);
        if (isLikelyPreviewByDuration(decodedSec, durationMs)) {
            throw new Error('Получен только превью-фрагмент (~30с). Проверьте, что вы залогинены на music.yandex.ru и у аккаунта есть Плюс, и попробуйте снова.');
        }

        // Тегирование для всех контейнеров: MP3 → ID3v2, M4A → ilst, FLAC → Vorbis
        if (appSettings.embedTags) {
            if (toastHandle) {
                toastHandle.update({
                    newStatus: 'Вшивание тегов и обложки...',
                    newProgress: 80,
                    newState: 'loading'
                });
            }

            let coverBuffer = null;
            if (coverUrl) {
                try {
                    coverBuffer = await fetchBufferViaBackground(coverUrl);
                } catch (e) {
                    console.warn('Не удалось скачать обложку', e);
                }
            }

            try {
                if (container === 'mp3') {
                    const writer = new window.ID3Writer(audioBuffer);
                    writer.addTextFrame('TIT2', title);
                    if (artists) writer.addTextFrame('TPE1', artists);
                    if (album) writer.addTextFrame('TALB', album);
                    if (year) writer.addTextFrame('TYER', year.toString());
                    if (coverBuffer) writer.addPictureFrame(coverBuffer instanceof ArrayBuffer ? coverBuffer : coverBuffer.buffer.slice(coverBuffer.byteOffset, coverBuffer.byteOffset + coverBuffer.byteLength), 'image/jpeg');
                    audioBuffer = writer.getTaggedBuffer();
                } else if (container === 'm4a' || container === 'flac') {
                    audioBuffer = YMTag.detectAndTag(audioBuffer, container, {
                        title, artist: artists, album, year: year ? String(year) : '', cover: coverBuffer
                    });
                }
            } catch (err) {
                console.error('Tagging error:', err);
                if (toastHandle) {
                    toastHandle.update({ newStatus: 'Теги не вшиты (' + (err.message || 'ошибка') + '), сохраняю файл...' });
                }
            }
        }

        let savedFilename = `${fileName}.${ext}`;

        if (toastHandle) {
            toastHandle.update({
                newStatus: 'Сохранение файла…',
                newProgress: 90,
                newState: 'loading'
            });
        }

        const mimeMap = { mp3: 'audio/mpeg', m4a: 'audio/mp4', flac: 'audio/flac' };
        const bytesBase64 = arrayBufferToBase64(audioBuffer);

        if (appSettings.saveAs) {
            // Диалог «Сохранить как…» возможен только через chrome.downloads —
            // этот путь показывает системное уведомление браузера.
            const dlResult = await sendBackgroundMessage({
                action: 'download_bytes',
                bytesBase64,
                filename: savedFilename,
                mime: mimeMap[ext] || 'application/octet-stream',
                saveAs: true
            });
            if (dlResult && dlResult.error) throw new Error(dlResult.error);
        } else {
            // Тихое сохранение: <a download> в MAIN-world странице — без
            // системного уведомления «Загрузка завершена».
            const saved = await new Promise((resolve) => {
                let settled = false;
                const onSaved = (event) => {
                    if (event.source !== window || !event.data || event.data.type !== 'ym-ext-saved') return;
                    if (settled) return;
                    settled = true;
                    window.removeEventListener('message', onSaved);
                    resolve(event.data);
                };
                window.addEventListener('message', onSaved);
                window.postMessage({
                    type: 'ym-ext-save-file',
                    bytesBase64,
                    filename: savedFilename,
                    mime: mimeMap[ext] || 'application/octet-stream'
                }, '*');
                setTimeout(() => {
                    if (!settled) { settled = true; window.removeEventListener('message', onSaved); resolve({ ok: true }); }
                }, 30000);
            });
            if (saved && saved.ok === false) throw new Error(saved.error || 'Не удалось сохранить файл');
        }

        // Toast: Success
        if (toastHandle) {
            toastHandle.update({
                newStatus: `Сохранено! ${qualityLabel} • теги и обложка ✓`,
                newProgress: 100,
                newState: 'success',
                dismissAfter: 8000
            });
        }

        if (btnElement) {
            btnElement.classList.remove('ym-loading');
            btnElement.classList.add('ym-success');
            btnElement.innerHTML = ICONS.success;
            setTimeout(() => {
                btnElement.classList.remove('ym-success');
                btnElement.innerHTML = btnElement.id === 'ym-ext-download-btn' ? ICONS.download : ICONS.downloadSmall;
                btnElement.disabled = false;
            }, 2000);
        }

        return true;
    } catch (e) {
        console.error("Ошибка скачивания трека:", e);
        if (toastHandle) {
            toastHandle.update({
                newStatus: "Ошибка: " + (e.message || "сбой загрузки"),
                newProgress: 100,
                newState: 'error',
                dismissAfter: 5000
            });
        }
        if (btnElement) {
            btnElement.classList.remove('ym-loading');
            btnElement.classList.add('ym-error');
            btnElement.innerHTML = ICONS.error;
            setTimeout(() => {
                btnElement.classList.remove('ym-error');
                btnElement.innerHTML = btnElement.id === 'ym-ext-download-btn' ? ICONS.download : ICONS.downloadSmall;
                btnElement.disabled = false;
            }, 2000);
        }
        return false;
    }
}

/* ==========================================================================
   DOM Track Detection & Injections
   ========================================================================== */

function getCurrentPlayingTrackInfo() {
    const bar = document.querySelector('section[class*="PlayerBar_root"], [class*="PlayerBar_root__"], [class*="VibePlayerBar_root"]')
        || document.querySelector('[class*="PlayerBar"]');

    const fromAnnotation = bar ? trackMetaForRow(bar) : null;
    if (fromAnnotation && fromAnnotation.trackId) {
        return { ...fromAnnotation, artist: '', coverUrl: '' };
    }

    const playerArea = bar || document.querySelector('[class*="player"]') || document.body;
    const trackLinks = Array.from(playerArea.querySelectorAll('a[href*="/album/"][href*="/track/"]'));
    
    const trackLink = trackLinks.find(a => {
        const match = a.getAttribute('href').match(/\/album\/(\d+)\/track\/(\d+)/);
        return match && match[1] && match[2] && a.textContent.trim().length > 0;
    });

    if (!trackLink) return null;

    const match = trackLink.getAttribute('href').match(/\/album\/(\d+)\/track\/(\d+)/);
    const albumId = match[1];
    const trackId = match[2];
    const title = trackLink.textContent.trim();

    const trackContainer = trackLink.closest('[class*="description"]') || trackLink.closest('[class*="track-info"]') || trackLink.parentNode.parentNode;
    let artist = '';
    if (trackContainer) {
        const artistLinks = trackContainer.querySelectorAll('a[href*="/artist/"]');
        artist = Array.from(artistLinks).map(a => a.textContent.trim()).join(', ');
    }

    let coverUrl = '';
    const coverImg = playerArea.querySelector('img[class*="cover"], img[class*="Cover"], [class*="cover"] img');
    if (coverImg && coverImg.src) {
        coverUrl = coverImg.src;
    }

    return { trackId, albumId, title, artist, coverUrl };
}

// Актуальная разметка плеера: секция PlayerBar_root__* (мобильная и
// десктопная), внутри — блок кнопок. Старые селекторы оставлены фолбэком.
function findPlayerInsertTarget() {
    const bar = document.querySelector('section[class*="PlayerBar_root"], [class*="PlayerBar_root__"], [class*="PlayerBarDesktop_root"]')
        || document.querySelector('[class*="PlayerBar"] [class*="sonata"]');

    if (bar) {
        // Блок кнопок плеера: сначала кнопка «Воспроизведение/Пауза», затем
        // любой *Buttons*-контейнер, иначе — сам бар.
        const playBtn = bar.querySelector('button[aria-label*="Воспроизведение"], button[aria-label*="Пауза"]');
        if (playBtn && playBtn.parentElement) return { container: playBtn.parentElement, method: 'append' };

        const buttonsBox = bar.querySelector('[class*="infoButtons"], [class*="buttonsBar"], [class*="ControlsBar_controls"]');
        if (buttonsBox) return { container: buttonsBox, method: 'append' };

        return { container: bar, method: 'append' };
    }

    const likeBtn = document.querySelector('[class*="PlayerBar"] button[aria-label="Мне нравится"], [class*="PlayerBar"] button[title="Мне нравится"]');
    if (likeBtn && likeBtn.parentNode) return { container: likeBtn, method: 'after' };

    return null;
}

function injectDownloadButton() {
    if (document.getElementById('ym-ext-download-btn')) return;

    const target = findPlayerInsertTarget();
    if (!target) return;

    const targetContainer = target.container;
    const insertMethod = target.method;

    const btn = document.createElement('button');
    btn.id = 'ym-ext-download-btn';
    btn.setAttribute('aria-label', 'Скачать трек');
    btn.setAttribute('title', 'Скачать трек (максимальное качество + теги и обложка)');
    btn.innerHTML = ICONS.download;

    btn.onclick = async () => {
        ymDebugLog('player btn clicked');
        const info = getCurrentPlayingTrackInfo();
        ymDebugLog('player info:', JSON.stringify(info));
        if (!info) {
            showToast({
                title: "Нет активного трека",
                artist: "Запустите воспроизведение трека в плеере",
                statusText: "Не удалось определить трек",
                progress: 100,
                state: 'error',
                duration: 3500
            });
            return;
        }
        await downloadTrackWithMetadata(info.trackId, info.albumId, info.title, btn);
    };

    if (insertMethod === 'append') {
        targetContainer.appendChild(btn);
    } else if (insertMethod === 'after' && targetContainer.parentNode) {
        targetContainer.parentNode.insertBefore(btn, targetContainer.nextSibling);
    }
}

/* ---- Определение трека у строки ----------------------------------------
 * Новая (Next.js/RSC) вёрстка Яндекса убрала <a href> у треков: в DOM нет ни
 * ссылок, ни trackId, только aria-label с названием. Поэтому источники идут
 * по надёжности:
 *   1) ссылка на трек (старая разметка и часть поверхностей);
 *   2) props.track из React fiber узла — id/album живут в пропсах компонента;
 *   3) индекс названий из RSC-полезной нагрузки страницы (HTML).
 * ---------------------------------------------------------------------- */
const TRACK_HREF_RE = /\/album\/(\d+)\/track\/(\d+)/;

function trackMetaFromHref(href) {
    const m = String(href || '').match(TRACK_HREF_RE);
    return m ? { albumId: m[1], trackId: m[2] } : null;
}

function trackMetaFromReactNode(node) {
    if (!node || typeof node !== 'object') return null;
    let key = null;
    try {
        key = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$'));
    } catch (_) {
        return null;
    }
    if (!key) return null;

    const direct = node[key];
    const firstFiber = key.startsWith('__reactProps$') ? { memoizedProps: direct } : direct;
    let fiber = firstFiber;
    for (let depth = 0; depth < 14 && fiber; depth++) {
        const p = fiber.memoizedProps;
        if (p && p.track && typeof p.track === 'object') {
            const t = p.track;
            const album = Array.isArray(t.albums) && t.albums[0] ? t.albums[0]
                : (p.album && typeof p.album === 'object' ? p.album : null);
            if (t.id != null && album && album.id != null) {
                return {
                    trackId: String(t.id),
                    albumId: String(album.id),
                    title: typeof t.title === 'string' ? t.title : ''
                };
            }
        }
        fiber = fiber.return;
    }
    return null;
}

let rscIndexCache = { ts: 0, byTitle: new Map() };

// Название -> ids из RSC-payload. Кэш на 3с: страница перерисовывается часто.
function getRscTrackIndex() {
    if (Date.now() - rscIndexCache.ts < 3000) return rscIndexCache.byTitle;
    const byTitle = new Map();
    try {
        // В RSC-payload слэши экранированы как \u002F и \/ — нормализуем.
        const html = document.documentElement.innerHTML
            .replace(/\\u002F/gi, '/')
            .replace(/\\\//g, '/');
        const re = /"name":"((?:[^"\\]|\\.)*)"[\s\S]{0,400}?"url":"[^"]*?\/album\/(\d+)\/track\/(\d+)"/g;
        let m;
        while ((m = re.exec(html))) {
            const title = m[1].replace(/\\"/g, '"');
            const key = normalizeTitle(title);
            if (key && !byTitle.has(key)) byTitle.set(key, { albumId: m[2], trackId: m[3], title });
        }
    } catch (_) {}
    rscIndexCache = { ts: Date.now(), byTitle };
    return byTitle;
}

function trackMetaFromRsc(label) {
    const key = normalizeTitle(label);
    if (!key || key.length < 3) return null;
    const byTitle = getRscTrackIndex();
    const exact = byTitle.get(key);
    if (exact) return exact;
    for (const [k, v] of byTitle) {
        if (k.length >= 4 && (key.includes(k) || k.includes(key))) return v;
    }
    return null;
}

/** Единая точка: ids трека для строки/карточки или null. */
function trackMetaForRow(row) {
    if (!row) return null;

    const link = row.querySelector('a[href*="/album/"][href*="/track/"], a[href*="/track/"]');
    if (link) {
        const fromHref = trackMetaFromHref(link.getAttribute('href'));
        if (fromHref) return { ...fromHref, title: link.textContent.trim() };
    }

    // Аннотации ставит inject.js в MAIN world (fiber ему виден, нам — нет).
    const annotatedId = row.getAttribute('data-ym-track-id');
    if (annotatedId) {
        return {
            trackId: annotatedId,
            albumId: row.getAttribute('data-ym-album-id') || '',
            title: row.getAttribute('data-ym-title') || ''
        };
    }

    const fromFiber = trackMetaFromReactNode(row);
    if (fromFiber) return fromFiber;

    const titleEl = row.querySelector('[class*="Meta_title"], [class*="title"]');
    const label = row.getAttribute('aria-label') || (titleEl && titleEl.textContent) || '';
    return trackMetaFromRsc(label);
}

function injectListDownloadButtons() {
    const trackRows = document.querySelectorAll('[class*="CommonTrack_root"], [class*="TrackPlaylist_track"], [class*="d-track "], .d-track');

    trackRows.forEach(row => {
        if (row.querySelector('.ym-ext-list-download-btn')) return;

        const controlsBar = row.querySelector('[class*="CommonControlsBar_controls"], [class*="TrackPlaylist_controlsBarCell"], .d-track__actions');
        if (!controlsBar) return;

        const meta = trackMetaForRow(row);
        if (!meta) return;

        const albumId = meta.albumId;
        const trackId = meta.trackId;

        const btn = document.createElement('button');
        btn.className = 'ym-ext-list-download-btn';
        btn.setAttribute('aria-label', 'Скачать трек');
        btn.setAttribute('title', 'Скачать трек (максимальное качество)');
        btn.innerHTML = ICONS.downloadSmall;

        btn.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const trackTitle = meta.title || row.getAttribute('aria-label') || 'Трек';
            await downloadTrackWithMetadata(trackId, albumId, trackTitle, btn);
        };

        if (controlsBar.firstChild) {
            controlsBar.insertBefore(btn, controlsBar.firstChild);
        } else {
            controlsBar.appendChild(btn);
        }
    });
}

/* ==========================================================================
   Universal Download Buttons — возле ЛЮБОГО трека
   ========================================================================== */

// Hover-кнопка внутри строки-хоста (absolute, справа)
function makeHoverButton(meta) {
    const btn = document.createElement('button');
    btn.className = 'ym-ext-hover-btn';
    btn.setAttribute('aria-label', 'Скачать трек');
    btn.setAttribute('title', `Скачать «${meta.title}» (максимальное качество)`);
    btn.innerHTML = ICONS.downloadSmall;

    btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        await downloadTrackWithMetadata(meta.trackId, meta.albumId, meta.title, btn);
    });
    return btn;
}

function attachHoverButton(host, meta) {
    if (host.querySelector('.ym-ext-hover-btn')) return;
    const pos = getComputedStyle(host).position;
    if (pos === 'static' || !pos) host.style.position = 'relative';
    host.classList.add('ym-ext-row-host');
    host.appendChild(makeHoverButton(meta));
}

// Поднимаемся от ссылки до «строки»: предок без второй track-ссылки и разумной высоты
function liftRowForLink(link) {
    let row = link;
    while (row.parentElement && row.parentElement !== document.body) {
        const parent = row.parentElement;
        if (parent.querySelectorAll('a[href*="/track/"]').length > 1) break;
        const h = parent.getBoundingClientRect().height;
        if (h > 150 || h === 0) break;
        row = parent;
    }
    return row;
}

// 1) Любая ссылка /album/N/track/M без нашей кнопки → hover-кнопка на строке
function injectUniversalLinkButtons() {
    const links = document.querySelectorAll('a[href*="/album/"][href*="/track/"]');
    links.forEach(link => {
        const href = link.getAttribute('href') || '';
        const m = href.match(/\/album\/(\d+)\/track\/(\d+)/);
        if (!m) return;

        // Уже покрыто точечными инжекторами или другим universal-хостом?
        const existingHost = link.closest('.ym-ext-row-host, [class*="CommonTrack_root"], [class*="TrackPlaylist_track"], .d-track');
        if (existingHost && existingHost.querySelector('.ym-ext-list-download-btn, .ym-ext-hover-btn')) return;

        attachHoverButton(liftRowForLink(link), {
            trackId: m[2],
            albumId: m[1],
            title: link.textContent.trim() || 'Трек'
        });
    });

    // 1b) Ссылки только на трек (/track/M) — новый дизайн может убрать album из URL.
    // albumId восстанавливаем из индекса метаданных, собранного inject.js.
    document.querySelectorAll('a[href*="/track/"]:not([href*="/album/"])').forEach(link => {
        const href = link.getAttribute('href') || '';
        const m = href.match(/\/track\/(\d+)/);
        if (!m) return;

        const existingHost = link.closest('.ym-ext-row-host, [class*="CommonTrack_root"], [class*="TrackPlaylist_track"], .d-track');
        if (existingHost && existingHost.querySelector('.ym-ext-list-download-btn, .ym-ext-hover-btn')) return;

        const byId = trackMetaById.get(String(m[1]));
        if (!byId || !byId.albumId) return; // альбом ещё не подсмотрен в API-ответах

        attachHoverButton(liftRowForLink(link), {
            trackId: m[1],
            albumId: String(byId.albumId),
            title: (byId.title || link.textContent.trim() || 'Трек')
        });
    });
}

/**
 * Убираем «украшения» из названия в vibe-баре: Яндекс показывает
 * «болен (slowed)», а в API трек называется «болен».
 */
function stripTitleQualifiers(title) {
    return normalizeTitle(title)
        .replace(/\b(slowed|speed up|speedup|sped up|nightcore|remix|reverb|reverbed|bass boosted|8d audio|8d|acoustic|live|radio edit|cover)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Поиск метаданных по подписи (без негативного кэша — для «подождать и повторить»)
function lookupTrackMeta(label) {
    const key = normalizeTitle(label);
    if (!key || key.length < 3) return null;

    let meta = trackMetaByTitle.get(key);
    if (meta) return meta;

    const clean = stripTitleQualifiers(key);
    if (clean && clean !== key) {
        meta = trackMetaByTitle.get(clean);
        if (meta) return meta;
    }

    // Частичное совпадение: сначала свежие треки (vibe-бар может добавлять
    // «(slowed)» к названию), «болен (slowed)» → «болен»; затем весь индекс
    // (label может содержать префикс действия «Слушать …»).
    for (const candidate of recentMetas) {
        const k = normalizeTitle(candidate.title);
        if (!k || k.length < 4 || !key.includes(k)) continue;
        return candidate;
    }
    for (const [k, v] of trackMetaByTitle) {
        if (k.length >= 6 && (key.includes(k) || k.includes(key))) return v;
    }
    return null;
}

/** Свежие названия похожи? («болен (slowed)» ≈ «болен») */
function titleMatchesBar(barTitle, metaTitle) {
    const a = stripTitleQualifiers(barTitle);
    const b = stripTitleQualifiers(metaTitle);
    if (!a || !b) return true;
    if (a === b) return true;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (shorter.length < 4) return false;
    return longer.includes(shorter);
}

/** Метаданные трека через API (для треков, которые не попали в перехват) */
async function fetchTrackMetaById(trackId) {
    try {
        const resp = await sendBackgroundMessage({
            action: 'fetch_json',
            url: `https://api.music.yandex.ru/tracks/${encodeURIComponent(trackId)}`
        });
        const payload = resp && resp.json;
        if (!payload) return null;
        const item = Array.isArray(payload.result) ? payload.result[0] : (payload.result || payload);
        if (!item || !item.id) return null;
        const album = (item.albums && item.albums[0]) || null;
        if (!album || album.id == null) return null;
        const meta = {
            trackId: String(item.id),
            albumId: String(album.id),
            title: item.title || '',
            artists: (item.artists || []).map((a) => a.name).filter(Boolean)
        };
        trackMetaById.set(meta.trackId, meta);
        ymDebugLog('fetchTrackMetaById:', JSON.stringify(meta));
        return meta;
    } catch (e) {
        ymDebugLog('fetchTrackMetaById failed:', String(e));
        return null;
    }
}

/**
 * Резерв для «Моей волны»: самый свежий трек, для которого плеер запрашивал
 * поток, — это почти всегда текущий трек. Название сверяем, чтобы не скачать
 * предыдущий/следующий.
 */
async function resolveVibeMetaFromFileInfo(barTitle) {
    const cutoff = Date.now() - 120000;
    const candidates = recentFileInfoTracks.filter((x) => x.ts >= cutoff).slice(0, 5);
    if (!candidates.length) return null;
    for (const candidate of candidates) {
        const cached = trackMetaById.get(String(candidate.trackId));
        if (cached && cached.albumId) {
            if (!barTitle || titleMatchesBar(barTitle, cached.title)) return cached;
            continue;
        }
        const fetched = await fetchTrackMetaById(candidate.trackId);
        if (fetched && (!barTitle || titleMatchesBar(barTitle, fetched.title))) return fetched;
    }
    return null;
}

// 2) Строки БЕЗ ссылок («Моя волна», очереди): совпадение aria-label/текста с индексом
function findMetaForLabel(label) {
    const key = normalizeTitle(label);
    if (!key || key.length < 3) return null;
    if (negativeLabelCache.has(key)) return null;

    const meta = lookupTrackMeta(key);
    if (!meta) {
        negativeLabelCache.add(key);
        if (negativeLabelCache.size > 2000) negativeLabelCache.clear();
    }
    return meta;
}

/**
 * «Моя волна»: метаданные текущего трека приходят из сети с задержкой.
 * Ждём до timeoutMs, прежде чем показать ошибку.
 */
async function waitForTrackMeta(label, timeoutMs = 2500) {
    const started = Date.now();
    let meta = lookupTrackMeta(label);
    while (!meta && Date.now() - started < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        meta = lookupTrackMeta(label);
    }
    ymDebugLog('waitForTrackMeta:', JSON.stringify(label), '->', meta ? meta.trackId : 'not found',
        '(' + (Date.now() - started) + 'ms, index=' + trackMetaByTitle.size + ')');
    return meta;
}

let lastMetaScan = 0;
const PLAYER_BAR_SEL = '[class*="PlayerBar_root"], [class*="VibePlayerBar_root"]';

function insidePlayerBar(el) {
    return !!(el && el.closest && el.closest(PLAYER_BAR_SEL));
}

function injectMetaButtons() {
    const now = Date.now();
    if (now - lastMetaScan < 1500) return;
    lastMetaScan = now;
    ymDebugLog('injectMetaButtons: start');

    // Строки треков без ссылок: ids берём из React-пропсов или RSC-индекса.
    const rows = document.querySelectorAll(
        '[class*="CommonTrack_root"], [class*="TrackPlaylist_track"], [class*="d-track "], .d-track'
    );
    rows.forEach((row) => {
        if (row.querySelector('.ym-ext-list-download-btn, .ym-ext-hover-btn')) return;
        if (insidePlayerBar(row)) return;
        const rect = row.getBoundingClientRect();
        if (rect.height < 20 || rect.height > 260) return;
        const meta = trackMetaForRow(row);
        if (!meta) return;
        attachHoverButton(row, meta);
    });

    // Карточки (поиск, «популярное», блоки) — без ссылок и без controlsBar:
    // ставим hover-кнопку на саму карточку.
    const cards = document.querySelectorAll(
        '[class*="HorizontalCardContainer_root"], [class*="EntityCard_root"]'
    );
    cards.forEach((card) => {
        if (card.querySelector('.ym-ext-hover-btn, .ym-ext-list-download-btn')) return;
        if (insidePlayerBar(card)) return;
        const meta = trackMetaForRow(card);
        if (!meta || !meta.trackId) return;
        const rect = card.getBoundingClientRect();
        if (rect.height < 20 || rect.height > 400) return;
        attachHoverButton(card, meta);
    });
    ymDebugLog('injectMetaButtons: done, cards=' + cards.length + ', hover=' + document.querySelectorAll('.ym-ext-hover-btn').length);

    // Карточки/иные узлы по aria-label — только если есть сетевой индекс.
    if (trackMetaByTitle.size > 0) {
        document.querySelectorAll('[aria-label], [title]').forEach(el => {
            if (el.closest('.ym-ext-row-host')) return;
            if (insidePlayerBar(el) || el.closest('[class*="Navbar"], [class*="Sidebar"]')) return;
            if (el.querySelector('.ym-ext-hover-btn')) return;
            const label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
            if (label.length < 3 || label.length > 120) return;
            const meta = findMetaForLabel(label);
            if (!meta) return;
            const rect = el.getBoundingClientRect();
            if (rect.height < 20 || rect.height > 260 || rect.width > 900) return;
            attachHoverButton(el, meta);
        });
    }
}

// Кнопка скачивания в плеере «Моей волны» (VibePlayerBar)
function getVibeBar() {
    return document.querySelector('[class*="VibePlayerBar_root"]');
}

/**
 * Трек из бара «Моей волны». Разметка Яндекса меняется, поэтому источники
 * идут по приоритету:
 *  1) ссылка на трек внутри бара (если появится) — самый надёжный источник id;
 *  2) название: VibePlayerbarTrackName_trackNameText__* (новый дизайн) или
 *     VibePlayerbarMeta_trackNameText (старый);
 *  3) запасной вариант — любой *trackNameText* внутри бара.
 */
function getVibeTrackInfo(bar) {
    const empty = { trackId: null, albumId: null, title: '', artist: '', coverUrl: '' };
    if (!bar) return empty;

    const link = bar.querySelector('a[href*="/album/"][href*="/track/"]')
        || bar.querySelector('a[href*="/track/"]');
    let trackId = null;
    let albumId = null;
    let linkTitle = '';
    if (link) {
        const href = link.getAttribute('href') || '';
        const withAlbum = href.match(/\/album\/(\d+)\/track\/(\d+)/);
        const trackOnly = href.match(/\/track\/(\d+)/);
        if (withAlbum) { albumId = withAlbum[1]; trackId = withAlbum[2]; }
        else if (trackOnly) { trackId = trackOnly[1]; }
        linkTitle = (link.textContent || '').trim();
    }

    const nameEl = bar.querySelector('[class*="trackNameText"]:not([aria-hidden="true"])')
        || bar.querySelector('[class*="VibePlayerbarTrackName"]:not([aria-hidden="true"])')
        || bar.querySelector('[class*="VibePlayerbarMeta_trackNameText"]:not([aria-hidden="true"])')
        || bar.querySelector('[class*="trackNameText"]');
    const title = linkTitle || (nameEl ? (nameEl.textContent || '').trim() : '');

    const artistsEl = bar.querySelector('[class*="VibeDynamicArtists_root"] [title], [class*="VibePlayerbarMeta"] [class*="artist"]');
    const artist = artistsEl ? (artistsEl.getAttribute('title') || artistsEl.textContent || '').trim() : '';

    const coverImg = bar.querySelector('[class*="AlbumCover"] img, [class*="coverImage"]');
    const coverUrl = coverImg && coverImg.src ? coverImg.src : '';

    return { trackId, albumId, title, artist, coverUrl };
}

function injectVibePlayerButton() {
    const bar = getVibeBar();
    if (!bar) return;
    if (document.getElementById('ym-ext-vibe-download-btn')) return;

    const likeBtn = Array.from(bar.querySelectorAll('button')).find(b =>
        /^Нравится$/.test(b.getAttribute('aria-label') || ''));
    if (!likeBtn || !likeBtn.parentElement) return;

    const btn = document.createElement('button');
    btn.id = 'ym-ext-vibe-download-btn';
    btn.className = 'ym-ext-vibe-btn';
    btn.setAttribute('aria-label', 'Скачать трек');
    btn.setAttribute('title', 'Скачать трек (максимальное качество + теги и обложка)');
    btn.innerHTML = ICONS.downloadSmall;

    btn.onclick = async () => {
        const info = getVibeTrackInfo(bar);
        ymDebugLog('vibe click:', JSON.stringify(info), '| index=' + trackMetaByTitle.size);

        btn.disabled = true;
        try {
            let meta = null;

            // 1. id прямо из бара (если Яндекс его отдаёт в ссылке)
            if (info.trackId && info.albumId) {
                meta = { trackId: info.trackId, albumId: info.albumId, title: info.title || 'Трек' };
            } else if (info.trackId) {
                const byId = trackMetaById.get(String(info.trackId));
                if (byId && byId.albumId) {
                    meta = { trackId: info.trackId, albumId: String(byId.albumId), title: info.title || byId.title };
                }
            }

            // 2. поиск по названию; метаданные текущего трека приходят из сети
            //    с задержкой — ждём до 2.5 c, прежде чем ругаться
            if (!meta && info.title) {
                const found = await waitForTrackMeta(info.title);
                if (found) {
                    meta = { trackId: found.trackId, albumId: String(found.albumId), title: info.title || found.title };
                }
            }

            // 3. резерв: текущий трек по самому свежему перехваченному file-info
            //    (спасает, когда бар показывает «трек (slowed)», а API — «трек»)
            if (!meta) {
                const viaFileInfo = await resolveVibeMetaFromFileInfo(info.title);
                if (viaFileInfo) {
                    meta = {
                        trackId: viaFileInfo.trackId,
                        albumId: String(viaFileInfo.albumId),
                        title: info.title || viaFileInfo.title
                    };
                }
            }

            if (!meta) {
                showToast({
                    title: info.title || 'Моя волна',
                    artist: info.artist,
                    statusText: info.title
                        ? `Не удалось определить трек «${info.title}» — подождите пару секунд и повторите`
                        : 'Включите воспроизведение в «Моей волне» и нажмите ещё раз',
                    progress: 100,
                    state: 'error',
                    duration: 5000
                });
                return;
            }

            await downloadTrackWithMetadata(meta.trackId, meta.albumId, meta.title, btn);
        } finally {
            btn.disabled = false;
        }
    };

    likeBtn.parentElement.insertBefore(btn, likeBtn.nextSibling);
}

/* «Скачать всё»: для каких страниц очередь имеет смысл */
function batchPageKind() {
    const p = location.pathname;
    if (/^\/album\/\d+\/?$/.test(p)) return 'album';
    if (/^\/playlists\//.test(p)) return 'playlist';
    if (/^\/collection(\/|$)/.test(p)) return 'collection';
    if (/^\/chart(\/|$)/.test(p)) return 'chart';
    return null;
}

function findBatchHeaderContainer(kind) {
    // Селекторы под актуальную вёрстку (08–11.2026): на альбоме — controls
    // у PageHeaderBase, на плейлисте — InnerHeader_actions, в коллекции —
    // собственный CollectionPageHeader, в чарте — TextHeader.
    const preferred = {
        album: [
            '[class*="PageHeaderBase_controls"]',
            '[class*="CommonPageHeader_controls"]',
            '[class*="PageHeader_actions"]',
            '[class*="Header_controls"]'
        ],
        playlist: [
            '[class*="InnerHeader_actions"]',
            '[class*="PageHeaderBase_controls"]',
            '[class*="PageHeader_actions"]'
        ],
        collection: [
            '[class*="CollectionPageHeader_staticContent"]',
            '[class*="CollectionPageHeader_root"]'
        ],
        chart: [
            '[class*="TextHeader_staticItem"]',
            '[class*="TextHeader_container"]'
        ]
    }[kind] || [];

    for (const sel of preferred) {
        const el = document.querySelector(sel);
        if (el && el.getBoundingClientRect().width > 0) return el;
    }

    // Запасной вариант: рядом с «Нравится»/«Закрепить» в шапке страницы
    const likeBtn = document.querySelector('header button[aria-label="Нравится"], [class*="PageHeader"] button[aria-label="Нравится"], [class*="InnerHeader"] button[aria-label="Нравится"], [class*="PageHeader"] button[aria-label="Закрепить"]');
    if (likeBtn && likeBtn.parentElement) return likeBtn.parentElement;
    return null;
}

function injectBatchHeaderButton() {
    const kind = batchPageKind();
    const existing = document.getElementById('ym-ext-batch-header-btn');
    if (existing && existing.dataset.pageKind !== (kind || '')) existing.remove();
    if (!kind || document.getElementById('ym-ext-batch-header-btn')) return;

    const container = findBatchHeaderContainer(kind);
    if (!container) return;

    const btn = document.createElement('button');
    btn.id = 'ym-ext-batch-header-btn';
    btn.className = 'ym-ext-batch-header-btn' + (kind === 'collection' || kind === 'chart' ? ' ym-ext-batch-header-btn--plain' : '');
    btn.dataset.pageKind = kind;
    btn.innerHTML = `
        ${ICONS.downloadSmall}
        <span>Скачать всё</span>
    `;

    btn.onclick = () => {
        openBatchDownloadModal();
    };

    container.appendChild(btn);
    ymDebugLog('batch button injected:', kind, '->', String(container.className).slice(0, 80));
}

/* ==========================================================================
   Batch Queue Manager Modal
   ========================================================================== */

function openBatchDownloadModal() {
    if (document.getElementById('ym-ext-batch-modal')) return;

    // Коллекция и блоки «популярное» построены на карточках — строк
    // CommonTrack там нет вовсе, поэтому учитываем обе формы.
    const trackRows = Array.from(document.querySelectorAll(
        '[class*="CommonTrack_root"], [class*="TrackPlaylist_track"], [class*="d-track "], .d-track, ' +
        '[class*="HorizontalCardContainer_root"], [class*="EntityCard_root"]'
    ));
    const trackItems = [];

    trackRows.forEach(row => {
        const meta = trackMetaForRow(row);
        if (!meta) return;
        if (trackItems.some((x) => x.trackId === meta.trackId)) return;
        trackItems.push({
            albumId: meta.albumId,
            trackId: meta.trackId,
            title: meta.title || row.getAttribute('aria-label') || 'Трек'
        });
    });

    if (trackItems.length === 0) {
        showToast({
            title: "Треки не найдены",
            artist: "Откройте страницу альбома или плейлиста",
            statusText: "В списке нет доступных треков",
            progress: 100,
            state: 'error',
            duration: 3500
        });
        return;
    }

    const modal = document.createElement('div');
    modal.id = 'ym-ext-batch-modal';
    modal.innerHTML = `
        <div class="ym-batch-box">
            <div class="ym-batch-header">
                <div class="ym-batch-title">Пакетное скачивание</div>
                <button class="ym-batch-close" id="ymBatchClose">&times;</button>
            </div>
            <div>Найдено треков для загрузки: <strong>${trackItems.length}</strong></div>
            <div class="ym-batch-progress" style="display:none;" id="ymBatchProgressBlock">
                <div class="ym-batch-progress-text">
                    <span id="ymBatchStatus">Загрузка...</span>
                    <span id="ymBatchCount">0 / ${trackItems.length}</span>
                </div>
                <div class="ym-batch-bar">
                    <div class="ym-batch-bar-fill" id="ymBatchBarFill"></div>
                </div>
            </div>
            <div class="ym-batch-failed" id="ymBatchFailed" style="display:none;"></div>
            <div class="ym-batch-footer">
                <button class="ym-batch-btn ym-batch-btn-cancel" id="ymBatchCancel">Отмена</button>
                <button class="ym-batch-btn ym-batch-btn-start" id="ymBatchStart">Начать (${trackItems.length} треков)</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const startBtn = document.getElementById('ymBatchStart');
    const cancelBtn = document.getElementById('ymBatchCancel');
    const progressBlock = document.getElementById('ymBatchProgressBlock');
    const statusEl = document.getElementById('ymBatchStatus');
    const countEl = document.getElementById('ymBatchCount');
    const barFill = document.getElementById('ymBatchBarFill');
    const failedEl = document.getElementById('ymBatchFailed');

    let isRunning = false;
    let batchCancelled = false;

    const closeModal = () => {
        batchCancelled = true;
        modal.remove();
    };
    document.getElementById('ymBatchClose').onclick = closeModal;
    cancelBtn.onclick = () => {
        if (isRunning) {
            // «Стоп»: воркеры докачивают текущее и останавливаются, модалка
            // показывает итог — закрытие только после завершения прогона.
            batchCancelled = true;
            cancelBtn.disabled = true;
            cancelBtn.textContent = 'Останавливаем…';
            statusEl.textContent = 'Останавливаем после текущих треков…';
        } else {
            closeModal();
        }
    };

    // Пул воркеров (v1.7.0): 3 трека параллельно вместо строго последовательной
    // очереди с паузой 1.2 c. Скачивание идёт тихо (silent) — прогресс ведёт
    // модалка; упавшие собираются в список с кнопкой повтора.
    const CONCURRENCY = 3;

    const runBatch = async (items) => {
        if (isRunning || !items.length) return;
        isRunning = true;
        batchCancelled = false;

        const total = items.length;
        const queue = [...items];
        const failedItems = [];
        let doneCount = 0;
        let okCount = 0;

        startBtn.style.display = 'none';
        cancelBtn.disabled = false;
        cancelBtn.textContent = 'Стоп';
        progressBlock.style.display = 'flex';
        failedEl.style.display = 'none';
        failedEl.textContent = '';

        const renderProgress = (currentTitle) => {
            if (!document.getElementById('ym-ext-batch-modal')) return;
            if (currentTitle && !batchCancelled) statusEl.textContent = `Загрузка: ${currentTitle}`;
            countEl.textContent = `${doneCount} / ${total}` + (okCount ? ` • готово ${okCount}` : '');
            barFill.style.width = `${total ? Math.round((doneCount / total) * 100) : 0}%`;
        };
        renderProgress(null);

        const worker = async () => {
            while (queue.length && !batchCancelled) {
                if (!document.getElementById('ym-ext-batch-modal')) return;
                const item = queue.shift();
                renderProgress(item.title);
                let success = false;
                try {
                    success = await downloadTrackWithMetadata(item.trackId, item.albumId, item.title, null, { silent: true });
                } catch (err) {
                    console.warn(`Ошибка скачивания [${item.title}]:`, err);
                }
                doneCount++;
                if (success) okCount++; else failedItems.push(item);
                renderProgress(null);
                // Короткая передышка между треками одного воркера против rate limit.
                await new Promise(r => setTimeout(r, 300));
            }
        };

        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));
        isRunning = false;

        if (!document.getElementById('ym-ext-batch-modal')) return;

        if (failedItems.length) {
            const names = failedItems.slice(0, 5).map((i) => i.title).join(', ');
            const extra = failedItems.length > 5 ? ` и ещё ${failedItems.length - 5}` : '';
            failedEl.textContent = `Не удалось: ${names}${extra}`;
            failedEl.style.display = 'block';
        }

        if (batchCancelled) {
            statusEl.textContent = `Остановлено: готово ${okCount} из ${total}` + (failedItems.length ? `, упало ${failedItems.length}` : '');
        } else if (failedItems.length) {
            statusEl.textContent = `Готово: ${okCount} из ${total}, не удалось: ${failedItems.length}`;
        } else {
            statusEl.textContent = 'Все треки успешно загружены!';
        }
        countEl.textContent = `${doneCount} / ${total}`;
        barFill.style.width = `${total ? Math.round((doneCount / total) * 100) : 0}%`;

        cancelBtn.disabled = false;
        cancelBtn.textContent = 'Закрыть';

        if (failedItems.length && !batchCancelled) {
            startBtn.textContent = `Повторить упавшие (${failedItems.length})`;
            startBtn.style.display = '';
            startBtn.onclick = () => runBatch(failedItems);
        } else if (!failedItems.length && !batchCancelled) {
            setTimeout(closeModal, 2000);
        }
    };

    startBtn.onclick = () => runBatch(trackItems);
}

// SPA Routing Observer
const observer = new MutationObserver(() => {
    injectDownloadButton();
    injectListDownloadButtons();
    injectUniversalLinkButtons();
    injectMetaButtons();
    injectVibePlayerButton();
    injectBatchHeaderButton();
});

observer.observe(document.body, { childList: true, subtree: true });

// Initial injection run
injectDownloadButton();
injectListDownloadButtons();
injectUniversalLinkButtons();
injectMetaButtons();
injectVibePlayerButton();
injectBatchHeaderButton();

// Периодический проход для строк из сетевого индекса (волна подгружает треки лениво)
setInterval(injectMetaButtons, 2000);
