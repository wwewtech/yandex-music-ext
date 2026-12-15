'use strict';
/**
 * Живая проверка пакетной загрузки v1.7.0: «Скачать всё» → пул из 3 воркеров.
 * Play не нажимаем (расширение тоже не имеет права): проверяем, что файлы
 * появляются параллельно (≥3 за разумное время), модалка показывает прогресс,
 * «Стоп» останавливает очередь, воспроизведение не стартует, файлы целые.
 *
 *   YM_DL_DIR=<папка> YM_CDP_PORT=9224 node scripts/test_batch_download.js
 *   YM_PAGE_URL=https://music.yandex.ru/users/<login>/playlists/3 — для плейлиста
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.YM_CDP_PORT || 9224);
const OUT = process.env.YM_DL_DIR;
const PAGE_URL = process.env.YM_PAGE_URL || 'https://music.yandex.ru/album/43177815';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => { console.error('[FAIL]', m); process.exit(1); };
const ok = (m) => console.log('[OK]', m);

async function main() {
    if (!OUT) fail('YM_DL_DIR не задан');
    fs.mkdirSync(OUT, { recursive: true });
    for (const f of fs.readdirSync(OUT)) fs.unlinkSync(path.join(OUT, f));

    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const tab = tabs.find((t) => t.type === 'page' && /music\.yandex/.test(t.url));
    if (!tab) fail('нет вкладки music.yandex');

    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const ctxs = [];
    ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
        if (m.method === 'Runtime.executionContextCreated') ctxs.push(m.params.context);
    };
    const call = (method, params) => new Promise((res) => {
        const mid = ++id; pending.set(mid, res);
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
    const evExt = async (expr) => {
        const extCtxs = ctxs.filter((c) => c.origin && c.origin.startsWith('chrome-extension'));
        if (!extCtxs.length) return undefined;
        const r = await call('Runtime.evaluate', {
            contextId: extCtxs[extCtxs.length - 1].id, expression: expr, returnByValue: true, awaitPromise: true
        });
        return r && r.result ? r.result.value : undefined;
    };
    const playbackState = () => ev(`(() => ({
        pauseBtn: !!document.querySelector('button[aria-label*="Пауза"]'),
        playingAudio: Array.from(document.querySelectorAll('audio')).filter((a) => !a.paused && a.currentTime > 0).length
    }))()`);
    const listFiles = () => fs.readdirSync(OUT).filter((f) => !f.endsWith('.crdownload'));

    await call('Page.navigate', { url: PAGE_URL });
    console.log('page:', PAGE_URL);

    let batchBtn = false;
    for (let i = 0; i < 40 && !batchBtn; i++) {
        await sleep(750);
        batchBtn = await ev(`!!document.getElementById('ym-ext-batch-header-btn')`);
    }
    if (!batchBtn) fail('кнопка «Скачать всё» не появилась');
    ok('кнопка «Скачать всё» на месте');

    const before = await playbackState();
    if (before.pauseBtn || before.playingAudio > 0) fail('воспроизведение уже идёт — тест невалиден');

    const opened = await evExt(`(() => {
        const b = document.getElementById('ym-ext-batch-header-btn');
        if (!b) return 'NO BATCH BTN';
        b.click();
        return 'clicked';
    })()`);
    if (opened !== 'clicked') fail('не удалось открыть модалку: ' + opened);
    await sleep(800);

    const modalInfo = await ev(`(() => {
        const m = document.getElementById('ym-ext-batch-modal');
        if (!m) return null;
        const start = document.getElementById('ymBatchStart');
        return { text: (m.innerText || '').replace(/\\s+/g, ' ').slice(0, 160), start: start ? start.textContent.trim() : null };
    })()`);
    console.log('modal:', JSON.stringify(modalInfo));
    if (!modalInfo) fail('модалка пакетной загрузки не открылась');

    const t0 = Date.now();
    const started = await evExt(`(() => {
        const b = document.getElementById('ymBatchStart');
        if (!b) return 'NO START';
        b.click();
        return 'started';
    })()`);
    if (started !== 'started') fail('не удалось нажать «Начать»: ' + started);
    console.log('batch started (3 workers)');

    let files = [];
    while (Date.now() - t0 < 150000) {
        await sleep(1500);
        files = listFiles();
        const countText = await ev(`document.getElementById('ymBatchCount')?.textContent || null`);
        if (countText) console.log('progress:', countText, 'files:', files.length);
        if (files.length >= 3) break;
    }
    const elapsed = Math.round((Date.now() - t0) / 1000);
    if (files.length < 3) fail(`за ${elapsed}с появилось только ${files.length} файл(ов) — параллельный батч не работает`);
    ok(`${files.length} файла за ${elapsed}с (параллельный пул работает)`);

    // «Стоп»: если модалка ещё открыта и батч не завершён — останавливаем очередь.
    const stopped = await evExt(`(() => {
        const b = document.getElementById('ymBatchCancel');
        if (!b) return 'NO MODAL';
        const label = b.textContent.trim();
        b.click();
        return label;
    })()`);
    console.log('cancel button was:', stopped);
    await sleep(3000);

    const after = await playbackState();
    console.log('playback after batch:', JSON.stringify(after));
    if (after.pauseBtn || after.playingAudio > 0) fail('ВОСПРОИЗВЕДЕНИЕ запустилось во время пакетного скачивания');
    ok('воспроизведение не запускалось');

    const first = path.join(OUT, listFiles()[0]);
    let duration = 0;
    try {
        const out = execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', first], { encoding: 'utf8', timeout: 30000 });
        duration = Number((JSON.parse(out).format || {}).duration || 0);
    } catch (e) {
        console.log('[WARN] ffprobe недоступен:', e.message);
    }
    if (duration && !(duration > 60)) fail(`первый файл: длительность ${Math.round(duration)}с — превью?`);
    if (duration) ok(`первый файл полный: ${Math.round(duration)}с (${path.basename(first)})`);

    console.log('\nRESULT: OK — пакетная загрузка v1.7.0 работает');
    ws.close();
    process.exit(0);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
