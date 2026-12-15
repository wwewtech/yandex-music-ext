/**
 * Yandex Music Downloader — Background Service Worker (Manifest V3)
 */

importScripts('md5.js');

const SALT = 'XGRlBW9FXlekgbPrRHuSiA';
const V2_HMAC_KEY = 'p93jhgh689SBReK6ghtw62';
const V2_CODECS = 'flac,flac-mp4,mp3,aac,he-aac,aac-mp4,he-aac-mp4';
const API_HEADERS = {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Yandex-Music-Client': 'YandexMusicWebNext/1.0.0',
    'Origin': 'https://music.yandex.ru',
    'Referer': 'https://music.yandex.ru/'
};

// GitHub update-check constants.
const GITHUB_REPO = 'wwewtech/yandex-music-ext';
const GITHUB_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const UPDATE_CACHE_KEY = 'ymUpdateInfo';
const UPDATE_DISMISS_KEY = 'ymUpdateDismissedVersion';
const UPDATE_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 часа

chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install') {
        chrome.storage.local.set({
            embedTags: true,
            toasts: true,
            filenamePattern: 'artist-title',
            saveAs: false,
            qualityPreference: 'best'
        });
    }
    // При любой установке/обновлении запланировать периодическую проверку обновлений.
    try {
        chrome.alarms.clearAll(() => {
            chrome.alarms.create('ymUpdateCheck', { periodInMinutes: 240 });
        });
    } catch (_) {}

    // Контекстное меню на страницах Яндекс Музыки (v1.7.0): правый клик по
    // строке трека → «Скачать трек». Метаданные строки контент-скрипт
    // запоминает сам по событию contextmenu.
    if (chrome.contextMenus) {
        try {
            chrome.contextMenus.removeAll(() => {
                chrome.contextMenus.create({
                    id: 'ym-download-track',
                    title: 'Скачать трек',
                    contexts: ['all'],
                    documentUrlPatterns: ['*://music.yandex.ru/*']
                });
            });
        } catch (_) {}
    }
});

function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

async function makeV2Sign(ts, trackId, quality, variant = 'web') {
    const codecsNoSep = V2_CODECS.replace(/,/g, '');
    let msg;
    if (variant === 'marshal') {
        msg = `${trackId}${ts}`;
    } else if (variant === 'web-alt') {
        msg = `${trackId}${ts}${quality}${codecsNoSep}encraw`;
    } else {
        msg = `${ts}${trackId}${quality}${codecsNoSep}encraw`;
    }

    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        'raw',
        enc.encode(V2_HMAC_KEY),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
    const b64 = bytesToBase64(new Uint8Array(sig));
    return variant === 'marshal' ? b64 : b64.slice(0, -1);
}

async function decryptEncraw(data, hexKey) {
    if (!hexKey) return data;
    const keyBytes = new Uint8Array(hexKey.length / 2);
    for (let i = 0; i < keyBytes.length; i++) {
        keyBytes[i] = parseInt(hexKey.substr(i * 2, 2), 16);
    }
    const cryptoKey = await crypto.subtle.importKey(
        'raw', keyBytes, { name: 'AES-CTR' }, false, ['decrypt']
    );
    const counter = new Uint8Array(16);
    const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-CTR', counter, length: 128 },
        cryptoKey,
        data
    );
    return new Uint8Array(decrypted);
}

function detectContainer(bytes) {
    if (!bytes || bytes.length < 12) return 'unknown';
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'm4a';
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'mp3';
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
    return 'unknown';
}

function extForContainer(container, codec) {
    const c = String(codec || '').toLowerCase();
    if (container === 'flac' || c.includes('flac')) return 'flac';
    if (container === 'm4a' || c.includes('aac') || c.includes('mp4')) return 'm4a';
    if (container === 'mp3' || c.includes('mp3')) return 'mp3';
    return 'mp3';
}

async function getToken(request) {
    if (request && request.token) return String(request.token);

    // Самый надёжный источник: обмен cookie-сессии на OAuth-токен. Даёт доступ
    // к ПОЛНОМУ треку без воспроизведения (перехват токена из трафика требует
    // запущенного плеера, а cookie есть всегда).
    const exchanged = await getSessionToken();
    if (exchanged) return exchanged;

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

/* ==========================================================================
   OAuth-токен из cookie-сессии (grant_type=sessionid)
   Яндекс отдаёт полный трек по /download-info только авторизованному запросу.
   Веб-клиент авторизуется cookie, а API ждёт OAuth. Поэтому меняем cookie
   сессии на токен через oauth.yandex.ru — это работает с обычным логином в
   браузере и не требует запускать воспроизведение.
   ========================================================================== */

// Опубликованные shared-реквизиты клиента (как в Cassette/нативных клиентах).
const OAUTH_CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d';
const OAUTH_CLIENT_SECRET = '53bc75238f0c4d08a118e51fe9203300';
const OAUTH_TOKEN_URL = 'https://oauth.yandex.ru/token';
const SESSION_TOKEN_KEY = 'ymSessionToken';
let sessionTokenMemory = { token: '', at: 0 };

function readSessionTokenFromStorage() {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get([SESSION_TOKEN_KEY], (items) => {
                const entry = items && items[SESSION_TOKEN_KEY];
                resolve(entry && entry.token ? entry : null);
            });
        } catch (_) {
            resolve(null);
        }
    });
}

function writeSessionTokenToStorage(token) {
    sessionTokenMemory = { token, at: Date.now() };
    try {
        chrome.storage.local.set({ [SESSION_TOKEN_KEY]: { token, at: Date.now() } });
    } catch (_) {}
}

/** Токен по cookie-сессии; кэш на 6 часов. '' если не удалось. */
async function getSessionToken() {
    const fresh = sessionTokenMemory.token && Date.now() - sessionTokenMemory.at < 6 * 60 * 60 * 1000;
    if (fresh) return sessionTokenMemory.token;

    const stored = await readSessionTokenFromStorage();
    if (stored && Date.now() - stored.at < 6 * 60 * 60 * 1000) {
        sessionTokenMemory = { token: stored.token, at: stored.at };
        return stored.token;
    }

    const token = await exchangeSessionForToken();
    if (token) writeSessionTokenToStorage(token);
    return token;
}

/** POST /token с grant_type=sessionid и текущими cookie Яндекса. */
async function exchangeSessionForToken() {
    try {
        const cookies = await chrome.cookies.getAll({ domain: 'yandex.ru' });
        if (!cookies || !cookies.length) return '';
        if (!cookies.some((c) => c.name === 'Session_id')) return ''; // не залогинен

        const cookieHeader = cookies
            .filter((c) => c.name === 'Session_id' || c.name === 'sessionid2' || c.name === 'yandex_login')
            .map((c) => `${c.name}=${c.value}`)
            .join('; ');

        const body = new URLSearchParams({
            grant_type: 'sessionid',
            client_id: OAUTH_CLIENT_ID,
            client_secret: OAUTH_CLIENT_SECRET,
            host: 'oauth.yandex.ru'
        });

        const res = await fetch(OAUTH_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookieHeader },
            body
        });
        if (!res.ok) return '';
        const json = await res.json();
        return json && typeof json.access_token === 'string' ? json.access_token : '';
    } catch (_) {
        return '';
    }
}

/** Сбрасывает кэш токена (при 401/403 от API). */
async function dropSessionToken() {
    sessionTokenMemory = { token: '', at: 0 };
    try {
        chrome.storage.local.remove(SESSION_TOKEN_KEY);
    } catch (_) {}
}

function authedHeaders(token) {
    // Authorization опционален: веб-клиент авторизуется cookie, токен — бонус
    // (открывает мобильные битрейты/FLAC в /download-info).
    const h = { ...API_HEADERS };
    if (token) h['Authorization'] = 'OAuth ' + token;
    return h;
}

/* ==========================================================================
   v1.5.0: проверка обновлений через GitHub API
   ========================================================================== */

async function readUpdateCache() {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get([UPDATE_CACHE_KEY], (items) => {
                resolve((items && items[UPDATE_CACHE_KEY]) || null);
            });
        } catch (_) {
            resolve(null);
        }
    });
}

async function writeUpdateCache(entry) {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.set({ [UPDATE_CACHE_KEY]: entry }, () => resolve());
        } catch (_) {
            resolve();
        }
    });
}

async function readDismissedVersion() {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get([UPDATE_DISMISS_KEY], (items) => {
                resolve((items && items[UPDATE_DISMISS_KEY]) || '');
            });
        } catch (_) {
            resolve('');
        }
    });
}

function normalizeVersion(v) {
    return String(v || '').replace(/^v/, '').trim();
}

/**
 * Запрос последнего релиза из GitHub API. GitHub требует без куки
 * (credentials: omit) и своего User-Agent, поэтому не используем fetchJson.
 */
async function fetchGitHubLatest() {
    const res = await fetch(GITHUB_API, {
        credentials: 'omit',
        headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'YandexMusicDownloader-extension'
        }
    });
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    const payload = await res.json();
    return {
        tagName: payload.tag_name || '',
        releaseUrl: payload.html_url || '',
        releaseNotes: payload.body || '',
        publishedAt: payload.published_at || ''
    };
}

/**
 * Проверить наличие обновления. Возвращает {latestVersion, releaseUrl,
 * releaseNotes, checkedAt, error?}. latestVersion без ведущей 'v'.
 */
async function checkGitHubUpdate(force = false) {
    const now = Date.now();
    if (!force) {
        const cached = await readUpdateCache();
        if (cached && cached.latestVersion && cached.checkedAt &&
            (now - Number(cached.checkedAt)) < UPDATE_CACHE_TTL_MS) {
            return cached;
        }
    }
    let result;
    try {
        const release = await fetchGitHubLatest();
        const latest = normalizeVersion(release.tagName);
        result = {
            latestVersion: latest,
            releaseUrl: release.releaseUrl,
            releaseNotes: release.releaseNotes,
            checkedAt: now,
            error: null
        };
    } catch (err) {
        result = {
            latestVersion: '',
            releaseUrl: '',
            releaseNotes: '',
            checkedAt: now,
            error: String(err && err.message ? err.message : err)
        };
    }
    await writeUpdateCache(result);
    return result;
}

/**
 * Ответ на действие popup get_update_info.
 * Сравнивает версию манифеста с кэшированной/latest из GitHub.
 */
async function getUpdateInfo() {
    const currentVersion = normalizeVersion(chrome.runtime.getManifest().version);
    let info = await readUpdateCache();
    if (!info || info.checkedAt == null ||
        (Date.now() - Number(info.checkedAt)) >= UPDATE_CACHE_TTL_MS) {
        info = await checkGitHubUpdate(true);
    }
    const latest = normalizeVersion(info.latestVersion || '');
    const dismissed = await readDismissedVersion();
    const updateAvailable = Boolean(latest) &&
        latest !== currentVersion &&
        normalizeVersion(dismissed) !== latest;
    return {
        updateAvailable,
        currentVersion,
        latestVersion: latest || info.latestVersion || '',
        releaseUrl: info.releaseUrl || '',
        releaseNotes: info.releaseNotes || '',
        checkedAt: info.checkedAt || 0,
        error: info.error || null
    };
}

/* ---- Offscreen document: единственное место в MV3 с URL.createObjectURL ---- */

async function ensureOffscreenDocument() {
    try {
        if (await chrome.offscreen.hasDocument()) return;
    } catch (_) {}
    try {
        await chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: ['BLOBS'],
            justification: 'Создание blob-ссылок для скачивания аудиофайлов'
        });
    } catch (e) {
        if (!/already exists|single/i.test(String(e && e.message))) throw e;
    }
}

function offscreenRequest(payload) {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ target: 'offscreen', ...payload }, (resp) => {
            if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
            else resolve(resp || {});
        });
    });
}

/**
 * Скачивание байтов файла: offscreen создаёт Blob-ссылку (в SW createObjectURL
 * недоступен), а саму загрузку выполняет background через chrome.downloads —
 * в offscreen-документе API chrome.downloads недоступен.
 */
async function downloadBytesAsFile(bytesBase64, filename, mime, saveAs) {
    await ensureOffscreenDocument();

    const made = await offscreenRequest({ action: 'make_blob_url', bytesBase64, mime });
    if (made.error) return { error: made.error };
    if (!made.blobUrl) return { error: 'offscreen не вернул blob-ссылку' };

    const safeFilename = String(filename || 'track.mp3').replace(/[\\/:*?"<>|]/g, '_').trim();

    const result = await new Promise((resolve) => {
        chrome.downloads.download({
            url: made.blobUrl,
            filename: safeFilename,
            saveAs: Boolean(saveAs)
        }, (downloadId) => {
            if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
            else resolve({ downloadId, filename: safeFilename });
        });
    });

    // Отзываем ссылку позже (файл должен успеть сохраниться на диск).
    setTimeout(() => {
        offscreenRequest({ action: 'revoke_blob_url', blobUrl: made.blobUrl });
    }, 120000);

    return result;
}

async function fetchJson(url, useCredentials = true, extraHeaders = null) {
    const res = await fetch(url, {
        credentials: useCredentials ? 'include' : 'omit',
        headers: extraHeaders ? { ...API_HEADERS, ...extraHeaders } : API_HEADERS
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
    }
    try {
        return JSON.parse(text);
    } catch (_) {
        throw new Error(`Ответ не JSON: ${text.slice(0, 120)}`);
    }
}

async function fetchText(url, useCredentials = true, extraHeaders = null) {
    const res = await fetch(url, {
        credentials: useCredentials ? 'include' : 'omit',
        headers: { ...API_HEADERS, ...(extraHeaders || {}), 'Accept': '*/*' }
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return text;
}

function parseDownloadInfo(payload) {
    if (!payload) return null;
    const info = payload.result?.downloadInfo || payload.downloadInfo || payload.result || payload;
    if (!info || typeof info !== 'object') return null;

    const url = info.url || (Array.isArray(info.urls) && info.urls[0]) || null;
    if (!url || typeof url !== 'string') return null;

    return {
        url: normalizeStreamUrl(url),
        key: info.key || info.decryptionKey || null,
        transport: info.transport || '',
        codec: info.codec || '',
        size: info.size || 0,
        bitrate: info.bitrate || info.bitrateInKbps || 0
    };
}

function normalizeStreamUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        parsed.searchParams.delete('seg');
        parsed.searchParams.delete('bufSize');
        parsed.searchParams.delete('t');
        return parsed.toString();
    } catch (_) {
        return rawUrl;
    }
}

function buildGetMp3Url(xmlOrJson) {
    let host, path, ts, s;
    if (typeof xmlOrJson === 'object') {
        host = xmlOrJson.host;
        path = xmlOrJson.path;
        ts = xmlOrJson.ts;
        s = xmlOrJson.s;
    } else {
        host = xmlOrJson.match(/<host>(.*?)<\/host>/)?.[1];
        path = xmlOrJson.match(/<path>(.*?)<\/path>/)?.[1];
        ts = xmlOrJson.match(/<ts>(.*?)<\/ts>/)?.[1];
        s = xmlOrJson.match(/(.*?)<\/s>/)?.[1];
    }
    if (!host || !path || ts == null || s == null || typeof md5 !== 'function') return null;
    const sign = md5(SALT + path.substring(1) + s);
    return `https://${host}/get-mp3/${sign}/${ts}${path}`;
}

/* ---- Выбор качества ------------------------------------------------------
   Настройка пользователя (popup → content → сюда):
     'best'  — максимум: FLAC, если отдаётся, иначе MP3 320;
     'mp3'   — MP3 320 (файлы заметно компактнее FLAC);
     'small' — компактный AAC.
   Выбор делается только API-стратегиями: никаких кликов по плееру и
   «прогревов» воспроизведения ради качества больше нет. */
const QUALITY_PREFERENCES = ['best', 'mp3', 'small'];

function normalizeQualityPreference(pref) {
    return QUALITY_PREFERENCES.includes(pref) ? pref : 'best';
}

/** Оценка качества варианта: чем выше, тем лучше (для best/mp3). */
function streamRank(info) {
    if (!info) return -1;
    const codec = String(info.codec || '').toLowerCase();
    let base;
    if (codec === 'flac') base = 5000;
    else if (codec.includes('flac')) base = 4000;
    else if (codec.includes('mp3')) base = 3000;
    else if (codec.includes('he-aac')) base = 1000;
    else base = 2000; // aac / aac-mp4
    return base + Math.min(Number(info.bitrate || info.bitrateInKbps || 0), 2000) / 10;
}

/** Оценка варианта с учётом предпочтения ('small' ценит AAC выше MP3/FLAC). */
function preferenceScore(info, pref) {
    if (!info) return -1;
    if (pref !== 'small') return streamRank(info);
    const codec = String(info.codec || '').toLowerCase();
    let base;
    if (codec.includes('aac')) base = 3000;
    else if (codec.includes('mp3')) base = 2000;
    else if (codec.includes('flac')) base = 1000;
    else base = 500;
    return base + Math.min(Number(info.bitrate || info.bitrateInKbps || 0), 2000) / 10;
}

/** Достигнут ли вариант именно того, что выбрал пользователь. */
function infoMeetsPreference(info, pref) {
    if (!info) return false;
    const codec = String(info.codec || '').toLowerCase();
    if (pref === 'mp3') return codec.includes('mp3');
    if (pref === 'small') return codec.includes('aac');
    return codec.includes('flac'); // 'best'
}

function pickBestStream(items, preference = 'best') {
    if (!Array.isArray(items) || !items.length) return null;
    const pref = normalizeQualityPreference(preference);
    const norm = (v) => String(v || '').toLowerCase();
    const byBitrateDesc = (a, b) => (b.bitrateInKbps || b.bitrate || 0) - (a.bitrateInKbps || a.bitrate || 0);

    if (pref === 'small') {
        const aac = items.filter(i => norm(i.codec).includes('aac'));
        if (aac.length) return [...aac].sort(byBitrateDesc)[0];
        return [...items].sort((a, b) => (a.bitrateInKbps || a.bitrate || 0) - (b.bitrateInKbps || b.bitrate || 0))[0];
    }

    if (pref === 'mp3') {
        const mp3_320 = items.find(i => norm(i.codec) === 'mp3' && (i.bitrateInKbps === 320 || i.bitrate === 320));
        if (mp3_320) return mp3_320;
        const anyMp3 = items.find(i => norm(i.codec) === 'mp3');
        if (anyMp3) return anyMp3;
    }

    // 'best' (и запасной путь для 'mp3'): сначала по рангу кодека, затем битрейт.
    return [...items].sort((a, b) => preferenceScore(b, pref) - preferenceScore(a, pref))[0];
}

async function resolveViaGetFileInfoVariant(trackId, quality, token, variant) {
    const ts = Math.floor(Date.now() / 1000);
    const sign = await makeV2Sign(ts, trackId, quality, variant);
    const url = `https://api.music.yandex.ru/get-file-info?ts=${ts}&trackId=${encodeURIComponent(trackId)}` +
        `&quality=${encodeURIComponent(quality)}` +
        `&codecs=${encodeURIComponent(V2_CODECS)}` +
        `&transports=encraw&sign=${encodeURIComponent(sign)}`;

    const payload = await fetchJson(url, true, token ? { 'Authorization': 'OAuth ' + token } : null);
    return parseDownloadInfo(payload);
}

async function resolveViaGetFileInfo(trackId, quality, token) {
    const variants = ['web', 'marshal'];
    let lastError = null;

    for (const variant of variants) {
        try {
            const info = await resolveViaGetFileInfoVariant(trackId, quality, token, variant);
            if (info) return info;
        } catch (err) {
            lastError = err;
        }
    }

    throw lastError || new Error('get-file-info failed');
}

/**
 * V1: /tracks/{id}/download-info с cookie-авторизацией (+ OAuth-токен, если
 * перехвачен) — отдаёт ПОЛНЫЙ трек (не preview) в виде чистого MP3 без шифрования.
 * Одна конечная точка (хост .net или .ru).
 */
async function resolveViaDownloadInfoAuthedSingle(trackId, token, hostSuffix, preference = 'best') {
    const endpoint = `https://api.music.yandex${hostSuffix}/tracks/${encodeURIComponent(trackId)}/download-info`;
    const payload = await fetchJson(endpoint, true, authedHeaders(token));
    const items = Array.isArray(payload) ? payload : (payload.result || []);

    const fullItems = items.filter((i) => i && i.preview !== true);
    const targetItems = fullItems.length ? fullItems : items;
    const pick = pickBestStream(targetItems, preference);
    if (!pick?.downloadInfoUrl) return null;

    const sep = pick.downloadInfoUrl.includes('?') ? '&' : '?';
    const infoText = await fetchText(pick.downloadInfoUrl + sep + 'format=json', true, authedHeaders(token));
    let parsed;
    try {
        parsed = JSON.parse(infoText);
    } catch (_) {
        parsed = infoText;
    }
    const mp3Url = buildGetMp3Url(parsed);
    if (!mp3Url) return null;

    return {
        url: mp3Url,
        key: null,
        transport: 'raw',
        codec: pick.codec || 'mp3',
        size: 0,
        bitrate: pick.bitrateInKbps || pick.bitrate || 320,
        preview: pick.preview === true
    };
}

/**
 * V1 download-info с перебором хостов. Возвращает {info, previewOnly} для
 * обратной совместимости.
 */
async function resolveViaDownloadInfoAuthed(trackId, token, preference = 'best') {
    let previewOnly = false;
    for (const suffix of ['.net', '.ru']) {
        try {
            const info = await resolveViaDownloadInfoAuthedSingle(trackId, token, suffix, preference);
            if (info) {
                if (info.preview) previewOnly = true;
                return { info, previewOnly };
            }
        } catch (_) {}
    }
    return { info: null, previewOnly };
}

async function resolveViaSignedUrl(signedUrl) {
    const payload = await fetchJson(signedUrl, true);
    return parseDownloadInfo(payload);
}

async function fetchAudioBytes(url, key, expectedSize) {
    // Ретраи с backoff (v1.7.0): обрыв посреди загрузки или 5xx от CDN —
    // не повод хоронить всё скачивание, повторяем до 3 раз (0.6 c, 1.2 c).
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const res = await fetch(url, { credentials: 'omit' });
            if (!res.ok) throw new Error(`Загрузка аудио: HTTP ${res.status}`);

            let bytes = new Uint8Array(await res.arrayBuffer());
            if (key) {
                bytes = await decryptEncraw(bytes, key);
            }

            if (expectedSize > 0 && bytes.length < expectedSize * 0.5) {
                throw new Error(`Файл слишком короткий (${bytes.length} байт, ожидалось ~${expectedSize})`);
            }
            return bytes;
        } catch (err) {
            lastError = err;
            if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
            }
        }
    }
    throw lastError || new Error('Загрузка аудио не удалась');
}

async function downloadProcessedAudio(opts) {
    const bytes = await fetchAudioBytes(opts.url, opts.key || null, opts.expectedSize || 0);
    const container = detectContainer(bytes);
    const ext = extForContainer(container, opts.codec);
    let filename = (opts.filename || 'track').replace(/[\\/:*?"<>|]/g, '_').trim();
    filename = filename.replace(/\.[^.]+$/, '') + '.' + ext;

    const result = await downloadBytesAsFile(bytesToBase64(bytes), filename, 'application/octet-stream', Boolean(opts.saveAs));
    if (result.error) return { error: result.error };
    return { ...result, size: bytes.length, container, ext };
}

/**
 * Упорядоченная цепочка из 10+ стратегий получения ссылки на аудио.
 * Каждая попытка фиксируется как {strategy, url, error, ok}.
 *
 * Логика выбора (v1.6.1): вариант, совпадающий с настройкой качества
 * пользователя, принимается сразу. Подошедший, но не целевой вариант
 * (например MP3 при настройке «Максимум») остаётся запасным, и цепочка
 * доискивает целевой вариант только профильными стратегиями
 * (lossless/hq для best/mp3, nq для small), а не всеми подряд. FLAC
 * добывается API-вызовами get-file-info?quality=lossless — плеер для
 * качества больше не нужен и не дёргается.
 */
async function resolveTrackDownloadStrategies(trackId, signedUrl, token, sessionOauthToken, qualityPreference = 'best') {
    const preference = normalizeQualityPreference(qualityPreference);
    const attempts = [];

    const tryStrategy = async (name, url, fn) => {
        const started = Date.now();
        try {
            const info = await fn();
            if (info && info.url) {
                attempts.push({ strategy: name, url: info.url || url || '', error: null, ok: true, durationMs: Date.now() - started });
                return info;
            }
            attempts.push({ strategy: name, url: url || '', error: 'пустой результат', ok: false, durationMs: Date.now() - started });
            return null;
        } catch (err) {
            attempts.push({ strategy: name, url: url || '', error: String(err && err.message ? err.message : err), ok: false, durationMs: Date.now() - started });
            return null;
        }
    };

    const sameToken = !token || !sessionOauthToken || token === sessionOauthToken;

    const strategies = [
        // 0. OAuth-токен из cookie-сессии: работает на публичных страницах и не
        // требует запущенного воспроизведения. Первой — именно из-за этого.
        { name: 'session-token-download-info', url: `https://api.music.yandex.net/tracks/${trackId}/download-info`, run: () => resolveViaDownloadInfoAuthedSingle(trackId, sessionOauthToken, '.net', preference) },
        // 1. Подписанный URL, перехваченный из реального трафика страницы.
        { name: 'signed-page-url', url: signedUrl || null, run: () => signedUrl ? resolveViaSignedUrl(signedUrl) : Promise.reject(new Error('нет подписанного URL')) },
        // 2. V1 download-info на .net (авторизация через cookie сессии).
        //    Пропускается, когда токен тот же, что у стратегии 0 (дубль).
        ...(sameToken ? [] : [
            { name: 'download-info-dot-net', url: `https://api.music.yandex.net/tracks/${trackId}/download-info`, run: () => resolveViaDownloadInfoAuthedSingle(trackId, token, '.net', preference) }
        ]),
        // 3. V1 download-info на .ru (альтернативный хост).
        { name: 'download-info-dot-ru', url: `https://api.music.yandex.ru/tracks/${trackId}/download-info`, run: () => resolveViaDownloadInfoAuthedSingle(trackId, token, '.ru', preference) },
        // Lossless через get-file-info токеном из cookie-сессии — главный путь
        // к FLAC без плеера. Отдельные варианты нужны, когда токен сессии
        // отличается от перехваченного токена страницы.
        ...(sameToken ? [] : [
            { name: 'get-file-info-lossless-session-web', url: `https://api.music.yandex.ru/get-file-info?quality=lossless`, run: () => resolveViaGetFileInfoVariant(trackId, 'lossless', sessionOauthToken, 'web') },
            { name: 'get-file-info-lossless-session-marshal', url: `https://api.music.yandex.ru/get-file-info?quality=lossless`, run: () => resolveViaGetFileInfoVariant(trackId, 'lossless', sessionOauthToken, 'marshal') },
            { name: 'get-file-info-hq-session-web', url: `https://api.music.yandex.ru/get-file-info?quality=hq`, run: () => resolveViaGetFileInfoVariant(trackId, 'hq', sessionOauthToken, 'web') }
        ]),
        // get-file-info nq/hq/lossless — вариант sign 'web'.
        { name: 'get-file-info-nq-web', url: `https://api.music.yandex.ru/get-file-info?quality=nq`, run: () => resolveViaGetFileInfoVariant(trackId, 'nq', token, 'web') },
        { name: 'get-file-info-hq-web', url: `https://api.music.yandex.ru/get-file-info?quality=hq`, run: () => resolveViaGetFileInfoVariant(trackId, 'hq', token, 'web') },
        { name: 'get-file-info-lossless-web', url: `https://api.music.yandex.ru/get-file-info?quality=lossless`, run: () => resolveViaGetFileInfoVariant(trackId, 'lossless', token, 'web') },
        // get-file-info nq/hq/lossless — вариант sign 'marshal'.
        { name: 'get-file-info-nq-marshal', url: `https://api.music.yandex.ru/get-file-info?quality=nq`, run: () => resolveViaGetFileInfoVariant(trackId, 'nq', token, 'marshal') },
        { name: 'get-file-info-hq-marshal', url: `https://api.music.yandex.ru/get-file-info?quality=hq`, run: () => resolveViaGetFileInfoVariant(trackId, 'hq', token, 'marshal') },
        { name: 'get-file-info-lossless-marshal', url: `https://api.music.yandex.ru/get-file-info?quality=lossless`, run: () => resolveViaGetFileInfoVariant(trackId, 'lossless', token, 'marshal') },
        // get-file-info nq — вариант sign 'web-alt' (альтернативная схема подписи).
        { name: 'get-file-info-nq-web-alt', url: `https://api.music.yandex.ru/get-file-info?quality=nq`, run: () => resolveViaGetFileInfoVariant(trackId, 'nq', token, 'web-alt') }
    ];

    const logAttempts = () => {
        try {
            console.log('[ym-ext] resolve_track_download attempts:', JSON.stringify(attempts));
        } catch (_) {}
    };

    let fallbackInfo = null;   // полный трек, но не целевой кодек
    let previewInfo = null;    // последнее средство (контент отрежет по длительности)

    for (const s of strategies) {
        // Запасной вариант уже есть — доискиваем целевой только профильными
        // стратегиями, чтобы не гонять всю цепочку зря.
        if (fallbackInfo) {
            const profiled = preference === 'small' ? /nq/.test(s.name) : /lossless|hq/.test(s.name);
            if (!profiled) continue;
        }

        const info = await tryStrategy(s.name, s.url, s.run);
        if (!info) continue;

        if (info.preview === true) {
            if (!previewInfo) previewInfo = info;
            continue;
        }

        if (infoMeetsPreference(info, preference)) {
            logAttempts();
            return { info, attempts };
        }

        if (!fallbackInfo || preferenceScore(info, preference) > preferenceScore(fallbackInfo, preference)) {
            fallbackInfo = info;
        }
    }

    if (fallbackInfo || previewInfo) {
        logAttempts();
        return { info: fallbackInfo || previewInfo, attempts };
    }

    // Не удалось ни одной стратегией — формируем ошибку.
    const failed = attempts.filter(a => !a.ok);

    // Диагностика причины: 403/no-rights/not-allowed от API говорят, что у
    // запроса нет доступа к полному треку (не залогинены / нет Плюса /
    // только превью). «Нейтральные» сбои (нет подписанного URL со страницы,
    // пустой результат) не опровергают эту версию. Любая иная ошибка
    // (сеть, 5xx и т.п.) — верим сырой диагностике.
    const isAuthError = (e) => /HTTP 403|no-rights|not-allowed|превью/i.test(e);
    const isNeutralError = (e) => !e || /нет подписанного URL|пустой результат/i.test(e);
    const authBlocked = failed.length > 0
        && failed.some(a => isAuthError(String(a.error || '')))
        && failed.every(a => isAuthError(String(a.error || '')) || isNeutralError(String(a.error || '')));

    if (authBlocked) {
        throw new Error('Не удалось получить ссылку на трек: доступ запрещён (403). '
            + 'Трек доступен только как 30-секундное превью либо нужна подписка Плюс. '
            + 'Убедитесь, что вы залогинены на music.yandex.ru и у аккаунта есть Плюс.');
    }

    const dump = failed.map(a => `${a.strategy}: ${a.error}`).join('; ');
    throw new Error(`Не удалось получить ссылку на трек ни одним из ${attempts.length} способов. ${dump}`);
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'download') {
        const safeFilename = (request.filename || 'track').replace(/[\\/:*?"<>|]/g, '_').trim();
        chrome.downloads.download({
            url: request.url,
            filename: `${safeFilename}.mp3`,
            saveAs: Boolean(request.saveAs)
        }, (downloadId) => {
            if (chrome.runtime.lastError) sendResponse({ error: chrome.runtime.lastError.message });
            else sendResponse({ downloadId });
        });
        return true;
    }

    if (request.action === 'fetch_json') {
        fetchJson(request.url, request.credentials !== false)
            .then(json => sendResponse({ json }))
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'fetch_text') {
        fetchText(request.url, request.credentials !== false)
            .then(text => sendResponse({ text }))
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'fetch_data_url') {
        fetch(request.url, { credentials: 'omit' })
            .then(res => {
                if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
                return res.blob();
            })
            .then(blob => {
                const reader = new FileReader();
                reader.onloadend = () => sendResponse({ dataUrl: reader.result });
                reader.onerror = () => sendResponse({ error: 'Blob conversion failed' });
                reader.readAsDataURL(blob);
            })
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'get_update_info') {
        (async () => {
            try {
                const info = await getUpdateInfo();
                sendResponse(info);
            } catch (err) {
                sendResponse({ error: String(err && err.message ? err.message : err) });
            }
        })();
        return true;
    }

    if (request.action === 'resolve_track_download') {
        (async () => {
            const trackId = String(request.trackId);
            const signedUrl = request.signedUrl || null;
            // getToken() сам сначала берёт OAuth-токен из cookie-сессии, что
            // даёт полный трек без воспроизведения.
            const token = await getToken(request);
            const qualityPreference = normalizeQualityPreference(request.qualityPreference);

            const { info, attempts } = await resolveTrackDownloadStrategies(trackId, signedUrl, token, token, qualityPreference);
            if (!info) await dropSessionToken(); // возможно, токен протух
            sendResponse({ info, attempts });
        })()
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'fetch_track_bytes') {
        fetchAudioBytes(request.url, request.key || null, request.expectedSize || 0)
            .then(bytes => {
                const container = detectContainer(bytes);
                sendResponse({
                    bytes: bytesToBase64(bytes),
                    size: bytes.length,
                    container,
                    ext: extForContainer(container, request.codec)
                });
            })
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'download_bytes') {
        downloadBytesAsFile(request.bytesBase64, request.filename, request.mime, Boolean(request.saveAs))
            .then(result => sendResponse(result))
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'download_track_audio') {
        downloadProcessedAudio(request)
            .then(result => sendResponse(result))
            .catch(err => sendResponse({ error: err.message || String(err) }));
        return true;
    }

    if (request.action === 'check_update') {
        (async () => {
            try {
                const info = await checkGitHubUpdate(true);
                const currentVersion = normalizeVersion(chrome.runtime.getManifest().version);
                const latest = normalizeVersion(info.latestVersion || '');
                sendResponse({ updateAvailable: latest !== currentVersion && !!latest, ...info });
            } catch (err) {
                sendResponse({ error: String(err && err.message ? err.message : err) });
            }
        })();
        return true;
    }
});

/* ---- Контекстное меню и горячая клавиша (v1.7.0) ------------------------ */
if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
        if (!info || info.menuItemId !== 'ym-download-track' || !tab || !tab.id) return;
        chrome.tabs.sendMessage(tab.id, { action: 'download_context_track' }).catch(() => {});
    });
}

if (chrome.commands && chrome.commands.onCommand) {
    chrome.commands.onCommand.addListener(async (command) => {
        if (command !== 'download-current-track') return;
        try {
            const tabs = await chrome.tabs.query({ url: '*://music.yandex.ru/*', active: true });
            const target = (tabs && tabs.find((t) => t.active)) || (tabs && tabs[0]);
            if (target) await chrome.tabs.sendMessage(target.id, { action: 'download_current_player_track' });
        } catch (_) {}
    });
}

chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === 'ymUpdateCheck') {
        checkGitHubUpdate(true).catch(() => {});
    }
});
