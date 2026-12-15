<div align="center">

<img src="assets/banner.png?v=2" alt="Yandex Music Downloader" width="100%"/>

<br/>

[![Version](https://img.shields.io/github/v/release/wwewtech/yandex-music-ext?style=flat-square&label=version&color=ffcc00)](https://github.com/wwewtech/yandex-music-ext/releases)
[![License](https://img.shields.io/badge/license-MIT-555?style=flat-square)](LICENSE)
[![MV3](https://img.shields.io/badge/manifest-v3-555?style=flat-square)](https://developer.chrome.com/docs/extensions/mv3/intro/)

</div>

# Yandex Music Downloader

Расширение для Chromium-браузеров (Chrome, Edge, Brave, Яндекс Браузер). Добавляет кнопку скачивания треков с Яндекс Музыки прямо в плеер и в списки треков.

**Скачивает MP3 в максимальном качестве (320 kbps), автоматически вшивает ID3v2 теги и оригинальную обложку альбома.**

---

## Установка

1. Скачайте архив из раздела [Releases](https://github.com/wwewtech/yandex-music-ext/releases) и распакуйте его.
2. Откройте страницу расширений в браузере:
   - Chrome / Brave: `chrome://extensions/`
   - Edge: `edge://extensions/`
   - Яндекс Браузер: `browser://extensions/`
3. Включите **Режим разработчика** (Developer mode).
4. Нажмите **Загрузить распакованное расширение** и выберите распакованную папку.
5. Откройте [music.yandex.ru](https://music.yandex.ru) — иконки скачивания появятся автоматически.

---

## Как пользоваться

- **Кнопка в плеере** — появляется рядом с кнопкой «Мне нравится» в нижней панели.
- **Кнопки в списках** — у каждого трека в альбоме, плейлисте или чарте.
- **Правая кнопка мыши** — по строке трека: пункт «Скачать трек» в контекстном меню.
- **Горячая клавиша `Alt+Shift+S`** — скачать текущий трек из плеера (переопределяется на `chrome://extensions/shortcuts`).
- **Попап расширения** — нажмите на иконку в панели браузера, чтобы скачать текущий трек или изменить настройки.

Файл сохраняется в папку «Загрузки» с именем `Артист — Название.mp3`.

Включать воспроизведение не нужно: при наличии входа в Яндекс расширение само меняет
cookie-сессию на OAuth-токен и получает полный трек без единого клика по плееру —
музыка не запускается и не ставится на паузу. Без входа (или без Плюса) API
отдаёт только 30-секундный фрагмент — тогда расширение сообщает об этом и не сохраняет
обрезанный файл.

Качество выбирается в попапе расширения: **Максимум** (FLAC, если доступен, иначе MP3 320),
**MP3 320** или **компактный AAC** — FLAC добывается API-вызовами, плеер для этого не нужен.

---

## Возможности

- **Выбираемое качество** — FLAC / MP3 320 / AAC без перекодирования; настройка в попапе, FLAC запрашивается напрямую у API.
- **Надёжный движок получения ссылки** — до 10+ стратегий и резервных вариантов (трафик страницы, `download-info`, `get-file-info` включая `quality=lossless`, `get-mp3` / `storage.mds.yandex.net`), повторы с backoff, понятный статус по каждой попытке.
- **Проверка обновлений** — расширение само находит релиз на GitHub и предлагает обновление баннером в popup с кнопками «Обновить» и «Позже».
- **ID3v2.3 теги** — название, исполнитель, альбом, год.
- **Обложка альбома** — HQ JPEG 400×400, вшитая в файл (APIC).
- **Пакетное скачивание** — целые альбомы и плейлисты пулом из 3 параллельных загрузок: общий прогресс, кнопка «Стоп», повтор упавших треков одним нажатием.
- **Контекстное меню и горячая клавиша** — ПКМ по треку или `Alt+Shift+S` для трека из плеера.
- **Настраиваемые шаблоны** — формат имени файла, «Сохранить как...», уведомления.
- **Manifest V3** — современная архитектура Service Worker, без тяжёлых зависимостей.

---

## Архитектура

```
music.yandex.ru
  └─ content.js        ← DOM-инъекция кнопок, получение метаданных
       └─ background.js ← CORS-прокси fetch, chrome.downloads API
            └─ id3-writer.js ← бинарная сборка ID3v2.3 фреймов
```

---

## Разработка

```bash
git clone https://github.com/wwewtech/yandex-music-ext.git
# Загрузите папку через chrome://extensions/ в режиме разработчика
```

Проверка синтаксиса:
```bash
node --check background.js content.js popup.js
```

Офлайн-тесты (браузер не нужен; тегирование требует `ffmpeg`):
```bash
node scripts/test_background_harness.js   # обработчики фонового воркера
node scripts/test_logic.js                # защита от превью + подпись get-mp3
node scripts/test_mp3_tagging.js          # ID3v2.3: кадры, границы, целостность аудио
node scripts/test_audio_integrity.js      # M4A: PCM бит-в-бит, offset'ы, ffmpeg
```

Проверка скачивания полного трека по cookie-сессии (нужен `Session_id` из залогиненного браузера):
```bash
node scripts/test_session_token.mjs --cookies cookies.json   # [{name,value}, ...]
node scripts/test_session_token.mjs --session "<Session_id>"
```

Регресс-проверка покрытия кнопок на живом сайте (нужен Edge/Chromium/Chrome for Testing
с расширением и `--remote-debugging-port=9223`; обычный Chrome 142+ флаг
`--load-extension` не поддерживает):
```bash
node scripts/test_surfaces.js
```

Живая проверка скачивания из строки трека именно без воспроизведения (клик, ассерты
«нет кнопки Пауза и играющего аудио», проверка файла ffprobe'ом):
```bash
YM_DL_DIR=/tmp/ym-dl YM_CDP_PORT=9224 node scripts/test_download_no_play.js
# для плейлиста: YM_PAGE_URL=https://music.yandex.ru/users/<login>/playlists/3
```

Живые проверки v1.7.0 — параллельный батч и extras (контекстное меню, Alt+Shift+S):
```bash
YM_DL_DIR=/tmp/ym-batch YM_CDP_PORT=9224 node scripts/test_batch_download.js
YM_DL_DIR=/tmp/ym-extras YM_CDP_PORT=9224 node scripts/test_v170_extras.js
```

В GitHub Actions тот же surface-скрипт прогоняется в Chrome for Testing через CDP по всем 8 поверхностям.
Пропуски (`SKIP`) означают «нужен залогиненный профиль» и провалом не считаются;
в строгом режиме прогон падает и на них:
```bash
YM_CI_STRICT=1 YM_CDP_PORT=9223 node scripts/test_surfaces.js
```
Переменные окружения: `YM_CI_STRICT=1` — строгий режим, `YM_CDP_PORT` — порт CDP
(по умолчанию `9223`).

---

## Дисклеймер

Только для личного использования. Все права на контент принадлежат правообладателям и сервису Яндекс Музыка.

## Лицензия

[MIT](LICENSE)
