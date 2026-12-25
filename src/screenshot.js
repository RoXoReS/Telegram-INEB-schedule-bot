// Экспериментальные функции: парсинг групп и скриншоты расписания с веб-приложения

const DEFAULT_WEB_APP_URL = 'https://schedule-ineb.vercel.app';

function getWebAppUrl(env) {
    return String(env?.SCHEDULE_WEB_URL || DEFAULT_WEB_APP_URL).replace(/\/+$/, '');
}

export function normalizeWebEducationType(educationType) {
    const value = String(educationType || 'СПО').trim().toLowerCase();
    if (value === 'во' || value === 'vo' || value === 'vyssh' || value === 'высшее') {
        return 'vo';
    }
    return 'spo';
}

export function normalizeWebWeek(week) {
    const value = String(week || 'current').trim().toLowerCase();
    return value === 'next' ? 'next' : 'current';
}

async function fetchJsonWithTimeout(url, timeoutMs = 12000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            signal: controller.signal
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        return await response.json();
    } finally {
        clearTimeout(timeoutId);
    }
}

function extractGroupNames(data) {
    if (!data) return [];
    const rawNames = Array.isArray(data.group_names)
        ? data.group_names
        : (data.tables && typeof data.tables === 'object' ? Object.keys(data.tables) : []);

    const names = rawNames
        .map(name => String(name ?? '').trim())
        .filter(Boolean);

    return [...new Set(names)];
}

/**
 * Получает список групп из лёгкого API веб-приложения.
 * При отсутствии /api/groups/ (старый деплой) падает обратно на /api/schedule/.
 */
export async function fetchScheduleGroups(env, educationType = 'СПО', week = 'current') {
    const baseUrl = getWebAppUrl(env);
    const type = normalizeWebEducationType(educationType);
    const requestedWeek = normalizeWebWeek(week);
    const weeksToTry = requestedWeek === 'next' ? ['next', 'current'] : ['current', 'next'];

    for (const candidateWeek of weeksToTry) {
        const endpoints = [
            `${baseUrl}/api/groups/?type=${type}&week=${candidateWeek}`,
            `${baseUrl}/api/schedule/?type=${type}&week=${candidateWeek}`
        ];

        for (const endpoint of endpoints) {
            try {
                const data = await fetchJsonWithTimeout(endpoint, 15000);
                const groups = extractGroupNames(data);
                if (groups.length > 0) {
                    return groups;
                }
            } catch (error) {
                console.warn(`⚠️ Failed to fetch groups from ${endpoint}:`, error?.message || error);
            }
        }
    }

    return [];
}

export function buildScheduleWebUrl(env, { educationType = 'СПО', week = 'current', group = null, screenshotMode = true } = {}) {
    const params = new URLSearchParams();
    params.set('type', normalizeWebEducationType(educationType));
    params.set('week', normalizeWebWeek(week));
    if (group) {
        params.set('group', String(group));
    }
    if (screenshotMode) {
        params.set('screenshot', '1');
    }
    return `${getWebAppUrl(env)}/?${params.toString()}`;
}

const SCREENSHOT_INFO_TIMEOUT_MS = 8000;
const SCREENSHOT_DAYS_PER_PART = 3;
const SCREENSHOT_MAX_PARTS = 20;

function normalizePositiveInteger(value, fallback = 1, max = Infinity) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 1) return fallback;
    return Math.min(Math.floor(number), max);
}

function normalizeScreenshotParts(value) {
    return normalizePositiveInteger(value, 1, SCREENSHOT_MAX_PARTS);
}

/**
 * Получает информацию о разбиении скриншота на части через /api/screenshot-info/.
 * При ошибке/старом деплое/невалидном ответе безопасно возвращает parts = 1.
 * Количество частей ограничено SCREENSHOT_MAX_PARTS.
 */
export async function fetchScheduleScreenshotInfo(env, options = {}) {
    const { educationType = 'СПО', week = 'current', group = null } = options || {};
    const baseUrl = getWebAppUrl(env);
    const type = normalizeWebEducationType(educationType);
    const normalizedWeek = normalizeWebWeek(week);
    const params = new URLSearchParams();
    params.set('type', type);
    params.set('week', normalizedWeek);
    if (group) {
        params.set('group', String(group));
    }
    const url = `${baseUrl}/api/screenshot-info/?${params.toString()}`;

    const fallback = {
        status: 'unavailable',
        days: 0,
        parts: 1,
        daysPerPart: SCREENSHOT_DAYS_PER_PART,
        group: group ?? null,
        type,
        week: normalizedWeek
    };

    try {
        const data = await fetchJsonWithTimeout(url, SCREENSHOT_INFO_TIMEOUT_MS);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return fallback;
        }

        const status = typeof data.status === 'string' ? data.status : 'unavailable';
        const rawDays = Number(data.days);
        const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.floor(rawDays) : 0;
        const rawDaysPerPart = Number(data.days_per_part);
        const daysPerPart = Number.isFinite(rawDaysPerPart) && rawDaysPerPart > 0
            ? Math.floor(rawDaysPerPart)
            : SCREENSHOT_DAYS_PER_PART;

        let parts = 1;
        if (status === 'success') {
            const rawParts = Number(data.parts);
            if (Number.isFinite(rawParts) && rawParts >= 1) {
                parts = normalizeScreenshotParts(rawParts);
            }
        }

        return {
            status,
            days,
            parts,
            daysPerPart,
            group: group ?? (typeof data.group === 'string' ? data.group : null),
            type,
            week: normalizedWeek
        };
    } catch (error) {
        console.warn(`⚠️ Failed to fetch screenshot info from ${url}:`, error?.message || error);
        return fallback;
    }
}

export async function fetchSchedulePartCount(env, options = {}) {
    const info = await fetchScheduleScreenshotInfo(env, options);
    return info.parts;
}

function addScreenshotPart(targetUrl, part, parts) {
    if (!Number.isInteger(parts) || parts <= 1) return targetUrl;
    try {
        const url = new URL(targetUrl);
        url.searchParams.set('part', String(part));
        return url.toString();
    } catch (error) {
        return targetUrl;
    }
}

/**
 * Сохраняет результат части в KV не более одного раза, даже если один и тот же
 * объект результата ожидают несколько параллельных вызовов.
 */
async function ensureScreenshotEntryCached(env, entry) {
    if (!entry || entry.cacheHit || entry.cacheWritten || !entry.image?.buffer) return;
    if (!entry.cacheWritePromise) {
        entry.cacheWritePromise = (async () => {
            await writeCachedScreenshot(env, entry.cacheKey, entry.image.buffer);
            entry.cacheWritten = true;
        })();
    }
    await entry.cacheWritePromise;
}

/**
 * Внутренняя загрузка одной части скриншота.
 * Чтение KV и генерация объединены в один in-flight промис на cacheKey:
 * параллельные вызовы ждут общий результат и не генерируют/не пишут его повторно.
 * Возвращает общий объект { cacheKey, image, cacheHit, ... } или null.
 */
async function fetchScheduleScreenshotEntry(env, options = {}, { writeCache = true } = {}) {
    const normalizedOptions = options && typeof options === 'object' ? options : {};
    const part = normalizePositiveInteger(normalizedOptions.part, 1, SCREENSHOT_MAX_PARTS);
    const parts = normalizeScreenshotParts(normalizedOptions.parts);
    const cacheKey = await buildScreenshotCacheKey(env, normalizedOptions);

    let operationPromise = inFlightScreenshots.get(cacheKey);
    let isOwner = false;

    if (!operationPromise) {
        isOwner = true;
        operationPromise = (async () => {
            const cachedImage = await readCachedScreenshot(env, cacheKey);
            if (cachedImage) {
                return {
                    cacheKey,
                    image: cachedImage,
                    cacheHit: true,
                    cacheWritten: true,
                    cacheWritePromise: null
                };
            }

            const targetUrl = addScreenshotCacheBuster(
                addScreenshotPart(buildScheduleWebUrl(env, normalizedOptions), part, parts),
                cacheKey
            );
            const providers = getScreenshotProviders(env);

            for (const provider of providers) {
                try {
                    const image = await provider.capture(env, targetUrl);
                    if (image?.buffer && image.buffer.byteLength >= 1000) {
                        return {
                            cacheKey,
                            image,
                            cacheHit: false,
                            cacheWritten: false,
                            cacheWritePromise: null
                        };
                    }
                } catch (error) {
                    console.warn(`⚠️ Screenshot provider ${provider.name} failed:`, error?.message || error);
                }
            }

            return null;
        })();
        inFlightScreenshots.set(cacheKey, operationPromise);
    }

    try {
        const entry = await operationPromise;
        if (!entry) return null;
        if (writeCache && !entry.cacheHit) {
            await ensureScreenshotEntryCached(env, entry);
        }
        return entry;
    } finally {
        if (isOwner && inFlightScreenshots.get(cacheKey) === operationPromise) {
            inFlightScreenshots.delete(cacheKey);
        }
    }
}

/**
 * Экспериментальная отправка скриншота одной части.
 * Возвращает { buffer, contentType, extension } или null.
 * Провайдеры: нативный Cloudflare Browser Run (binding BROWSER) и keyless-фолбэк WordPress mShots.
 */
export async function fetchScheduleScreenshot(env, options = {}) {
    try {
        const entry = await fetchScheduleScreenshotEntry(env, options, { writeCache: true });
        return entry?.image || null;
    } catch (error) {
        console.error('💥 Error fetching schedule screenshot:', error);
    }

    return null;
}

/**
 * Получает все части скриншота по порядку part=1..parts.
 * Если хотя бы одна часть недоступна/невалидна, возвращает null (без частичных фото)
 * и не записывает частичные результаты в KV-кэш.
 */
export async function fetchScheduleScreenshots(env, options = {}) {
    try {
        const normalizedOptions = options && typeof options === 'object' ? options : {};
        let parts;
        if (normalizedOptions.parts !== undefined && normalizedOptions.parts !== null) {
            parts = normalizeScreenshotParts(normalizedOptions.parts);
        } else {
            parts = await fetchSchedulePartCount(env, normalizedOptions);
        }
        parts = normalizeScreenshotParts(parts);

        const setOptions = { ...normalizedOptions, parts };
        const setFlightKey = `set:${await buildScreenshotCacheKey(env, { ...setOptions, part: 1 })}`;

        let setPromise = inFlightScreenshotSets.get(setFlightKey);
        let isOwner = false;

        if (!setPromise) {
            isOwner = true;
            setPromise = (async () => {
                const entries = [];
                for (let part = 1; part <= parts; part++) {
                    const entry = await fetchScheduleScreenshotEntry(env, {
                        ...normalizedOptions,
                        part,
                        parts
                    }, { writeCache: false });
                    if (!entry?.image?.buffer || entry.image.buffer.byteLength < 1000) {
                        console.warn(`⚠️ Screenshot part ${part}/${parts} unavailable, aborting multi-part screenshot`);
                        return null;
                    }
                    entries.push(entry);
                }

                // Все части получены и валидны — только теперь сохраняем новые части в KV.
                for (const entry of entries) {
                    if (!entry.cacheHit) {
                        await ensureScreenshotEntryCached(env, entry);
                    }
                }

                return entries.map(entry => entry.image);
            })();
            inFlightScreenshotSets.set(setFlightKey, setPromise);
        }

        try {
            return await setPromise;
        } finally {
            if (isOwner && inFlightScreenshotSets.get(setFlightKey) === setPromise) {
                inFlightScreenshotSets.delete(setFlightKey);
            }
        }
    } catch (error) {
        console.error('💥 Error fetching schedule screenshots:', error);
        return null;
    }
}

const SCREENSHOT_CACHE_SCHEMA_VERSION = 1;
const SCREENSHOT_CACHE_KEY_PREFIX = `shot_v${SCREENSHOT_CACHE_SCHEMA_VERSION}_`;
const SCREENSHOT_CACHE_TTL_SECONDS = 14 * 24 * 60 * 60;
const inFlightScreenshots = new Map();
const inFlightScreenshotSets = new Map();
const MSHOTS_POLL_ATTEMPTS = 7;
const MSHOTS_POLL_DELAY_MS = 2500;

// На Workers Free Quick Actions ограничены: 1 запрос раз в 10 секунд.
// Разносим запуски в рамках изолята и повторяем при 429 с учётом Retry-After.
const BROWSER_RUN_MIN_INTERVAL_MS = 10500;
const BROWSER_RUN_MAX_ATTEMPTS = 3;
const BROWSER_RUN_DEFAULT_RETRY_MS = 11000;
let browserRunLastRequestAt = 0;
let browserRunSlotChain = Promise.resolve();

async function acquireBrowserRunSlot() {
    const slot = browserRunSlotChain.then(async () => {
        const waitMs = browserRunLastRequestAt + BROWSER_RUN_MIN_INTERVAL_MS - Date.now();
        if (waitMs > 0) {
            await sleep(waitMs);
        }
        browserRunLastRequestAt = Date.now();
    });
    browserRunSlotChain = slot.catch(() => {});
    return slot;
}

function normalizeVersionValue(value) {
    if (value === undefined || value === null) return null;
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : null;
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed ? trimmed : null;
    }
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch (error) {
            return String(value);
        }
    }
    return String(value);
}

function pickVersionField(sources, names) {
    for (const source of sources) {
        if (!source || typeof source !== 'object') continue;
        for (const name of names) {
            const normalized = normalizeVersionValue(source[name]);
            if (normalized !== null) return normalized;
        }
    }
    return null;
}

function getSourceByteLength(source) {
    const candidates = [source?.fileBuffer, source?.file, source?.buffer, source?.bytes];
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (typeof candidate.byteLength === 'number') return candidate.byteLength;
        if (typeof candidate.length === 'number') return candidate.length;
    }
    if (typeof source?.byteLength === 'number') return source.byteLength;
    return null;
}

/**
 * Детерминированная версия расписания для инвалидации кэша скриншотов.
 * Меняется при смене файла или его метаданных (saved_at, comment_date/comment_id и т.д.).
 */
export function buildScheduleCacheVersion(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const rawMetadata = source.metadata && typeof source.metadata === 'object' ? source.metadata : null;
    // Метаданные имеют приоритет, но не должны маскировать поля верхнего уровня.
    const fieldSources = [rawMetadata || {}, source];
    const pick = (...names) => pickVersionField(fieldSources, names);
    const fileName = normalizeVersionValue(
        source.fileName ?? source.file_name ?? rawMetadata?.file_name ?? rawMetadata?.fileName
    ) ?? '';
    const byteLength = getSourceByteLength(source);

    const identity = {
        fileName,
        saved_at: pick('saved_at'),
        downloaded_at: pick('downloaded_at'),
        updated_at: pick('updated_at'),
        comment_date: pick('comment_date'),
        commentDate: pick('commentDate'),
        comment_id: pick('comment_id'),
        commentId: pick('commentId'),
        date: pick('date'),
        size: pick('size'),
        file_size: byteLength === null ? null : String(byteLength)
    };

    return JSON.stringify(identity);
}

export function getScheduleCacheVersion(schedule) {
    return buildScheduleCacheVersion(schedule);
}

/**
 * Ключ KV-кэша скриншота: SHA-256 от стабильного JSON параметров запроса и версии расписания.
 */
export async function buildScreenshotCacheKey(env, options = {}) {
    const rawGroup = options?.group;
    const normalizedGroup = rawGroup === undefined || rawGroup === null
        ? null
        : String(rawGroup).trim().toLowerCase();
    const group = normalizedGroup ? normalizedGroup : null;

    let scheduleVersion = options?.scheduleVersion;
    if (scheduleVersion === undefined || scheduleVersion === null || scheduleVersion === '') {
        if (options?.schedule) {
            scheduleVersion = getScheduleCacheVersion(options.schedule);
        } else {
            scheduleVersion = null;
        }
    } else if (typeof scheduleVersion === 'object') {
        scheduleVersion = getScheduleCacheVersion(scheduleVersion);
    } else {
        scheduleVersion = String(scheduleVersion);
    }

    const payload = {
        schema: SCREENSHOT_CACHE_SCHEMA_VERSION,
        baseUrl: getWebAppUrl(env),
        educationType: normalizeWebEducationType(options?.educationType),
        week: normalizeWebWeek(options?.week),
        group,
        scheduleVersion,
        part: normalizePositiveInteger(options?.part, 1, SCREENSHOT_MAX_PARTS),
        parts: normalizeScreenshotParts(options?.parts)
    };

    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return `${SCREENSHOT_CACHE_KEY_PREFIX}${hex}`;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function addScreenshotCacheBuster(targetUrl, cacheKey) {
    try {
        const url = new URL(targetUrl);
        const key = String(cacheKey || '');
        const token = key.startsWith(SCREENSHOT_CACHE_KEY_PREFIX)
            ? key.slice(SCREENSHOT_CACHE_KEY_PREFIX.length)
            : key;
        url.searchParams.set('shot', token.slice(0, 16));
        return url.toString();
    } catch (error) {
        return targetUrl;
    }
}

function toArrayBuffer(value) {
    if (!value) return null;
    if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
        return value;
    }
    if (ArrayBuffer.isView(value)) {
        return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    }
    return null;
}

async function readCachedScreenshot(env, cacheKey) {
    const cache = env?.SCREENSHOT_CACHE;
    if (!cache || typeof cache.get !== 'function') return null;

    try {
        const cached = await cache.get(cacheKey, { type: 'arrayBuffer' });
        if (!cached) return null;

        const buffer = toArrayBuffer(cached);
        const image = buffer ? validateScreenshotImage(buffer) : null;
        if (!image) {
            console.warn(`⚠️ Invalid cached screenshot (${cacheKey}), deleting`);
            try {
                if (typeof cache.delete === 'function') {
                    await cache.delete(cacheKey);
                }
            } catch (deleteError) {
                console.warn('⚠️ Failed to delete invalid cached screenshot:', deleteError?.message || deleteError);
            }
            return null;
        }
        return image;
    } catch (error) {
        console.warn('⚠️ Failed to read screenshot from cache:', error?.message || error);
        return null;
    }
}

async function writeCachedScreenshot(env, cacheKey, buffer) {
    const cache = env?.SCREENSHOT_CACHE;
    if (!cache || typeof cache.put !== 'function') return;

    try {
        const arrayBuffer = toArrayBuffer(buffer);
        if (!arrayBuffer) return;
        await cache.put(cacheKey, arrayBuffer, { expirationTtl: SCREENSHOT_CACHE_TTL_SECONDS });
    } catch (error) {
        console.warn('⚠️ Failed to write screenshot to cache:', error?.message || error);
    }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timeoutId);
    }
}

async function discardResponseBody(response) {
    try {
        if (response?.body && typeof response.body.cancel === 'function') {
            await response.body.cancel();
        } else if (typeof response?.arrayBuffer === 'function') {
            await response.arrayBuffer();
        }
    } catch (error) {
        // Тело ответа не важно (307/заглушка), ошибку игнорируем
    }
}

/**
 * Проверяет, что получен реальный PNG/JPEG, а не HTML/JSON/GIF-заглушка.
 */
export function validateScreenshotImage(buffer, contentType = '') {
    if (!buffer) return null;
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.byteLength < 1000) return null;

    const isPng = bytes.byteLength >= 8 &&
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
        bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A;
    const isJpeg = bytes.byteLength >= 3 &&
        bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;

    if (!isPng && !isJpeg) return null;

    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    if (isPng) {
        return { buffer: arrayBuffer, contentType: 'image/png', extension: 'png' };
    }
    return { buffer: arrayBuffer, contentType: 'image/jpeg', extension: 'jpg' };
}

async function fetchScreenshotViaBrowserRun(env, targetUrl) {
    const browser = env?.BROWSER;
    if (!browser || typeof browser.quickAction !== 'function') {
        return null;
    }

    for (let attempt = 1; attempt <= BROWSER_RUN_MAX_ATTEMPTS; attempt++) {
        await acquireBrowserRunSlot();

        const response = await browser.quickAction('screenshot', {
            url: targetUrl,
            actionTimeout: 25000,
            viewport: { width: 430, height: 932 },
            screenshotOptions: { fullPage: true, type: 'png' },
            gotoOptions: { waitUntil: 'networkidle2', timeout: 20000 },
            waitForSelector: { selector: '.group-table.active', timeout: 15000 },
            waitForTimeout: 800
        });

        if (!response) {
            throw new Error('Browser Run returned no response');
        }

        if (response.ok === false) {
            const errorText = await response.text().catch(() => '');
            const status = Number(response.status);
            const isTransientRateLimit = status === 429 &&
                !/time limit exceeded|daily/i.test(errorText);

            if (isTransientRateLimit && attempt < BROWSER_RUN_MAX_ATTEMPTS) {
                const retryAfterRaw = response.headers?.get?.('retry-after');
                const retryAfterSeconds = Number(retryAfterRaw);
                const waitMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
                    ? Math.ceil(retryAfterSeconds * 1000) + 500
                    : BROWSER_RUN_DEFAULT_RETRY_MS;
                console.warn(`⚠️ Browser Run rate limited (attempt ${attempt}/${BROWSER_RUN_MAX_ATTEMPTS}), retrying in ${waitMs}ms`);
                await sleep(waitMs);
                continue;
            }

            throw new Error(`HTTP ${status}: ${String(errorText).slice(0, 200)}`);
        }

        const contentType = response.headers?.get?.('content-type') || '';
        const buffer = await response.arrayBuffer();
        const image = validateScreenshotImage(buffer, contentType);
        if (!image) {
            throw new Error(`Invalid image (${contentType || 'unknown type'}, ${buffer.byteLength} bytes)`);
        }
        return image;
    }

    throw new Error('Browser Run rate limit retries exhausted');
}

export function buildMshotsUrl(targetUrl) {
    return `https://s.wordpress.com/mshots/v1/${encodeURIComponent(targetUrl)}?vpw=430&vph=2000&w=430&format=png`;
}

async function fetchScreenshotViaMshots(env, targetUrl) {
    const mshotsUrl = buildMshotsUrl(targetUrl);

    for (let attempt = 1; attempt <= MSHOTS_POLL_ATTEMPTS; attempt++) {
        let response;
        try {
            response = await fetchWithTimeout(mshotsUrl, {
                method: 'GET',
                redirect: 'manual',
                headers: { 'Accept': 'image/png,image/*;q=0.8,*/*;q=0.5' }
            }, 10000);
        } catch (error) {
            if (attempt === MSHOTS_POLL_ATTEMPTS) throw error;
            console.warn(`⚠️ mShots request error (attempt ${attempt}/${MSHOTS_POLL_ATTEMPTS}):`, error?.message || error);
            await sleep(MSHOTS_POLL_DELAY_MS);
            continue;
        }

        const contentType = response.headers?.get?.('content-type') || '';

        if (response.status === 200 && contentType.toLowerCase().startsWith('image/')) {
            const buffer = await response.arrayBuffer();
            const image = validateScreenshotImage(buffer, contentType);
            if (image) {
                return image;
            }
            console.warn(`⚠️ mShots returned non-PNG/JPEG image (${contentType}, ${buffer.byteLength} bytes), retrying`);
        } else if (response.status === 307 || response.status === 302 || response.status === 301 || response.status === 202) {
            await discardResponseBody(response);
        } else {
            await discardResponseBody(response);
            if ([400, 403, 404, 429].includes(response.status)) {
                throw new Error(`HTTP ${response.status}`);
            }
            console.warn(`⚠️ mShots HTTP ${response.status} (attempt ${attempt}/${MSHOTS_POLL_ATTEMPTS})`);
        }

        if (attempt < MSHOTS_POLL_ATTEMPTS) {
            await sleep(MSHOTS_POLL_DELAY_MS);
        }
    }

    return null;
}

function getScreenshotProviders(env) {
    const providers = [];
    if (env?.BROWSER && typeof env.BROWSER.quickAction === 'function') {
        providers.push({ name: 'cloudflare-browser-run', capture: fetchScreenshotViaBrowserRun });
    }
    providers.push({ name: 'wordpress-mshots', capture: fetchScreenshotViaMshots });
    return providers;
}
