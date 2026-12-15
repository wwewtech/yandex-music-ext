'use strict';
/**
 * Живая проверка v1.6.1: скачивание кликом по кнопке В СТРОКЕ трека,
 * без воспроизведения. Скрипт специально НЕ нажимает Play (и расширение
 * с v1.6.1 не имеет права это делать само):
 *   - до клика и после скачивания проверяем, что нет кнопки «Пауза» и ни
 *     один <audio> не играет;
 *   - ждём файл в YM_DL_DIR и проверяем его ffprobe'ом (длительность,
 *     кодек, теги) — полный трек, а не 30-секундное превью.
 *
 * Запуск: браузер с загруженным расширением должен быть поднят на YM_CDP_PORT
 * (Edge/Chromium/Chrome for Testing, см. test_surfaces.js), профиль залогинен.
 *   YM_DL_DIR=<папка> YM_CDP_PORT=9224 YM_PAGE_URL=https://music.yandex.ru/album/43177815 node scripts/test_download_no_play.js
 * YM_PAGE_URL по умолчанию — альбом из surface-тестов; для плейлиста:
 *   YM_PAGE_URL=https://music.yandex.ru/users/<login>/playlists/3
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.YM_CDP_PORT || 9224);
const OUT = process.env.YM_DL_DIR;
const PAGE_URL = process.env.YM_PAGE_URL || 'https://music.yandex.ru/album/43177815';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
    console.error('[FAIL]', msg);
    process.exit(1);
}
function ok(msg) { console.log('[OK]', msg); }

async function main() {
    if (!OUT) fail('YM_DL_DIR не задан');
    fs.mkdirSync(OUT, { recursive: true });
    for (const f of fs.readdirSync(OUT)) fs.unlinkSync(path.join(OUT, f));

    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const pageTab = tabs.find((t) => t.type === 'page' && /music\.yandex/.test(t.url));
    if (!pageTab) fail(`нет вкладки music.yandex на порту ${PORT}`);

    const ws = new WebSocket(pageTab.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const logs = [];
    const ctxs = [];
    ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
        if (m.method === 'Runtime.executionContextCreated') ctxs.push(m.params.context);
        if (m.method === 'Runtime.consoleAPICalled') {
            logs.push(m.params.args.map((a) => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ').slice(0, 260));
        }
        if (m.method === 'Runtime.exceptionThrown') {
            logs.push('[EXC] ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text || '').slice(0, 300));
        }
    };
    const call = (method, params) => new Promise((res) => {
        const mid = ++id;
        pending.set(mid, res);
        ws.send(JSON.stringify({ id: mid, method, params }));
    });
    await new Promise((r) => { ws.onopen = r; });
    await call('Runtime.enable');
    await call('Page.enable');
    await call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT, eventsEnabled: true }).catch(() => {});

    const ev = async (expr) => {
        const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        return r && r.result ? r.result.value : undefined;
    };
    const playbackState = () => ev(`(() => {
        const pauseBtn = !!document.querySelector('button[aria-label*="Пауза"]');
        const playingAudio = Array.from(document.querySelectorAll('audio'))
            .filter((a) => !a.paused && a.currentTime > 0).length;
        return { pauseBtn, playingAudio };
    })()`);

    // 1. Открываем страницу со списком треков. Play НЕ нажимаем.
    await call('Page.navigate', { url: PAGE_URL });
    console.log('page:', PAGE_URL);

    let listButtons = 0;
    for (let i = 0; i < 40 && !listButtons; i++) {
        await sleep(750);
        listButtons = await ev(`document.querySelectorAll('.ym-ext-list-download-btn').length`) || 0;
    }
    if (!listButtons) fail('кнопки в строках треков не появились (расширение не загрузилось или нет залогиненного профиля)');
    ok(`кнопок в строках: ${listButtons}`);

    const before = await playbackState();
    console.log('playback before click:', JSON.stringify(before));
    if (before.pauseBtn || before.playingAudio > 0) fail('воспроизведение уже идёт до клика — тест невалиден');

    // 2. Клик по кнопке в строке трека в контексте расширения
    //    (onclick кнопки живёт в isolated world контент-скрипта).
    const extCtxs = ctxs.filter((c) => c.origin && c.origin.startsWith('chrome-extension'));
    if (!extCtxs.length) fail('контекст расширения не найден (расширение не загружено в браузер)');
    const extId = extCtxs[extCtxs.length - 1].id;

    const rowInfo = await call('Runtime.evaluate', {
        contextId: extId, returnByValue: true,
        expression: `(function(){
            var b = document.querySelector('.ym-ext-list-download-btn');
            if (!b) return 'NO LIST BUTTON';
            var row = b.closest('[class*="CommonTrack_root"], [class*="TrackPlaylist_track"], .d-track');
            return { title: row ? (row.getAttribute('aria-label') || row.textContent || '').slice(0, 80) : '' };
        })()`
    });
    console.log('row:', JSON.stringify(rowInfo && rowInfo.result ? rowInfo.result.value : rowInfo));

    const clickRes = await call('Runtime.evaluate', {
        contextId: extId, returnByValue: true,
        expression: `(function(){ var b = document.querySelector('.ym-ext-list-download-btn'); if (!b) return 'NO LIST BUTTON'; b.click(); return 'clicked'; })()`
    });
    const clickVal = clickRes && clickRes.result ? clickRes.result.value : '?';
    console.log('download click:', clickVal);
    if (clickVal !== 'clicked') fail('клик по кнопке не выполнен');

    // 3. Ждём тост успеха/ошибки и файл; следим, что воспроизведение не стартовало.
    let toast = null;
    let file = null;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        await sleep(1500);
        toast = await ev(`(() => {
            const el = document.querySelector('#ym-ext-toast-container .ym-status-msg');
            return el ? el.textContent : null;
        })()`);
        const files = fs.readdirSync(OUT).filter((f) => !f.endsWith('.crdownload'));
        if (files.length) file = path.join(OUT, files[0]);
        if (toast && /Ошибка/.test(toast)) break;
        if (file && toast && /Сохранено/.test(toast)) break;
        if (file && !toast) break;
    }

    const during = await playbackState();
    console.log('toast:', toast);
    console.log('playback after click:', JSON.stringify(during));
    if (during.pauseBtn || during.playingAudio > 0) {
        fail('ВОСПРОИЗВЕДЕНИЕ ЗАПУСТИЛОСЬ во время скачивания — v1.6.1 обещает обратное');
    }
    ok('воспроизведение не запускалось (нет кнопки «Пауза», нет играющего <audio>)');

    if (!file) {
        console.log('logs:', logs.filter((l) => /YM-DL|превью|Ошибка|ошиб/.test(l)).slice(-10).join('\n') || '(нет)');
        fail(toast && /Ошибка/.test(toast) ? `расширение сообщило ошибку: ${toast}` : 'файл не появился за 120с');
    }

    // 4. Проверяем файл: контейнер, размер, длительность и теги через ffprobe.
    const buf = fs.readFileSync(file);
    let container = 'unknown';
    if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) container = 'mp3(ID3)';
    else if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) container = 'm4a(ftyp)';
    else if (buf.subarray(0, 4).toString() === 'fLaC') container = 'flac';
    console.log('file:', path.basename(file), 'size:', buf.length, 'container:', container);
    if (buf.length < 1_000_000) fail(`файл слишком мал (${buf.length} байт) — похоже на превью`);

    let probe = null;
    try {
        const out = execFileSync('ffprobe', [
            '-v', 'error', '-show_format', '-show_streams', '-of', 'json', file
        ], { encoding: 'utf8', timeout: 30000 });
        probe = JSON.parse(out);
    } catch (e) {
        console.log('[WARN] ffprobe недоступен или не прочитал файл:', e.message);
    }
    if (probe) {
        const format = probe.format || {};
        const duration = Number(format.duration || 0);
        const audio = (probe.streams || []).find((s) => s.codec_type === 'audio');
        const tags = format.tags || {};
        console.log('ffprobe:', JSON.stringify({
            duration: Math.round(duration),
            codec: audio && audio.codec_name,
            bitrate: format.bit_rate,
            title: tags.title, artist: tags.artist, album: tags.album
        }));
        if (!(duration > 60)) fail(`длительность ${Math.round(duration)}с <= 60с — это превью, а не полный трек`);
        ok(`полный трек: ${Math.round(duration)}с, кодек ${(audio && audio.codec_name) || '?'}`);
        if (tags.title) ok(`тег title: ${tags.title}`);
        else console.log('[WARN] тег title не найден ffprobe (контейнер может хранить иначе)');
    }

    // Декодирование без ошибок — файл не битый.
    try {
        execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'],
            { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
        ok('ffmpeg декодирует файл без ошибок');
    } catch (e) {
        fail('ffmpeg не смог декодировать файл: ' + (e.stderr || e.message));
    }

    console.log('\nRESULT: OK — скачивание из списка без воспроизведения работает');
    ws.close();
    process.exit(0);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
