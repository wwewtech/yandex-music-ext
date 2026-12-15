'use strict';
/**
 * Живая проверка v1.7.0 extras:
 *   A) контекстное меню: правый клик по строке трека (событие contextmenu
 *      запоминает метаданные в контент-скрипте) → SW шлёт вкладке
 *      download_context_track — ровно тот путь, что и клик по пункту меню;
 *   B) горячая клавиша: SW видит зарегистрированную команду
 *      download-current-track (Alt+Shift+S) и шлёт download_current_player_track.
 * Play не нажимаем ни в одном из путей; проверяем файлы ffprobe'ом.
 *
 *   YM_DL_DIR=<папка> YM_CDP_PORT=9224 node scripts/test_v170_extras.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.YM_CDP_PORT || 9224);
const OUT = process.env.YM_DL_DIR;
const ALBUM_URL = 'https://music.yandex.ru/album/43177815';
const TRACK_URL = 'https://music.yandex.ru/album/43634569/track/155014055';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => { console.error('[FAIL]', m); process.exit(1); };
const ok = (m) => console.log('[OK]', m);

function connectWs(wsUrl) {
    return new Promise((resolve) => {
        const ws = new WebSocket(wsUrl);
        let id = 0;
        const pending = new Map();
        const ctxs = [];
        ws.onmessage = (e) => {
            const m = JSON.parse(e.data);
            if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
            if (m.method === 'Runtime.executionContextCreated') ctxs.push(m.params.context);
        };
        ws.onopen = () => resolve({
            ctxs,
            call(method, params) {
                return new Promise((res) => {
                    const mid = ++id; pending.set(mid, res);
                    ws.send(JSON.stringify({ id: mid, method, params }));
                });
            },
            async eval(expr, contextId) {
                const params = { expression: expr, returnByValue: true, awaitPromise: true };
                if (contextId !== undefined) params.contextId = contextId;
                const r = await this.call('Runtime.evaluate', params);
                if (r && r.exceptionDetails) {
                    throw new Error('page exception: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || '').slice(0, 300));
                }
                return r && r.result ? r.result.value : undefined;
            },
            close() { ws.close(); }
        });
    });
}

async function main() {
    if (!OUT) fail('YM_DL_DIR не задан');
    fs.mkdirSync(OUT, { recursive: true });
    for (const f of fs.readdirSync(OUT)) fs.unlinkSync(path.join(OUT, f));
    const listFiles = () => fs.readdirSync(OUT).filter((f) => !f.endsWith('.crdownload'));

    const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const tab = tabs.find((t) => t.type === 'page' && /music\.yandex/.test(t.url));
    if (!tab) fail('нет вкладки music.yandex');

    const page = await connectWs(tab.webSocketDebuggerUrl);
    await page.call('Runtime.enable');
    await page.call('Page.enable');
    await page.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT, eventsEnabled: true }).catch(() => {});

    const evExt = async (expr) => {
        const extCtxs = page.ctxs.filter((c) => c.origin && c.origin.startsWith('chrome-extension'));
        if (!extCtxs.length) fail('контекст расширения не найден');
        return page.eval(expr, extCtxs[extCtxs.length - 1].id);
    };
    const playbackState = () => page.eval(`(() => ({
        pauseBtn: !!document.querySelector('button[aria-label*="Пауза"]'),
        playingAudio: Array.from(document.querySelectorAll('audio')).filter((a) => !a.paused && a.currentTime > 0).length
    }))()`);
    const assertNoPlayback = async (where) => {
        const s = await playbackState();
        if (s.pauseBtn || s.playingAudio > 0) fail(`воспроизведение запустилось (${where}): ${JSON.stringify(s)}`);
    };
    const waitFiles = async (n, timeoutMs) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
            const files = listFiles();
            if (files.length >= n) return files;
            await sleep(1500);
        }
        return listFiles();
    };
    const probeDuration = (file) => {
        try {
            const out = execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', file], { encoding: 'utf8', timeout: 30000 });
            return Number(((JSON.parse(out).format || {}).duration) || 0);
        } catch (e) {
            console.log('[WARN] ffprobe:', e.message);
            return 0;
        }
    };

    // Находим SW именно нашего расширения (признак v1.6.1+: normalizeQualityPreference).
    const findOurSw = async () => {
        await evExt(`chrome.runtime.sendMessage({action:'check_update'}).then(()=>1).catch(()=>0)`);
        await sleep(1500);
        const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        for (const t of targets.filter((x) => x.type === 'service_worker' && /background\.js$/.test(x.url))) {
            const cdp = await connectWs(t.webSocketDebuggerUrl);
            await cdp.call('Runtime.enable');
            const kind = await cdp.eval(`typeof normalizeQualityPreference`).catch(() => null);
            if (kind === 'function') return cdp;
            cdp.close();
        }
        return null;
    };
    const swSendToTab = async (action) => {
        const sw = await findOurSw();
        if (!sw) fail('service worker расширения не найден/не проснулся');
        const res = await sw.eval(`(async () => {
            const tabs = await chrome.tabs.query({ url: '*://music.yandex.ru/*' });
            const t = tabs.find((x) => x.active) || tabs[0];
            if (!t) return { error: 'no music tab' };
            return await chrome.tabs.sendMessage(t.id, { action: '${action}' });
        })()`);
        sw.close();
        return res;
    };

    // ---------- A. Контекстное меню ----------
    await page.call('Page.navigate', { url: ALBUM_URL });
    console.log('A) page:', ALBUM_URL);
    let btns = 0;
    for (let i = 0; i < 40 && !btns; i++) {
        await sleep(750);
        btns = await page.eval(`document.querySelectorAll('.ym-ext-list-download-btn').length`) || 0;
    }
    if (!btns) fail('кнопки расширения не появились на альбоме');
    await assertNoPlayback('before context menu');

    const dispatched = await evExt(`(() => {
        const b = document.querySelector('.ym-ext-list-download-btn');
        if (!b) return 'NO BTN';
        const row = b.closest('[class*="CommonTrack_root"]') || b;
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        return 'dispatched';
    })()`);
    console.log('contextmenu dispatched:', dispatched);
    if (dispatched !== 'dispatched') fail('contextmenu не отправлен');

    const respA = await swSendToTab('download_context_track');
    console.log('context-menu path response:', JSON.stringify(respA));
    if (!respA || respA.status !== 'started') fail('контент не принял download_context_track (status != started)');

    const filesA = await waitFiles(1, 120000);
    if (!filesA.length) fail('после контекстного меню файл не появился');
    const durA = probeDuration(path.join(OUT, filesA[0]));
    console.log('A file:', filesA[0], 'duration:', Math.round(durA));
    if (durA && !(durA > 60)) fail(`A: длительность ${Math.round(durA)}с — превью?`);
    await assertNoPlayback('after context menu');
    ok('A) контекстное меню: трек скачан без воспроизведения');

    // ---------- B. Горячая клавиша ----------
    const sw = await findOurSw();
    if (!sw) fail('SW не найден для проверки команд');
    const commands = await sw.eval(`chrome.commands.getAll()`);
    sw.close();
    console.log('commands:', JSON.stringify(commands));
    const cmd = (commands || []).find((c) => c.name === 'download-current-track');
    if (!cmd) fail('команда download-current-track не зарегистрирована');
    if (!/Alt\+Shift\+S/i.test(cmd.shortcut || '')) fail(`неожиданная клавиша: ${cmd.shortcut}`);
    ok(`B) команда зарегистрирована: ${cmd.name} = ${cmd.shortcut}`);

    await page.call('Page.navigate', { url: TRACK_URL });
    console.log('B) page:', TRACK_URL);
    let playerBtn = false;
    for (let i = 0; i < 40 && !playerBtn; i++) {
        await sleep(750);
        playerBtn = await page.eval(`!!document.getElementById('ym-ext-download-btn')`);
    }
    if (!playerBtn) fail('кнопка плеера не появилась на странице трека (трек не определён для клавиши)');
    await assertNoPlayback('before shortcut');

    const respB = await swSendToTab('download_current_player_track');
    console.log('shortcut path response:', JSON.stringify(respB));
    if (!respB || respB.status !== 'started') fail('контент не принял download_current_player_track');

    const filesB = await waitFiles(2, 120000);
    if (filesB.length < 2) fail(`после горячей клавиши второй файл не появился (есть ${filesB.length})`);
    const second = filesB.find((f) => path.join(OUT, f) !== path.join(OUT, filesA[0])) || filesB[1];
    const durB = probeDuration(path.join(OUT, second));
    console.log('B file:', second, 'duration:', Math.round(durB));
    if (durB && !(durB > 60)) fail(`B: длительность ${Math.round(durB)}с — превью?`);
    await assertNoPlayback('after shortcut');
    ok('B) горячая клавиша: трек из плеера скачан без запуска воспроизведения');

    console.log('\nRESULT: OK — контекстное меню и Alt+Shift+S работают');
    page.close();
    process.exit(0);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
