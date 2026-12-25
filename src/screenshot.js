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

/**
 * Экспериментальная отправка скриншота. Возвращает { buffer, contentType, extension } или null.
 * Провайдеры: нативный Cloudflare Browser Run (binding BROWSER) и keyless-фолбэк WordPress mShots.
 */
export async function fetchScheduleScreenshot(env, options = {}) {
    try {
        const targetUrl = addScreenshotCacheBuster(buildScheduleWebUrl(env, options));
        const providers = getScreenshotProviders(env);

        for (const provider of providers) {
            try {
                const image = await provider.capture(env, targetUrl);
                if (image?.buffer && image.buffer.byteLength >= 1000) {
                    return image;
                }
            } catch (error) {
                console.warn(`⚠️ Screenshot provider ${provider.name} failed:`, error?.message || error);
            }
        }
    } catch (error) {
        console.error('💥 Error fetching schedule screenshot:', error);
    }

    return null;
}

const SCREENSHOT_CACHE_BUCKET_MS = 10 * 60 * 1000;
const MSHOTS_POLL_ATTEMPTS = 7;
const MSHOTS_POLL_DELAY_MS = 2500;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function addScreenshotCacheBuster(targetUrl) {
    try {
        const url = new URL(targetUrl);
        url.searchParams.set('shot', String(Math.floor(Date.now() / SCREENSHOT_CACHE_BUCKET_MS)));
        return url.toString();
    } catch (error) {
        return targetUrl;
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
        throw new Error(`HTTP ${response.status}: ${String(errorText).slice(0, 200)}`);
    }

    const contentType = response.headers?.get?.('content-type') || '';
    const buffer = await response.arrayBuffer();
    const image = validateScreenshotImage(buffer, contentType);
    if (!image) {
        throw new Error(`Invalid image (${contentType || 'unknown type'}, ${buffer.byteLength} bytes)`);
    }
    return image;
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
