import { UserStorage, GroupStorage, ScheduleStorage } from './storage.js';
import { getScheduleType, shouldNotifyForFile } from './schedule-utils.js';
import { parseEducationType, escapeHtml } from './utils.js';
import { fetchScheduleScreenshots, getScheduleCacheVersion } from './screenshot.js';
import { sendTelegramPhotoAlbum } from './telegram-media.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const MAX_SEND_ATTEMPTS = 4;
const BROADCAST_BATCH_SIZE = 10;
const BROADCAST_BATCH_DELAY_MS = 1000;
const normalizeEducationType = (value) => String(value || 'СПО').trim().toUpperCase();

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

    async sendPhotoAlbum(chatId, photos) {
        return sendTelegramPhotoAlbum(this.botToken, chatId, photos);
    }

    async sendDocument(chatId, documentBuffer, fileName, caption = '') {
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

    async sendPhoto(chatId, photoBuffer, fileName, caption = '', mimeType = 'image/png') {
        const url = `https://api.telegram.org/bot${this.botToken}/sendPhoto`;

        if (!photoBuffer || photoBuffer.byteLength === 0) {
            console.error(`Cannot send empty photo to ${chatId}: ${fileName}`);
            return false;
        }

        try {
            const formData = new FormData();
            formData.append('chat_id', chatId.toString());
            formData.append('caption', caption);
            formData.append('parse_mode', 'HTML');
            const blob = new Blob([photoBuffer], { type: mimeType });
            formData.append('photo', blob, fileName);

            const response = await fetch(url, {
                method: 'POST',
                body: formData
            });

            if (response.ok) {
                console.log('✅ Photo sent successfully via Telegram');
                return true;
            }

            const errorText = await response.text();
            console.error(`❌ Telegram Photo API error for ${chatId}:`, errorText);
            return false;
        } catch (error) {
            console.error(`💥 Error sending photo to ${chatId}:`, error);
            return false;
        }
    }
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
        const scheduleStorage = new ScheduleStorage(env);
        const telegramSender = new SimpleTelegramSender(env.BOT_TOKEN);
        
        const educationType = parseEducationType(file.fileName);
        if (!educationType) {
            console.log(`Cannot determine education type for: ${file.fileName}`);
            return { sentCount: 0, total: 0, failed: [], error: `Не удалось определить тип образования из файла: ${file.fileName}` };
        }

        let storedScheduleMetadata = null;
        try {
            const rawMetadata = await env?.METADATA_STORAGE?.get?.(file.fileName);
            if (rawMetadata) {
                if (typeof rawMetadata === 'string') {
                    const parsed = JSON.parse(rawMetadata);
                    if (parsed && typeof parsed === 'object') {
                        storedScheduleMetadata = parsed;
                    }
                } else if (typeof rawMetadata === 'object') {
                    storedScheduleMetadata = rawMetadata;
                }
            }
        } catch (error) {
            console.warn(`⚠️ Failed to read metadata for schedule version: ${file.fileName}`, error?.message || error);
        }

        let scheduleFileBuffer = file.fileBuffer ?? null;
        if (!scheduleFileBuffer && typeof scheduleStorage.getSchedule === 'function') {
            try {
                const storedSchedule = await scheduleStorage.getSchedule(file.fileName);
                if (storedSchedule?.file) {
                    scheduleFileBuffer = storedSchedule.file;
                }
            } catch (error) {
                console.warn(`⚠️ Failed to load schedule file for versioning: ${file.fileName}`, error?.message || error);
            }
        }

        const scheduleVersion = getScheduleCacheVersion({
            ...file,
            fileBuffer: scheduleFileBuffer ?? file.fileBuffer,
            fileName: file.fileName,
            metadata: {
                ...(file.metadata && typeof file.metadata === 'object' ? file.metadata : {}),
                ...(storedScheduleMetadata || {})
            }
        });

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
                recipients.push({ chatId, kind });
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

        // Загружаем файл один раз для всех получателей
        const cachedPdf = await scheduleStorage.pdfCache.getPDF(file.fileName);
        const pdfBuffer = cachedPdf && cachedPdf.byteLength > 5 * 1024 ? cachedPdf : null;
        const pdfFileName = pdfBuffer
            ? file.fileName.replace(/\.xlsx$/i, '.pdf').replace(/\.xls$/i, '.pdf')
            : null;

        let excelBufferPromise = null;
        const getExcelBuffer = () => {
            if (!excelBufferPromise) {
                excelBufferPromise = scheduleStorage.getSchedule(file.fileName)
                    .then(scheduleData => scheduleData && scheduleData.file ? scheduleData.file : null)
                    .catch(error => {
                        console.error(`💥 Error loading Excel file ${file.fileName}:`, error);
                        return null;
                    });
            }
            return excelBufferPromise;
        };

        if (!pdfBuffer) {
            const excelBuffer = await getExcelBuffer();
            if (!excelBuffer) {
                console.error(`❌ Schedule file not found in storage: ${file.fileName}`);
                return { sentCount: 0, total: recipients.length, failed: recipients.map(r => `${r.kind}_${r.chatId}`), error: `Файл не найден в хранилище: ${file.fileName}` };
            }
        }

        const webWeek = scheduleType === 'next' ? 'next' : 'current';
        const screenshotCache = new Map();
        const screenshotQueue = [];
        let activeScreenshots = 0;
        const MAX_SCREENSHOT_CONCURRENCY = 2;

        const processScreenshotQueue = () => {
            while (activeScreenshots < MAX_SCREENSHOT_CONCURRENCY && screenshotQueue.length > 0) {
                const job = screenshotQueue.shift();
                activeScreenshots++;
                Promise.resolve()
                    .then(job.task)
                    .then(job.resolve, error => {
                        console.warn('⚠️ Experimental screenshot fetch failed in broadcast:', error?.message || error);
                        job.resolve(null);
                    })
                    .finally(() => {
                        activeScreenshots--;
                        processScreenshotQueue();
                    });
            }
        };

        const getScheduleScreenshots = (selectedGroup) => {
            const cacheKey = selectedGroup || '__default__';
            if (!screenshotCache.has(cacheKey)) {
                const screenshotPromise = new Promise(resolve => {
                    screenshotQueue.push({
                        task: () => fetchScheduleScreenshots(env, {
                            educationType,
                            week: webWeek,
                            group: selectedGroup,
                            scheduleVersion
                        }),
                        resolve
                    });
                    processScreenshotQueue();
                });
                screenshotCache.set(cacheKey, screenshotPromise);
            }
            return screenshotCache.get(cacheKey);
        };

        const sendSchedule = async (recipient) => {
            const { chatId, screenshotEnabled, selectedGroup } = recipient;
            try {
                if (screenshotEnabled) {
                    try {
                        const screenshots = await getScheduleScreenshots(selectedGroup);
                        if (
                            Array.isArray(screenshots) &&
                            screenshots.length > 0 &&
                            screenshots.every(image => image?.buffer && image.buffer.byteLength >= 1000)
                        ) {
                            const totalParts = screenshots.length;
                            const groupCaption = selectedGroup
                                ? `\n👥 Группа: <b>${escapeHtml(selectedGroup)}</b>`
                                : '';

                            if (totalParts === 1) {
                                const screenshot = screenshots[0];
                                const extension = screenshot.extension || 'png';
                                const fileName = `schedule_${webWeek}.${extension}`;
                                const success = await telegramSender.sendPhoto(
                                    chatId,
                                    screenshot.buffer,
                                    fileName,
                                    `${broadcastMessage}${groupCaption}`,
                                    screenshot.contentType || (extension === 'jpg' ? 'image/jpeg' : 'image/png')
                                );
                                if (success) {
                                    console.log(`✅ Screenshot sent to ${chatId}: ${file.fileName} (1 part, group: ${selectedGroup || 'default'})`);
                                    return true;
                                }
                                console.warn(`⚠️ Screenshot send failed for ${chatId}, falling back to document: ${file.fileName}`);
                            } else {
                                const photos = screenshots.map((screenshot, index) => {
                                    const partNumber = index + 1;
                                    const extension = screenshot.extension || 'png';
                                    return {
                                        buffer: screenshot.buffer,
                                        contentType: screenshot.contentType || (extension === 'jpg' ? 'image/jpeg' : 'image/png'),
                                        fileName: `schedule_${webWeek}_part${partNumber}.${extension}`,
                                        caption: `${broadcastMessage}${groupCaption}\n📄 Часть ${partNumber}/${totalParts}`
                                    };
                                });
                                const success = await telegramSender.sendPhotoAlbum(chatId, photos);
                                if (success) {
                                    console.log(`✅ Screenshot album sent to ${chatId}: ${file.fileName} (${totalParts} part(s), group: ${selectedGroup || 'default'})`);
                                    return true;
                                }
                                console.warn(`⚠️ Screenshot media group send failed for ${chatId}, falling back to document: ${file.fileName}`);
                            }
                        } else {
                            console.warn(`⚠️ Screenshot unavailable for ${chatId}, falling back to document: ${file.fileName}`);
                        }
                    } catch (screenshotError) {
                        console.error(`💥 Experimental screenshot error for ${chatId}, falling back to document:`, screenshotError);
                    }
                }

                if (pdfBuffer) {
                    const success = await telegramSender.sendDocument(chatId, pdfBuffer, pdfFileName, broadcastMessage);
                    if (success) {
                        console.log(`✅ PDF sent to ${chatId}: ${file.fileName}`);
                        return true;
                    }
                    console.warn(`⚠️ PDF send failed for ${chatId}, falling back to Excel: ${file.fileName}`);
                }

                const excelBuffer = await getExcelBuffer();
                if (excelBuffer) {
                    const success = await telegramSender.sendDocument(chatId, excelBuffer, file.fileName, broadcastMessage);
                    if (success) {
                        console.log(`✅ Excel sent to ${chatId}: ${file.fileName}`);
                        return true;
                    }
                }

                console.log(`❌ Failed to send schedule to ${chatId}: ${file.fileName}`);
                return false;
            } catch (error) {
                console.error(`💥 Error sending to ${chatId}:`, error);
                return false;
            }
        };

        let sentCount = 0;
        const failedRecipients = [];

        // Отправляем пачками, чтобы не упереться в лимиты Telegram и таймаут воркера
        for (let i = 0; i < recipients.length; i += BROADCAST_BATCH_SIZE) {
            const batch = recipients.slice(i, i + BROADCAST_BATCH_SIZE);
            const results = await Promise.all(batch.map(async (recipient) => ({
                ...recipient,
                success: await sendSchedule(recipient)
            })));

            for (const result of results) {
                if (result.success) {
                    sentCount++;
                } else {
                    failedRecipients.push(result);
                }
            }

            if (i + BROADCAST_BATCH_SIZE < recipients.length) {
                await sleep(BROADCAST_BATCH_DELAY_MS);
            }
        }

        console.log(`📨 Notifications sent: ${sentCount}/${recipients.length} (type: ${scheduleType === 'next' ? 'new_next_week' : 'update_current_week'})`);
        const failedList = failedRecipients.map(r => `${r.kind}_${r.chatId}`);
        if (failedList.length > 0) {
            console.error(`❌ Failed to notify ${failedList.length} recipients: ${failedList.join(', ')}`);
        }
        
        return { sentCount, total: recipients.length, failed: failedList };
        
    } catch (error) {
        console.error('Error broadcasting new schedule:', error);
        return { sentCount: 0, total: 0, failed: [], error: error.message };
    }
}