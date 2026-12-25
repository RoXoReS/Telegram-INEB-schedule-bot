// Inline-кнопка «Показать фото» под уведомлениями о расписании.
// Callback data всегда <= 64 байт (ограничение Telegram).
// Формат: shot:v1:<week>:<education>:<base64url(group)>
// Для слишком длинных названий групп контекст сохраняется в METADATA_STORAGE:
// shot:v1:t:<token>

export const SCHEDULE_PHOTO_CALLBACK_PREFIX = 'shot:v1:';
export const SCHEDULE_PHOTO_BUTTON_TEXT = '📷 Показать фото';

const MAX_CALLBACK_DATA_BYTES = 64;
const MAX_GROUP_LENGTH = 200;
const PHOTO_CONTEXT_KEY_PREFIX = 'photo_cb_';
const PHOTO_CONTEXT_TTL_SECONDS = 30 * 24 * 60 * 60;

const WEEK_CODES = { current: 'c', next: 'n' };
const WEEK_BY_CODE = { c: 'current', n: 'next' };
const EDUCATION_CODES = { 'СПО': 'spo', 'ВО': 'vo' };
const EDUCATION_BY_CODE = { spo: 'СПО', vo: 'ВО' };

function getByteLength(value) {
    return new TextEncoder().encode(String(value)).byteLength;
}

function normalizeEducationType(value) {
    const normalized = String(value ?? '').trim().toUpperCase();
    if (normalized === 'СПО' || normalized === 'SPO') return 'СПО';
    if (normalized === 'ВО' || normalized === 'VO' || normalized === 'ВЫСШЕЕ') return 'ВО';
    return null;
}

function utf8ToBase64Url(value) {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

function base64UrlToUtf8(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
        return null;
    }
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    try {
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
        return null;
    }
}

function normalizeGroup(group) {
    if (group === undefined || group === null) return '';
    const trimmed = String(group).trim();
    if (!trimmed) return '';
    if (trimmed.length > MAX_GROUP_LENGTH) return null;
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    return trimmed;
}

function validateContext(week, educationType, group) {
    if (week !== 'current' && week !== 'next') return null;
    const normalizedEducation = normalizeEducationType(educationType);
    if (!normalizedEducation) return null;
    const normalizedGroup = normalizeGroup(group);
    if (normalizedGroup === null) return null;
    return {
        week,
        educationType: normalizedEducation,
        group: normalizedGroup || null
    };
}

function generateContextToken() {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Синхронно строит callback data, если контекст помещается в 64 байта.
 */
export function buildSchedulePhotoCallbackData({ week, educationType, group = null }) {
    const context = validateContext(week, educationType, group);
    if (!context) return null;

    const weekCode = WEEK_CODES[context.week];
    const educationCode = EDUCATION_CODES[context.educationType];
    const encodedGroup = context.group ? utf8ToBase64Url(context.group) : '';
    const data = `${SCHEDULE_PHOTO_CALLBACK_PREFIX}${weekCode}:${educationCode}:${encodedGroup}`;

    return getByteLength(data) <= MAX_CALLBACK_DATA_BYTES ? data : null;
}

/**
 * Строит callback data для кнопки. Если группа не помещается в лимит Telegram,
 * сохраняет контекст в KV и возвращает короткий токен.
 */
export async function createSchedulePhotoCallbackData(env, contextInput) {
    const context = validateContext(
        contextInput?.week,
        contextInput?.educationType,
        contextInput?.group ?? null
    );
    if (!context) return null;

    const inlineData = buildSchedulePhotoCallbackData(context);
    if (inlineData) return inlineData;

    const storage = env?.METADATA_STORAGE;
    if (!storage || typeof storage.put !== 'function') {
        console.warn('⚠️ Cannot store long screenshot callback context: METADATA_STORAGE unavailable');
        return null;
    }

    const token = generateContextToken();
    const data = `${SCHEDULE_PHOTO_CALLBACK_PREFIX}t:${token}`;
    if (getByteLength(data) > MAX_CALLBACK_DATA_BYTES) return null;

    try {
        await storage.put(`${PHOTO_CONTEXT_KEY_PREFIX}${token}`, JSON.stringify({
            week: context.week,
            educationType: context.educationType,
            group: context.group
        }), { expirationTtl: PHOTO_CONTEXT_TTL_SECONDS });
        return data;
    } catch (error) {
        console.warn('⚠️ Failed to store screenshot callback context:', error?.message || error);
        return null;
    }
}

/**
 * Разбирает и валидирует callback data кнопки «Показать фото».
 * Возвращает { week, educationType, group } или null.
 */
export async function parseSchedulePhotoCallbackData(data, env) {
    if (typeof data !== 'string' || !data.startsWith(SCHEDULE_PHOTO_CALLBACK_PREFIX)) {
        return null;
    }
    if (getByteLength(data) > MAX_CALLBACK_DATA_BYTES) {
        return null;
    }

    const payload = data.slice(SCHEDULE_PHOTO_CALLBACK_PREFIX.length);
    const parts = payload.split(':');

    if (parts[0] === 't') {
        if (parts.length !== 2 || !/^[a-f0-9]{24}$/.test(parts[1])) {
            return null;
        }
        const storage = env?.METADATA_STORAGE;
        if (!storage || typeof storage.get !== 'function') {
            return null;
        }
        try {
            const raw = await storage.get(`${PHOTO_CONTEXT_KEY_PREFIX}${parts[1]}`);
            if (!raw) return null;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== 'object') return null;
            return validateContext(parsed.week, parsed.educationType, parsed.group);
        } catch (error) {
            console.warn('⚠️ Failed to read screenshot callback context:', error?.message || error);
            return null;
        }
    }

    if (parts.length !== 3) return null;
    const [weekCode, educationCode, groupToken] = parts;
    const week = WEEK_BY_CODE[weekCode];
    const educationType = EDUCATION_BY_CODE[educationCode];
    if (!week || !educationType) return null;

    let group = null;
    if (groupToken) {
        if (!/^[A-Za-z0-9_-]+$/.test(groupToken)) return null;
        group = base64UrlToUtf8(groupToken);
        if (group === null) return null;
    }

    return validateContext(week, educationType, group);
}

export function buildSchedulePhotoReplyMarkup(callbackData) {
    if (!callbackData) return null;
    return {
        inline_keyboard: [[
            {
                text: SCHEDULE_PHOTO_BUTTON_TEXT,
                callback_data: callbackData
            }
        ]]
    };
}
