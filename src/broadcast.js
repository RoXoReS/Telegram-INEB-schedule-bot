import { UserStorage, GroupStorage, ScheduleStorage } from './storage.js';
import { getScheduleType, shouldNotifyForFile } from './schedule-utils.js';
import { parseEducationType } from './utils.js';
import { addActiveJobId, readActiveJobIds, removeActiveJobId } from './active-job-index.js';
import {
    createSchedulePhotoCallbackData,
    buildSchedulePhotoReplyMarkup
} from './schedule-photo-callback.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const MAX_SEND_ATTEMPTS = 4;
const BROADCAST_BATCH_SIZE = 10;
const BROADCAST_BATCH_DELAY_MS = 1000;
const SCHEDULE_BROADCAST_JOB_PREFIX = 'schedule_broadcast_job_';
const SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY = 'schedule_broadcast_jobs_active';
const SCHEDULE_BROADCAST_JOB_TTL_SECONDS = 24 * 60 * 60; // сутки на досылку очереди
const SCHEDULE_BROADCAST_CHUNK_SIZE = 12; // 12 файлов + служебные fetch на инвокацию
const SCHEDULE_BROADCAST_STALE_JOB_MS = 90 * 1000;
const SCHEDULE_BROADCAST_CONTINUE_PATH = '/internal/schedule-broadcast-continue';
const normalizeEducationType = (value) => String(value || 'СПО').trim().toUpperCase();

function generateScheduleJobId() {
    try {
        if (globalThis.crypto?.randomUUID) {
            return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        }
    } catch (error) {
        // Используем fallback ниже
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 12);
}

function generateScheduleJobSecret() {
    try {
        if (globalThis.crypto?.randomUUID) {
            return globalThis.crypto.randomUUID().replace(/-/g, '');
        }
    } catch (error) {
        // Используем fallback ниже
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
        .replace(/[^a-zA-Z0-9]/g, '')
        .slice(0, 32);
}

function safeCompareStrings(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

function getScheduleBroadcastJobKey(jobId) {
    return `${SCHEDULE_BROADCAST_JOB_PREFIX}${jobId}`;
}

async function saveScheduleBroadcastJob(env, job) {
    await env.ADMIN_STORAGE.put(
        getScheduleBroadcastJobKey(job.jobId),
        JSON.stringify(job),
        { expirationTtl: SCHEDULE_BROADCAST_JOB_TTL_SECONDS }
    );
}

async function loadScheduleBroadcastJob(env, jobId) {
    if (!jobId || !env?.ADMIN_STORAGE) return null;
    try {
        const raw = await env.ADMIN_STORAGE.get(getScheduleBroadcastJobKey(jobId));
        if (!raw) return null;
        const job = JSON.parse(raw);
        if (!job || typeof job !== 'object' || !Array.isArray(job.recipients)) return null;
        return job;
    } catch (error) {
        console.error('Error loading schedule broadcast job:', error);
        return null;
    }
}

async function deleteScheduleBroadcastJob(env, jobId) {
    if (!jobId || !env?.ADMIN_STORAGE) return;
    try {
        await env.ADMIN_STORAGE.delete(getScheduleBroadcastJobKey(jobId));
    } catch (error) {
        console.error('Error deleting schedule broadcast job:', error);
    }
    await removeActiveJobId(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY, jobId);
}

// Создаем упрощенный Telegram отправитель
class SimpleTelegramSender {
    constructor(botToken) {
        this.botToken = botToken;
    }

    async sendMessage(chatId, text) {
        const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
        
        const body = {
            chat_id: chatId,
            text: text,
            parse_mode: 'HTML'
        };
        
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            
            if (!response.ok) {
                console.error('Telegram API error:', await response.text());
                return null;
            }
            
            return await response.json();
        } catch (error) {
            console.error('Error sending message:', error);
            return null;
        }
    }

    async sendDocument(chatId, documentBuffer, fileName, caption = '', replyMarkup = null) {
        const url = `https://api.telegram.org/bot${this.botToken}/sendDocument`;
        
        if (!documentBuffer || documentBuffer.byteLength === 0) {
            console.error(`Cannot send empty document to ${chatId}: ${fileName}`);
            return false;
        }

        let mimeType = 'application/octet-stream';
        if (fileName.toLowerCase().endsWith('.pdf')) {
            mimeType = 'application/pdf';
        } else if (fileName.toLowerCase().endsWith('.xlsx')) {
            mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        } else if (fileName.toLowerCase().endsWith('.xls')) {
            mimeType = 'application/vnd.ms-excel';
        }

        for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
            try {
                const formData = new FormData();
                formData.append('chat_id', chatId.toString());
                formData.append('caption', caption);
                formData.append('parse_mode', 'HTML');
                if (replyMarkup) {
                    formData.append('reply_markup', JSON.stringify(replyMarkup));
                }
                
                const blob = new Blob([documentBuffer], { type: mimeType });
                formData.append('document', blob, fileName);
                
                const response = await fetch(url, {
                    method: 'POST',
                    body: formData
                });
                
                if (response.ok) {
                    console.log('✅ Document sent successfully via Telegram');
                    return true;
                }
                
                const errorText = await response.text();
                console.error(`❌ Telegram Document API error for ${chatId}:`, errorText);
                
                const retryable = response.status === 429 || response.status >= 500;
                if (!retryable || attempt === MAX_SEND_ATTEMPTS) {
                    return false;
                }
                
                let delayMs = Math.min(1000 * attempt, 5000);
                if (response.status === 429) {
                    try {
                        const errorData = JSON.parse(errorText);
                        const retryAfter = errorData?.parameters?.retry_after;
                        if (typeof retryAfter === 'number' && retryAfter > 0) {
                            delayMs = Math.min(retryAfter * 1000, 30000);
                        }
                    } catch (parseError) {
                        // Используем задержку по умолчанию
                    }
                }
                
                console.log(`⏳ Retrying send to ${chatId} in ${delayMs}ms (attempt ${attempt}/${MAX_SEND_ATTEMPTS})`);
                await sleep(delayMs);
            } catch (error) {
                console.error(`💥 Error sending document to ${chatId}:`, error);
                if (attempt === MAX_SEND_ATTEMPTS) {
                    return false;
                }
                await sleep(1000 * attempt);
            }
        }

        return false;
    }
}

async function loadScheduleBroadcastResources(env, fileName) {
    const scheduleStorage = new ScheduleStorage(env);
    const cachedPdf = await scheduleStorage.pdfCache.getPDF(fileName);
    const pdfBuffer = cachedPdf && cachedPdf.byteLength > 5 * 1024 ? cachedPdf : null;
    const pdfFileName = pdfBuffer
        ? fileName.replace(/\.xlsx$/i, '.pdf').replace(/\.xls$/i, '.pdf')
        : null;

    let excelBufferPromise = null;
    const getExcelBuffer = () => {
        if (!excelBufferPromise) {
            excelBufferPromise = scheduleStorage.getSchedule(fileName)
                .then(scheduleData => scheduleData && scheduleData.file ? scheduleData.file : null)
                .catch(error => {
                    console.error(`💥 Error loading Excel file ${fileName}:`, error);
                    return null;
                });
        }
        return excelBufferPromise;
    };

    if (!pdfBuffer) {
        const excelBuffer = await getExcelBuffer();
        if (!excelBuffer) {
            return { error: `Файл не найден в хранилище: ${fileName}` };
        }
    }

    return { pdfBuffer, pdfFileName, fileName, getExcelBuffer };
}

async function createSchedulePhotoMarkup(env, job, recipient) {
    if (!recipient.screenshotEnabled) return null;
    try {
        const callbackData = await createSchedulePhotoCallbackData(env, {
            week: job.screenshotWeek,
            educationType: job.educationType,
            group: recipient.selectedGroup || null
        });
        return buildSchedulePhotoReplyMarkup(callbackData);
    } catch (error) {
        console.warn(`⚠️ Failed to build photo button for ${recipient.chatId}:`, error?.message || error);
        return null;
    }
}

async function sendScheduleBroadcastToRecipient(env, job, sender, resources, recipient) {
    const { chatId } = recipient;
    try {
        const replyMarkup = await createSchedulePhotoMarkup(env, job, recipient);

        if (resources.pdfBuffer) {
            const success = await sender.sendDocument(chatId, resources.pdfBuffer, resources.pdfFileName, job.broadcastMessage, replyMarkup);
            if (success) {
                console.log(`✅ PDF sent to ${chatId}: ${job.fileName}`);
                return true;
            }
            console.warn(`⚠️ PDF send failed for ${chatId}, falling back to Excel: ${job.fileName}`);
        }

        const excelBuffer = await resources.getExcelBuffer();
        if (excelBuffer) {
            const success = await sender.sendDocument(chatId, excelBuffer, job.fileName, job.broadcastMessage, replyMarkup);
            if (success) {
                console.log(`✅ Excel sent to ${chatId}: ${job.fileName}`);
                return true;
            }
        }

        console.log(`❌ Failed to send schedule to ${chatId}: ${job.fileName}`);
        return false;
    } catch (error) {
        console.error(`💥 Error sending to ${chatId}:`, error);
        return false;
    }
}

async function deliverScheduleBroadcastChunk(env, job, recipients) {
    const resources = await loadScheduleBroadcastResources(env, job.fileName);
    if (resources.error) {
        return {
            error: resources.error,
            sentCount: 0,
            failed: recipients.map(recipient => `${recipient.kind}_${recipient.chatId}`)
        };
    }

    const sender = new SimpleTelegramSender(env.BOT_TOKEN);
    let sentCount = 0;
    const failed = [];

    for (let i = 0; i < recipients.length; i += BROADCAST_BATCH_SIZE) {
        const batch = recipients.slice(i, i + BROADCAST_BATCH_SIZE);
        const results = await Promise.all(batch.map(async (recipient) => ({
            recipient,
            success: await sendScheduleBroadcastToRecipient(env, job, sender, resources, recipient)
        })));

        for (const result of results) {
            if (result.success) {
                sentCount++;
            } else {
                failed.push(`${result.recipient.kind}_${result.recipient.chatId}`);
            }
        }

        if (i + BROADCAST_BATCH_SIZE < recipients.length) {
            await sleep(BROADCAST_BATCH_DELAY_MS);
        }
    }

    return { sentCount, failed };
}

async function triggerScheduleBroadcastContinuation(env, job, options = {}) {
    const origin = options.origin || job.origin || env.WORKER_URL;
    if (!origin) {
        console.warn(`⚠️ Cannot trigger schedule broadcast continuation: missing origin for job ${job.jobId}`);
        return false;
    }

    const url = `${String(origin).replace(/\/+$/, '')}${SCHEDULE_BROADCAST_CONTINUE_PATH}`;
    const body = JSON.stringify({
        jobId: job.jobId,
        secret: job.secret,
        expectedOffset: Number.isInteger(Number(job.offset)) ? Number(job.offset) : 0
    });

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body
        });
        const ok = !response || response.ok !== false;
        if (!ok) {
            console.error(`❌ Schedule broadcast continuation request failed: ${response?.status ?? 'unknown'}`);
        }
        try {
            await response?.text?.();
        } catch (readError) {
            // Тело ответа не важно
        }
        return ok;
    } catch (error) {
        console.error('❌ Error triggering schedule broadcast continuation:', error);
        return false;
    }
}

/**
 * Обрабатывает один ограниченный кусок очереди уведомлений о расписании.
 * Состояние очереди хранится в ADMIN_STORAGE, чтобы переживать инвокации.
 */
export async function runScheduleBroadcastChunk(env, job, options = {}) {
    if (!job || job.status !== 'active') return job;

    const recipients = Array.isArray(job.recipients) ? job.recipients : [];
    const total = recipients.length;
    const start = Math.max(0, Number.isFinite(Number(job.offset)) ? Number(job.offset) : 0);
    const end = Math.min(start + SCHEDULE_BROADCAST_CHUNK_SIZE, total);
    const chunk = recipients.slice(start, end);

    let chunkResult = { sentCount: 0, failed: [] };
    let fileError = null;
    if (chunk.length > 0) {
        const result = await deliverScheduleBroadcastChunk(env, job, chunk);
        if (result.error) fileError = result.error;
        chunkResult = { sentCount: result.sentCount || 0, failed: result.failed || [] };
    }

    job.offset = end;
    job.sentCount = (Number(job.sentCount) || 0) + chunkResult.sentCount;
    job.failed = Array.isArray(job.failed)
        ? job.failed.concat(chunkResult.failed)
        : chunkResult.failed.slice();

    if (fileError) {
        for (const recipient of recipients.slice(end)) {
            job.failed.push(`${recipient.kind}_${recipient.chatId}`);
        }
        job.offset = total;
        console.error(`❌ Schedule broadcast job ${job.jobId} stopped: ${fileError}`);
    }

    job.updatedAt = new Date().toISOString();
    const finished = job.offset >= total;

    if (!finished) {
        try {
            await saveScheduleBroadcastJob(env, job);
        } catch (error) {
            console.error('Error saving schedule broadcast job progress:', error);
            try {
                await saveScheduleBroadcastJob(env, job);
            } catch (retryError) {
                console.error('Error saving schedule broadcast job progress after retry:', retryError);
                return job;
            }
        }

        const continuation = triggerScheduleBroadcastContinuation(env, job, {
            origin: options.origin || job.origin || env.WORKER_URL
        });
        const ctx = options.ctx || null;
        if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(continuation);
        } else {
            await continuation;
        }
        return job;
    }

    job.status = 'completed';
    job.completedAt = job.updatedAt;
    console.log(`📨 Schedule notification job ${job.jobId} completed: ${job.sentCount || 0}/${total} (${job.fileName})`);
    if (Array.isArray(job.failed) && job.failed.length > 0) {
        console.error(`❌ Failed to notify ${job.failed.length} recipients: ${job.failed.join(', ')}`);
    }
    await deleteScheduleBroadcastJob(env, job.jobId);
    return job;
}

export async function continueScheduleBroadcastJob(env, jobId, secret, options = {}) {
    const job = await loadScheduleBroadcastJob(env, jobId);
    if (!job) {
        return { ok: false, status: 404, error: 'not_found' };
    }
    if (!safeCompareStrings(String(job.secret || ''), String(secret || ''))) {
        return { ok: false, status: 403, error: 'forbidden' };
    }
    if (job.status !== 'active') {
        return { ok: true, status: 200, job };
    }

    const expectedOffset = Number.isInteger(options.expectedOffset) && options.expectedOffset >= 0
        ? options.expectedOffset
        : null;
    if (expectedOffset !== null && (Number(job.offset) || 0) !== expectedOffset) {
        // Защита от повторной отправки куска при устаревшем чтении KV.
        console.warn(`⚠️ Skipping schedule broadcast job ${jobId}: offset ${job.offset} != expected ${expectedOffset}`);
        return { ok: true, status: 200, job, skipped: true };
    }

    const updated = await runScheduleBroadcastChunk(env, job, options);
    return { ok: true, status: 200, job: updated };
}

/**
 * Резервное продолжение зависшей очереди уведомлений о расписании из ежеминутного cron.
 * Обрабатывает один кусок напрямую, не полагаясь на self-fetch.
 * Использует индекс активных задач через get(), чтобы не тратить KV list-лимит.
 */
export async function resumeStaleScheduleBroadcastJobs(env, ctx = null) {
    if (!env?.ADMIN_STORAGE) return 0;
    const jobIds = await readActiveJobIds(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY);
    if (jobIds.length === 0) return 0;

    const now = Date.now();
    for (const jobId of jobIds) {
        if (!jobId) continue;
        try {
            const raw = await env.ADMIN_STORAGE.get(getScheduleBroadcastJobKey(jobId));
            if (!raw) {
                await removeActiveJobId(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY, jobId);
                continue;
            }
            let job;
            try {
                job = JSON.parse(raw);
            } catch (parseError) {
                await removeActiveJobId(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY, jobId);
                continue;
            }
            if (!job || typeof job !== 'object' || job.status !== 'active') {
                await removeActiveJobId(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY, jobId);
                continue;
            }
            if (!job.jobId || !job.secret || !Array.isArray(job.recipients)) {
                await removeActiveJobId(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY, jobId);
                continue;
            }

            const updatedAtMs = Date.parse(job.updatedAt || job.createdAt || '') || 0;
            if (now - updatedAtMs < SCHEDULE_BROADCAST_STALE_JOB_MS) continue;

            console.log(`♻️ Resuming stale schedule broadcast job ${job.jobId}`);
            await runScheduleBroadcastChunk(env, job, { ctx, origin: job.origin || env.WORKER_URL });
            return 1;
        } catch (error) {
            console.error('Error resuming stale schedule broadcast job:', error);
        }
    }
    return 0;
}

// Функция для получения информации о периоде расписания
function getSchedulePeriodInfo(fileName) {
    const patterns = [
        /(\d{1,2})[._](\d{1,2})[._](\d{4})[^\d]*(\d{1,2})[._](\d{1,2})[._](\d{4})/,
        /(\d{1,2})\.(\d{1,2})\.(\d{4})[^\d]*(\d{1,2})\.(\d{1,2})\.(\d{4})/,
    ];
    
    for (const pattern of patterns) {
        const match = fileName.match(pattern);
        if (match) {
            let startDay, startMonth, startYear, endDay, endMonth, endYear;
            
            if (pattern.toString().includes('[._]')) {
                [, startDay, startMonth, startYear, endDay, endMonth, endYear] = match;
            } else {
                [, startDay, startMonth, startYear, endDay, endMonth, endYear] = match;
            }
            
            const startDate = new Date(startYear, startMonth - 1, startDay);
            const endDate = new Date(endYear, endMonth - 1, endDay);
            
            if (!isNaN(startDate.getTime()) && !isNaN(endDate.getTime()) && startDate <= endDate) {
                const startStr = startDate.toLocaleDateString('ru-RU', {
                    day: '2-digit',
                    month: '2-digit',
                    year: 'numeric'
                });
                const endStr = endDate.toLocaleDateString('ru-RU', {
                    day: '2-digit',
                    month: '2-digit',
                    year: 'numeric'
                });
                return `📅 Период: <b>${startStr} - ${endStr}</b>`;
            }
        }
    }
    
    // Если не удалось распарсить даты
    const fileNameLower = fileName.toLowerCase();
    if (fileNameLower.includes('текущ')) return '📅 <b>Текущая неделя</b>';
    if (fileNameLower.includes('следующ')) return '📅 <b>Следующая неделя</b>';
    
    return '📅 <b>Актуальное расписание</b>';
}

export async function broadcastNewSchedule(env, file, isUpdate = false, options = {}) {
    try {
        const targetChatIds = Array.isArray(options.targetChatIds) ? options.targetChatIds : null;
        const isTestBroadcast = targetChatIds && targetChatIds.length > 0;

        // Проверяем, нужно ли уведомлять о этом файле
        if (!options.force && !shouldNotifyForFile(file.fileName, isUpdate)) {
            console.log(`❌ Не уведомляем о файле: ${file.fileName}, isUpdate: ${isUpdate}`);
            return { sentCount: 0, total: 0, failed: [], skipped: true };
        }
        
        const userStorage = new UserStorage(env);
        const groupStorage = new GroupStorage(env);
        
        const educationType = parseEducationType(file.fileName);
        if (!educationType) {
            console.log(`Cannot determine education type for: ${file.fileName}`);
            return { sentCount: 0, total: 0, failed: [], error: `Не удалось определить тип образования из файла: ${file.fileName}` };
        }

        console.log(`📨 Broadcasting schedule: ${file.fileName}, type: ${educationType}, isUpdate: ${isUpdate}${isTestBroadcast ? ', TEST MODE' : ''}`);

        const recipients = [];
        const seenRecipients = new Set();

        if (isTestBroadcast) {
            for (const rawChatId of targetChatIds) {
                if (rawChatId === undefined || rawChatId === null) continue;
                
                const chatId = typeof rawChatId === 'number' ? rawChatId : String(rawChatId);
                const isGroup = (typeof chatId === 'number' && chatId < 0) ||
                    (typeof chatId === 'string' && chatId.startsWith('-'));
                const kind = isGroup ? 'group' : 'user';
                const recipientKey = `${kind}:${chatId}`;
                if (seenRecipients.has(recipientKey)) continue;
                seenRecipients.add(recipientKey);

                let recipientSettings = null;
                try {
                    recipientSettings = isGroup
                        ? await groupStorage.getGroup(chatId)
                        : await userStorage.getUser(chatId);
                } catch (error) {
                    console.warn(`⚠️ Failed to load settings for test recipient ${chatId}:`, error?.message || error);
                }

                recipients.push({
                    chatId,
                    kind,
                    screenshotEnabled: recipientSettings?.experimental_screenshot === true,
                    selectedGroup: recipientSettings?.selected_group || null
                });
            }
        } else {
            const allUsers = await userStorage.getAllUsers();
            const allGroups = await groupStorage.getAllGroups();

            for (const user of allUsers) {
                if (user.auto_updates !== true) continue;
                if (normalizeEducationType(user.education_type) !== educationType) continue;
                
                const chatId = user.user_id ?? user.id;
                if (chatId === undefined || chatId === null) {
                    console.warn('⚠️ Skipping user without id:', user);
                    continue;
                }
                
                const recipientKey = `user:${chatId}`;
                if (seenRecipients.has(recipientKey)) continue;
                seenRecipients.add(recipientKey);
                recipients.push({
                    chatId,
                    kind: 'user',
                    screenshotEnabled: user.experimental_screenshot === true,
                    selectedGroup: user.selected_group || null
                });
            }

            for (const group of allGroups) {
                if (group.auto_updates !== true) continue;
                if (normalizeEducationType(group.education_type) !== educationType) continue;
                
                const chatId = group.group_id ?? group.id;
                if (chatId === undefined || chatId === null) {
                    console.warn('⚠️ Skipping group without id:', group);
                    continue;
                }
                
                const recipientKey = `group:${chatId}`;
                if (seenRecipients.has(recipientKey)) continue;
                seenRecipients.add(recipientKey);
                recipients.push({
                    chatId,
                    kind: 'group',
                    screenshotEnabled: group.experimental_screenshot === true,
                    selectedGroup: group.selected_group || null
                });
            }
        }

        const userRecipientsCount = recipients.filter(recipient => recipient.kind === 'user').length;
        const groupRecipientsCount = recipients.length - userRecipientsCount;
        if (isTestBroadcast) {
            console.log(`🧪 Test broadcast recipients: ${userRecipientsCount} users, ${groupRecipientsCount} groups`);
        } else {
            console.log(`Found ${userRecipientsCount} users and ${groupRecipientsCount} groups with auto-updates for ${educationType}`);
        }

        if (recipients.length === 0) {
            console.log('No recipients found for broadcast');
            return { sentCount: 0, total: 0, failed: [] };
        }

        // Определяем тип расписания (текущая или следующая неделя)
        const scheduleType = getScheduleType(file.fileName);
        const periodInfo = getSchedulePeriodInfo(file.fileName);
        
        // Только два типа уведомлений:
        let broadcastMessage = '';
        if (scheduleType === 'next' && !isUpdate) {
            // Новое расписание на следующую неделю
            broadcastMessage = `📅 <b>Появилось расписание на следующую неделю!</b>\n${periodInfo}`;
        } else if (scheduleType === 'current' && isUpdate) {
            // Обновление расписания на текущую неделю
            broadcastMessage = `🔄 <b>Обновлено расписание на текущую неделю!</b>\n${periodInfo}`;
        } else if (options.force) {
            if (scheduleType === 'current' || scheduleType === 'both') {
                broadcastMessage = `🔄 <b>Обновлено расписание на текущую неделю!</b>\n${periodInfo}`;
            } else {
                broadcastMessage = `📅 <b>Появилось расписание на следующую неделю!</b>\n${periodInfo}`;
            }
        } else {
            // Не должно доходить сюда благодаря shouldNotifyForFile
            console.log(`❌ Неправильный тип уведомления: scheduleType=${scheduleType}, isUpdate=${isUpdate}`);
            return { sentCount: 0, total: 0, failed: [], skipped: true };
        }

        const resources = await loadScheduleBroadcastResources(env, file.fileName);
        if (resources.error) {
            console.error(`❌ Schedule file not found in storage: ${file.fileName}`);
            return {
                sentCount: 0,
                total: recipients.length,
                failed: recipients.map(r => `${r.kind}_${r.chatId}`),
                error: resources.error
            };
        }

        const screenshotWeek = scheduleType === 'next' ? 'next' : 'current';
        const notificationJob = {
            fileName: file.fileName,
            broadcastMessage,
            scheduleType,
            educationType,
            screenshotWeek
        };

        // Тестовые рассылки (3 ID) и явный синхронный режим отправляем сразу,
        // чтобы вернуть точный результат вызывающему коду.
        if (isTestBroadcast || options.synchronous) {
            const sender = new SimpleTelegramSender(env.BOT_TOKEN);
            let sentCount = 0;
            const failedList = [];

            for (let i = 0; i < recipients.length; i += BROADCAST_BATCH_SIZE) {
                const batch = recipients.slice(i, i + BROADCAST_BATCH_SIZE);
                const results = await Promise.all(batch.map(async (recipient) => ({
                    recipient,
                    success: await sendScheduleBroadcastToRecipient(env, notificationJob, sender, resources, recipient)
                })));

                for (const result of results) {
                    if (result.success) {
                        sentCount++;
                    } else {
                        failedList.push(`${result.recipient.kind}_${result.recipient.chatId}`);
                    }
                }

                if (i + BROADCAST_BATCH_SIZE < recipients.length) {
                    await sleep(BROADCAST_BATCH_DELAY_MS);
                }
            }

            console.log(`📨 Notifications sent: ${sentCount}/${recipients.length} (type: ${scheduleType === 'next' ? 'new_next_week' : 'update_current_week'})`);
            if (failedList.length > 0) {
                console.error(`❌ Failed to notify ${failedList.length} recipients: ${failedList.join(', ')}`);
            }
            return { sentCount, total: recipients.length, failed: failedList };
        }

        // Обычные уведомления ставим в сохраняемую очередь: по 12 получателей
        // на инвокацию, чтобы не упереться в лимит Cloudflare Workers Free
        // в 50 fetch-subrequests на вызов (особенно в cron с проверкой ВК/PDF).
        const now = new Date().toISOString();
        const job = {
            jobId: generateScheduleJobId(),
            secret: generateScheduleJobSecret(),
            status: 'active',
            kind: 'schedule',
            fileName: file.fileName,
            educationType,
            scheduleType,
            screenshotWeek,
            broadcastMessage,
            recipients,
            total: recipients.length,
            offset: 0,
            sentCount: 0,
            failed: [],
            origin: options.origin || env.WORKER_URL || null,
            createdAt: now,
            updatedAt: now
        };
        await saveScheduleBroadcastJob(env, job);
        await addActiveJobId(env.ADMIN_STORAGE, SCHEDULE_BROADCAST_ACTIVE_INDEX_KEY, job.jobId);

        // Запускаем первый кусок в отдельной инвокации: создающий вызов может
        // быть cron-проверкой ВК с уже израсходованными fetch-subrequests.
        const continuation = triggerScheduleBroadcastContinuation(env, job, {
            origin: job.origin || env.WORKER_URL
        });
        const ctx = options.ctx || null;
        if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(continuation);
        } else {
            await continuation;
        }

        return {
            sentCount: 0,
            total: recipients.length,
            failed: [],
            queued: true,
            jobId: job.jobId
        };

    } catch (error) {
        console.error('Error broadcasting new schedule:', error);
        return { sentCount: 0, total: 0, failed: [], error: error.message };
    }
}