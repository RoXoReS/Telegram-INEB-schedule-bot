import { broadcastNewSchedule } from './broadcast.js';
import { UserStorage, GroupStorage, ScheduleStorage } from './storage.js';
import { PDFConverter } from './pdf-converter.js';
import { escapeHtml } from './utils.js';
import { addActiveJobId, readActiveJobIds, removeActiveJobId } from './active-job-index.js';

export const TEST_NOTIFICATION_CHAT_IDS = [-5066835521, -5505299289, 1390260381];

const ANNOUNCEMENT_TOKEN_PREFIX = 'announcement_';
const ANNOUNCEMENT_ACTIVE_INDEX_KEY = 'announcement_jobs_active';
const ANNOUNCEMENT_TTL_SECONDS = 60 * 60; // 1 час на подтверждение
const ANNOUNCEMENT_WAIT_PREFIX = 'announce_wait_';
const ANNOUNCEMENT_WAIT_TTL_SECONDS = 10 * 60; // 10 минут на отправку сообщения
const ANNOUNCEMENT_BATCH_SIZE = 10;
const ANNOUNCEMENT_BATCH_DELAY_MS = 1000;
// Cloudflare Workers Free: не более 50 subrequests (fetch) на один запуск.
// Отправляем не больше 15 получателей за инвокацию, чтобы уложиться с запасом
// даже с учётом статус-сообщений и продолжения очереди.
const ANNOUNCEMENT_CHUNK_SIZE = 15;
const ANNOUNCEMENT_JOB_PREFIX = 'announcement_job_';
const ANNOUNCEMENT_JOB_TTL_SECONDS = 24 * 60 * 60; // сутки на досылку очереди
const ANNOUNCEMENT_STALE_JOB_MS = 90 * 1000; // зависшую очередь подхватывает ежеминутный cron
const ANNOUNCEMENT_CONTINUE_PATH = '/internal/announcement-continue';
const ANNOUNCEMENT_MAX_LENGTH = 4096;
const ANNOUNCEMENT_PREVIEW_MAX_LENGTH = 1500;
const ANNOUNCEMENT_CALLBACK_PREFIX = 'admin_announce_';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function generateAnnouncementToken() {
    try {
        if (globalThis.crypto?.randomUUID) {
            return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        }
    } catch (error) {
        // Используем fallback ниже
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 12);
}

function generateAnnouncementSecret() {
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

function truncateAnnouncementPreview(text, maxLength = ANNOUNCEMENT_PREVIEW_MAX_LENGTH) {
    if (text.length <= maxLength) return text;
    return `${text.slice(0, maxLength)}…`;
}

function describeAnnouncementSource(message) {
    if (!message) return 'Сообщение';
    if (typeof message.text === 'string' && message.text.length > 0) return 'Текст';
    if (message.photo) return 'Фото';
    if (message.video) return 'Видео';
    if (message.animation) return 'Анимация (GIF)';
    if (message.document) {
        return message.document.file_name
            ? `Документ: ${message.document.file_name}`
            : 'Документ';
    }
    if (message.audio) return 'Аудио';
    if (message.voice) return 'Голосовое сообщение';
    if (message.video_note) return 'Видеосообщение';
    if (message.sticker) return 'Стикер';
    if (message.location) return 'Геолокация';
    if (message.venue) return 'Место';
    if (message.contact) return 'Контакт';
    if (message.poll) return 'Опрос';
    if (message.dice) return 'Кубик';
    if (typeof message.caption === 'string' && message.caption.length > 0) return 'Медиасообщение с подписью';
    return 'Сообщение';
}

function getAnnouncementSnippet(message) {
    if (!message) return '';
    if (typeof message.text === 'string' && message.text.length > 0) return message.text;
    if (typeof message.caption === 'string' && message.caption.length > 0) return message.caption;
    return '';
}

export class AdminPanel {
    constructor(env, userStorage, groupStorage, scheduleStorage) {
        this.env = env;
        this.userStorage = userStorage;
        this.groupStorage = groupStorage;
        this.scheduleStorage = scheduleStorage;
        this.adminStorage = env.ADMIN_STORAGE;
        this.adminId = env.ADMIN_ID;
    }

    async isAdmin(userId) {
        return userId.toString() === this.adminId.toString();
    }

    async isBlocked(identifier) {
        try {
            const blockedList = await this.adminStorage.get('blocked_list');
            if (!blockedList) return false;
            
            const blocked = JSON.parse(blockedList);
            return blocked.includes(identifier.toString());
        } catch (error) {
            console.error('Error checking blocked status:', error);
            return false;
        }
    }

    async blockUser(identifier) {
        try {
            const blockedList = await this.adminStorage.get('blocked_list');
            const blocked = blockedList ? JSON.parse(blockedList) : [];
            
            if (!blocked.includes(identifier.toString())) {
                blocked.push(identifier.toString());
                await this.adminStorage.put('blocked_list', JSON.stringify(blocked));
            }
            
            return true;
        } catch (error) {
            console.error('Error blocking user:', error);
            return false;
        }
    }

    async unblockUser(identifier) {
        try {
            const blockedList = await this.adminStorage.get('blocked_list');
            if (!blockedList) return true;
            
            const blocked = JSON.parse(blockedList);
            const filtered = blocked.filter(id => id !== identifier.toString());
            
            await this.adminStorage.put('blocked_list', JSON.stringify(filtered));
            return true;
        } catch (error) {
            console.error('Error unblocking user:', error);
            return false;
        }
    }

    async getBlockedList() {
        try {
            const blockedList = await this.adminStorage.get('blocked_list');
            return blockedList ? JSON.parse(blockedList) : [];
        } catch (error) {
            console.error('Error getting blocked list:', error);
            return [];
        }
    }

    async handleAdminCommand(chatId, userId, commandText, ctx = null, message = null) {
        if (!await this.isAdmin(userId)) {
            await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
            return;
        }

        const parts = commandText.split(' ');
        const commandMatch = commandText.match(/^\/admin(?:\s+(\S+))?(?:\s+([\s\S]*))?$/);
        const command = (commandMatch?.[1] || parts[1])?.toLowerCase();
        const args = parts.slice(2);
        const rawArgs = commandMatch?.[2] ?? '';

        if (command && command !== 'announce' && command !== 'test_announce') {
            try {
                const waiting = await this.getAnnouncementWaiting(userId);
                if (waiting) {
                    await this.clearAnnouncementWaiting(userId);
                }
            } catch (error) {
                console.error('Error clearing announcement waiting state:', error);
            }
        }

        switch (command) {
            case 'help':
                await this.showAdminHelp(chatId);
                break;
            case 'stats':
                await this.showBotStats(chatId);
                break;
            case 'clear_data':
                await this.clearAllData(chatId, args[0]);
                break;
            case 'clear_cache':
                await this.clearCache(chatId, args[0]);
                break;
            case 'block':
                await this.blockEntity(chatId, args);
                break;
            case 'unblock':
                await this.unblockEntity(chatId, args);
                break;
            case 'blocked':
                await this.showBlockedList(chatId);
                break;
            case 'force_broadcast':
                await this.forceBroadcast(chatId, args[0]);
                break;
            case 'test_broadcast':
            case 'test_notify':
                await this.testBroadcast(chatId, args.join(' ').trim() || null);
                break;
            case 'announce':
                await this.handleAnnounceCommand(chatId, userId, rawArgs, message);
                break;
            case 'test_announce':
                await this.handleTestAnnounceCommand(chatId, userId, rawArgs, message);
                break;
            case 'announce_cancel':
                await this.clearAnnouncementWaiting(userId);
                await this.sendMessage(chatId, '❌ Режим ожидания объявления отменён.');
                break;
            case 'check_updates':
                await this.manualCheckUpdates(chatId);
                break;
            case 'cleanup':
                await this.manualCleanup(chatId);
                break;
            case 'api_continue':
                await this.setPDFApiEnabled(true);
                await this.sendMessage(chatId, '✅ API конвертации возобновлен. Бот будет пытаться конвертировать файлы в PDF.');
                
                if (ctx) {
                    ctx.waitUntil(this.reconvertAllPDFs(chatId));
                } else {
                    await this.reconvertAllPDFs(chatId);
                }
                break;
            case 'api_disable':
                await this.setPDFApiEnabled(false);
                await this.sendMessage(chatId, '🚫 API конвертации отключен. Бот будет отправлять только Excel файлы.');
                break;
            case 'reconvert_pdfs':
                if (ctx) {
                    ctx.waitUntil(this.reconvertAllPDFs(chatId));
                } else {
                    await this.reconvertAllPDFs(chatId);
                }
                break;
            default:
                await this.showAdminHelp(chatId);
        }
    }

    /**
     * Обрабатывает загруженный админом файл расписания
     */
    async handleAdminFileUpload(chatId, userId, fileId, fileName, ctx = null) {
        try {
            if (!await this.isAdmin(userId)) {
                await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
                return false;
            }

            // Проверяем что это Excel файл
            if (!fileName.toLowerCase().endsWith('.xlsx') && !fileName.toLowerCase().endsWith('.xls')) {
                await this.sendMessage(chatId, '❌ Пожалуйста, загрузите файл в формате Excel (.xlsx или .xls)');
                return false;
            }

            await this.sendMessage(chatId, `📥 Получил файл: ${fileName}\n🔄 Обрабатываю...`);

            // Скачиваем файл из Telegram
            const fileBuffer = await this.downloadTelegramFile(fileId);
            
            if (!fileBuffer || fileBuffer.byteLength < 1000) {
                await this.sendMessage(chatId, '❌ Не удалось скачать файл или файл слишком маленький.');
                return false;
            }

            // Проверяем тип образования из названия файла
            const educationType = this.parseEducationTypeFromFileName(fileName);
            if (!educationType) {
                await this.sendMessage(chatId, '❌ Не удалось определить тип образования из названия файла.\n' +
                    'Название должно содержать "СПО" или "ВО"');
                return false;
            }

            // Сохраняем файл
            const pdfConverter = new PDFConverter(this.env.ZAMZAR_API_KEY);
            
            // Проверяем, включен ли API конвертации
            const apiEnabled = await this.isPDFApiEnabled();
            
            const metadata = {
                fileName: fileName,
                commentId: 'admin_upload',
                commentDate: new Date().toISOString(),
                date: new Date().toISOString(),
                size: fileBuffer.byteLength,
                url: 'admin_upload',
                downloaded_at: new Date().toISOString(),
                uploaded_by: userId,
                is_admin_upload: true
            };

            // Сохраняем в хранилище
            const saved = await this.scheduleStorage.saveSchedule(
                fileName,
                fileBuffer,
                metadata,
                apiEnabled ? pdfConverter : null
            );

            if (!saved) {
                await this.sendMessage(chatId, '❌ Ошибка при сохранении файла.');
                return false;
            }

            // Очищаем старые файлы с таким же типом образования
            if (ctx) {
                ctx.waitUntil(this.cleanupOldSchedulesByType(educationType, fileName));
            } else {
                await this.cleanupOldSchedulesByType(educationType, fileName);
            }

            // Запускаем рассылку если нужно
            const broadcastMessage = `📢 <b>Администратор загрузил новое расписание!</b>\n\n` +
                `📋 Файл: ${fileName}\n` +
                `🎓 Тип: ${educationType}\n` +
                `📅 Дата: ${new Date().toLocaleString('ru-RU')}`;

            await this.sendMessage(chatId, broadcastMessage);

            // Спрашиваем, нужно ли сделать рассылку
            await this.askForBroadcast(chatId, fileName, ctx);

            return true;

        } catch (error) {
            console.error('Error handling admin file upload:', error);
            await this.sendMessage(chatId, `❌ Ошибка при обработке файла: ${error.message}`);
            return false;
        }
    }

    /**
     * Спрашивает админа о рассылке
     */
    async askForBroadcast(chatId, fileName, ctx = null) {
        const keyboard = {
            inline_keyboard: [
                [
                    { text: '✅ Сделать рассылку', callback_data: `admin_broadcast_${fileName}` },
                    { text: '❌ Не надо', callback_data: 'admin_broadcast_cancel' }
                ],
                [
                    { text: '🧪 Тестовая рассылка (3 ID)', callback_data: 'admin_test_broadcast' }
                ]
            ]
        };

        await this.sendMessage(chatId, 
            '📢 Сделать рассылку этого расписания всем пользователям с автообновлениями?',
            keyboard
        );
    }

    /**
     * Обрабатывает callback от админа о рассылке
     */
    async handleBroadcastCallback(chatId, messageId, data, userId, ctx = null) {
        if (!await this.isAdmin(userId)) {
            await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
            return false;
        }

        if (data && data.startsWith(ANNOUNCEMENT_CALLBACK_PREFIX)) {
            return await this.handleAnnouncementCallback(chatId, messageId, data, userId, ctx);
        }

        if (data === 'admin_broadcast_cancel') {
            await this.editMessageText(chatId, messageId, '❌ Рассылка отменена.');
            return true;
        }

        if (data === 'admin_test_broadcast') {
            await this.testBroadcast(chatId, null, { statusMessageId: messageId });
            return true;
        }

        if (data.startsWith('admin_broadcast_')) {
            const fileName = data.replace('admin_broadcast_', '');
            
            await this.editMessageText(chatId, messageId, `🔄 Запускаю рассылку для: ${fileName}...`);

            try {
                const scheduleData = await this.scheduleStorage.getSchedule(fileName);
                
                if (!scheduleData) {
                    await this.sendMessage(chatId, `❌ Файл не найден: ${fileName}`);
                    return false;
                }

                const fileInfo = {
                    fileName: fileName,
                    fileBuffer: scheduleData.file,
                    commentDate: new Date().toISOString(),
                    date: new Date(),
                    size: scheduleData.metadata?.size || 0,
                    is_admin_upload: true
                };

                // Запускаем рассылку
                if (ctx) {
                    ctx.waitUntil(broadcastNewSchedule(this.env, fileInfo, true));
                } else {
                    await broadcastNewSchedule(this.env, fileInfo, true);
                }

                await this.sendMessage(chatId, `✅ Рассылка запущена для: ${fileName}`);
                
            } catch (error) {
                console.error('Error in admin broadcast:', error);
                await this.sendMessage(chatId, `❌ Ошибка рассылки: ${error.message}`);
            }
        }

        return true;
    }

    /**
     * Собирает получателей объявления: только пользователи и группы с auto_updates === true,
     * независимо от типа образования, без дублей и заблокированных чатов.
     */
    async getAnnouncementRecipients() {
        const recipients = [];
        const seenChatIds = new Set();
        const blocked = new Set();

        try {
            const blockedList = await this.getBlockedList();
            for (const id of blockedList) {
                blocked.add(String(id));
            }
        } catch (error) {
            console.error('Error loading blocked list for announcement:', error);
        }

        const addRecipient = (chatId, kind, source) => {
            if (chatId === undefined || chatId === null) {
                console.warn(`⚠️ Skipping ${source} without chat id`);
                return;
            }
            if (typeof chatId === 'number' && !Number.isFinite(chatId)) {
                console.warn(`⚠️ Skipping ${source} with invalid chat id:`, chatId);
                return;
            }
            const normalized = String(chatId).trim();
            if (!normalized || normalized === 'undefined' || normalized === 'null' || normalized === 'NaN') {
                console.warn(`⚠️ Skipping ${source} with invalid chat id:`, chatId);
                return;
            }
            if (seenChatIds.has(normalized)) {
                console.log(`⚠️ Skipping duplicate announcement recipient: ${normalized}`);
                return;
            }
            if (blocked.has(normalized)) {
                console.log(`🚫 Skipping blocked announcement recipient: ${normalized}`);
                return;
            }

            seenChatIds.add(normalized);
            recipients.push({ chatId, kind });
        };

        let users = [];
        let groups = [];
        try {
            users = await this.userStorage.getAllUsers();
        } catch (error) {
            console.error('Error loading users for announcement:', error);
        }
        try {
            groups = await this.groupStorage.getAllGroups();
        } catch (error) {
            console.error('Error loading groups for announcement:', error);
        }

        for (const user of users || []) {
            if (!user || user.auto_updates !== true) continue;
            addRecipient(user.user_id ?? user.id, 'user', 'user');
        }

        for (const group of groups || []) {
            if (!group || group.auto_updates !== true) continue;
            addRecipient(group.group_id ?? group.id, 'group', 'group');
        }

        return recipients;
    }

    /**
     * Формирует получателей для тестовой рассылки из переданных chat ID.
     */
    buildTestAnnouncementRecipients(targetChatIds) {
        const recipients = [];
        const seenChatIds = new Set();

        for (const rawChatId of targetChatIds || []) {
            if (rawChatId === undefined || rawChatId === null) continue;
            if (typeof rawChatId === 'number' && !Number.isFinite(rawChatId)) continue;
            const normalized = String(rawChatId).trim();
            if (!normalized || normalized === 'undefined' || normalized === 'null' || normalized === 'NaN') continue;
            if (seenChatIds.has(normalized)) continue;
            seenChatIds.add(normalized);

            const isGroup = (typeof rawChatId === 'number' && rawChatId < 0) ||
                (typeof rawChatId === 'string' && normalized.startsWith('-'));
            recipients.push({ chatId: rawChatId, kind: isGroup ? 'group' : 'user' });
        }

        return recipients;
    }

    /**
     * Отправляет текст объявления как обычное новое сообщение (sendMessage),
     * без пересылки, подписи и дополнительных заголовков.
     * HTML-спецсимволы экранируются; при ошибке parse_mode есть fallback на обычный текст.
     */
    async sendAnnouncementMessage(chatId, text) {
        const url = `https://api.telegram.org/bot${this.env.BOT_TOKEN}/sendMessage`;
        const htmlText = escapeHtml(text);
        const payloads = [
            { chat_id: chatId, text: htmlText, parse_mode: 'HTML' },
            { chat_id: chatId, text: String(text) }
        ];

        for (let index = 0; index < payloads.length; index++) {
            const body = payloads[index];
            try {
                const response = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });

                let data = null;
                try {
                    data = await response.json();
                } catch (parseError) {
                    data = null;
                }

                const httpOk = typeof response.ok === 'boolean' ? response.ok : true;
                if (httpOk && data?.ok !== false) {
                    return true;
                }

                const description = data?.description || '';
                if (index === 0) {
                    const isParseError = /parse|entit|tag|html|unsupported/i.test(description) ||
                        (!description && response.status === 400);
                    if (isParseError) {
                        console.warn(`⚠️ HTML send failed for ${chatId}, falling back to plain text:`, description || response.status);
                        continue;
                    }
                }

                console.error(`❌ Failed to send announcement to ${chatId}:`, description || response.status || 'unknown error');
                return false;
            } catch (error) {
                console.error(`💥 Error sending announcement to ${chatId}:`, error);
                return false;
            }
        }

        return false;
    }

    /**
     * Копирует готовое сообщение объявления любого типа через copyMessage.
     * Без подписи, caption, reply_markup и каких-либо добавленных ботом полей.
     */
    async sendAnnouncementCopy(chatId, sourceChatId, sourceMessageId) {
        const url = `https://api.telegram.org/bot${this.env.BOT_TOKEN}/copyMessage`;
        const body = {
            chat_id: chatId,
            from_chat_id: sourceChatId,
            message_id: sourceMessageId
        };

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });

            let data = null;
            try {
                data = await response.json();
            } catch (parseError) {
                data = null;
            }

            const httpOk = typeof response.ok === 'boolean' ? response.ok : true;
            if (httpOk && data?.ok !== false) {
                return true;
            }

            console.error(`❌ Failed to copy announcement to ${chatId}:`,
                data?.description || response.status || 'unknown error');
            return false;
        } catch (error) {
            console.error(`💥 Error copying announcement to ${chatId}:`, error);
            return false;
        }
    }

    async deliverAnnouncementChunk(recipients, sendToRecipient) {
        let sentCount = 0;
        const failed = [];

        for (let i = 0; i < recipients.length; i += ANNOUNCEMENT_BATCH_SIZE) {
            const batch = recipients.slice(i, i + ANNOUNCEMENT_BATCH_SIZE);
            const results = await Promise.all(batch.map(async (recipient) => ({
                recipient,
                success: await sendToRecipient(recipient)
            })));

            for (const result of results) {
                if (result.success) {
                    sentCount++;
                } else {
                    failed.push(`${result.recipient.kind}_${result.recipient.chatId}`);
                }
            }

            if (i + ANNOUNCEMENT_BATCH_SIZE < recipients.length) {
                await sleep(ANNOUNCEMENT_BATCH_DELAY_MS);
            }
        }

        return { sentCount, failed };
    }

    async deliverAnnouncementToRecipients(recipients, sendToRecipient) {
        const result = await this.deliverAnnouncementChunk(recipients, sendToRecipient);
        return {
            sentCount: result.sentCount,
            total: recipients.length,
            failed: result.failed
        };
    }

    async resolveAnnouncementRecipients(options = {}) {
        if (Array.isArray(options.targetChatIds)) {
            const recipients = this.buildTestAnnouncementRecipients(options.targetChatIds);
            console.log(`🧪 Test announcement recipients: ${recipients.map(r => `${r.kind}_${r.chatId}`).join(', ')}`);
            return recipients;
        }

        const recipients = await this.getAnnouncementRecipients();
        const userCount = recipients.filter(r => r.kind === 'user').length;
        console.log(`📨 Announcement recipients: ${userCount} users, ${recipients.length - userCount} groups with auto-updates`);
        return recipients;
    }

    /**
     * Рассылает текстовое объявление получателям с автообновлениями либо по явному списку chat ID (тест).
     */
    async broadcastAnnouncement(text, options = {}) {
        try {
            if (typeof text !== 'string' || text.trim().length === 0) {
                return { sentCount: 0, total: 0, failed: [], error: 'Пустой текст объявления' };
            }

            const recipients = await this.resolveAnnouncementRecipients(options);
            if (recipients.length === 0) {
                console.log('No recipients found for announcement');
                return { sentCount: 0, total: 0, failed: [] };
            }

            const result = await this.deliverAnnouncementToRecipients(
                recipients,
                recipient => this.sendAnnouncementMessage(recipient.chatId, text)
            );

            console.log(`📨 Announcement sent: ${result.sentCount}/${result.total}`);
            if (result.failed.length > 0) {
                console.error(`❌ Failed to send announcement to ${result.failed.length} recipients: ${result.failed.join(', ')}`);
            }
            return result;
        } catch (error) {
            console.error('Error broadcasting announcement:', error);
            return { sentCount: 0, total: 0, failed: [], error: error.message };
        }
    }

    /**
     * Рассылает сообщение объявления любого типа через copyMessage.
     */
    async broadcastAnnouncementCopy(sourceChatId, sourceMessageId, options = {}) {
        try {
            if (sourceChatId && typeof sourceChatId === 'object') {
                const source = sourceChatId;
                if (sourceMessageId && typeof sourceMessageId === 'object') {
                    options = sourceMessageId;
                }
                sourceChatId = source.sourceChatId ?? source.chat_id ?? source.chatId;
                sourceMessageId = source.sourceMessageId ?? source.message_id ?? source.messageId;
            }

            if (sourceChatId === undefined || sourceChatId === null ||
                sourceMessageId === undefined || sourceMessageId === null) {
                return { sentCount: 0, total: 0, failed: [], error: 'Не указано исходное сообщение объявления' };
            }

            const recipients = await this.resolveAnnouncementRecipients(options);
            if (recipients.length === 0) {
                console.log('No recipients found for announcement copy');
                return { sentCount: 0, total: 0, failed: [] };
            }

            const result = await this.deliverAnnouncementToRecipients(
                recipients,
                recipient => this.sendAnnouncementCopy(recipient.chatId, sourceChatId, sourceMessageId)
            );

            console.log(`📨 Announcement copy sent: ${result.sentCount}/${result.total}`);
            if (result.failed.length > 0) {
                console.error(`❌ Failed to copy announcement to ${result.failed.length} recipients: ${result.failed.join(', ')}`);
            }
            return result;
        } catch (error) {
            console.error('Error broadcasting announcement copy:', error);
            return { sentCount: 0, total: 0, failed: [], error: error.message };
        }
    }

    async broadcastPendingAnnouncement(pending, options = {}) {
        if (!pending) {
            return { sentCount: 0, total: 0, failed: [], error: 'Объявление не найдено' };
        }
        if (pending.type === 'copy') {
            return await this.broadcastAnnouncementCopy(pending.sourceChatId, pending.sourceMessageId, options);
        }
        return await this.broadcastAnnouncement(pending.text, options);
    }

    getAnnouncementJobKey(token) {
        return `${ANNOUNCEMENT_JOB_PREFIX}${token}`;
    }

    async saveAnnouncementJob(job) {
        await this.adminStorage.put(
            this.getAnnouncementJobKey(job.jobId),
            JSON.stringify(job),
            { expirationTtl: ANNOUNCEMENT_JOB_TTL_SECONDS }
        );
    }

    async getAnnouncementJob(jobId) {
        if (!jobId) return null;
        try {
            const raw = await this.adminStorage.get(this.getAnnouncementJobKey(jobId));
            if (!raw) return null;
            const job = JSON.parse(raw);
            if (!job || typeof job !== 'object' || !Array.isArray(job.recipients)) return null;
            return job;
        } catch (error) {
            console.error('Error loading announcement job:', error);
            return null;
        }
    }

    async deleteAnnouncementJob(jobId) {
        if (!jobId) return;
        try {
            await this.adminStorage.delete(this.getAnnouncementJobKey(jobId));
        } catch (error) {
            console.error('Error deleting announcement job:', error);
        }
        await removeActiveJobId(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY, jobId);
    }

    async createAnnouncementJob({ token, pending, recipients, adminChatId, statusChatId, statusMessageId, origin }) {
        const now = new Date().toISOString();
        const isText = pending.type === 'text';
        const job = {
            jobId: token,
            secret: generateAnnouncementSecret(),
            status: 'active',
            type: isText ? 'text' : 'copy',
            ...(isText
                ? { text: pending.text }
                : { sourceChatId: pending.sourceChatId, sourceMessageId: pending.sourceMessageId }),
            recipients,
            total: recipients.length,
            offset: 0,
            sentCount: 0,
            failed: [],
            adminChatId,
            statusChatId: statusChatId ?? adminChatId,
            statusMessageId: statusMessageId ?? null,
            origin: origin || null,
            createdAt: now,
            updatedAt: now
        };
        await this.saveAnnouncementJob(job);
        await addActiveJobId(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY, job.jobId);
        return job;
    }

    formatAnnouncementProgress(job) {
        const total = Array.isArray(job.recipients) ? job.recipients.length : (job.total || 0);
        const processed = Math.min(Number(job.offset) || 0, total);
        const failedCount = Array.isArray(job.failed) ? job.failed.length : 0;
        return `<b>📢 Рассылка объявления</b>\n\n` +
            `🔄 Отправлено: <b>${job.sentCount || 0}/${total}</b>\n` +
            `❌ Ошибок: <b>${failedCount}</b>\n` +
            `⏳ Осталось: <b>${Math.max(0, total - processed)}</b>`;
    }

    async updateAnnouncementJobMessage(job, text, replyMarkup = null) {
        if (job.statusMessageId === undefined || job.statusMessageId === null) return false;
        const statusChatId = job.statusChatId ?? job.adminChatId;
        if (statusChatId === undefined || statusChatId === null) return false;
        const response = await this.editMessageText(statusChatId, job.statusMessageId, text, replyMarkup);
        return !!(response && response.ok !== false);
    }

    /**
     * Запускает следующий шаг очереди через отдельную инвокацию Worker.
     * Это нужно из-за лимита Cloudflare Workers Free: 50 subrequests на вызов.
     */
    async triggerAnnouncementJobContinuation(job, options = {}) {
        const origin = options.origin || job.origin;
        if (!origin) {
            console.error('❌ Cannot trigger announcement continuation: missing origin for job', job.jobId);
            return false;
        }

        const url = `${String(origin).replace(/\/+$/, '')}${ANNOUNCEMENT_CONTINUE_PATH}`;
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
                console.error(`❌ Announcement continuation request failed: ${response?.status ?? 'unknown'}`);
            }
            try {
                await response?.text?.();
            } catch (readError) {
                // Тело ответа не важно
            }
            return ok;
        } catch (error) {
            console.error('❌ Error triggering announcement continuation:', error);
            return false;
        }
    }

    /**
     * Обрабатывает один ограниченный кусок очереди рассылки объявления.
     * Состояние очереди хранится в ADMIN_STORAGE, чтобы переживать инвокации.
     */
    async runAnnouncementJobChunk(job, options = {}) {
        if (!job || job.status !== 'active') return job;

        const recipients = Array.isArray(job.recipients) ? job.recipients : [];
        const total = recipients.length;
        const start = Math.max(0, Number.isFinite(Number(job.offset)) ? Number(job.offset) : 0);
        const end = Math.min(start + ANNOUNCEMENT_CHUNK_SIZE, total);
        const chunk = recipients.slice(start, end);

        const sendToRecipient = job.type === 'copy'
            ? (recipient) => this.sendAnnouncementCopy(recipient.chatId, job.sourceChatId, job.sourceMessageId)
            : (recipient) => this.sendAnnouncementMessage(recipient.chatId, job.text);

        let chunkResult = { sentCount: 0, failed: [] };
        if (chunk.length > 0) {
            chunkResult = await this.deliverAnnouncementChunk(chunk, sendToRecipient);
        }

        job.offset = end;
        job.sentCount = (Number(job.sentCount) || 0) + chunkResult.sentCount;
        job.failed = Array.isArray(job.failed) ? job.failed.concat(chunkResult.failed) : chunkResult.failed;
        job.updatedAt = new Date().toISOString();

        const finished = job.offset >= total;
        const ctx = options.ctx || null;

        if (!finished) {
            try {
                await this.saveAnnouncementJob(job);
            } catch (error) {
                console.error('Error saving announcement job progress:', error);
                try {
                    await this.saveAnnouncementJob(job);
                } catch (retryError) {
                    console.error('Error saving announcement job progress after retry:', retryError);
                    return job;
                }
            }

            await this.updateAnnouncementJobMessage(job, this.formatAnnouncementProgress(job), null);

            const continuation = this.triggerAnnouncementJobContinuation(job, {
                origin: options.origin || job.origin
            });
            if (ctx && typeof ctx.waitUntil === 'function') {
                ctx.waitUntil(continuation);
            } else {
                await continuation;
            }
            return job;
        }

        job.status = 'completed';
        job.completedAt = job.updatedAt;

        try {
            await this.saveAnnouncementJob(job);
        } catch (error) {
            console.error('Error saving completed announcement job:', error);
        }

        const result = { sentCount: job.sentCount || 0, total, failed: job.failed || [] };
        console.log(`📨 Announcement job ${job.jobId} completed: ${result.sentCount}/${result.total}`);
        if (result.failed.length > 0) {
            console.error(`❌ Failed to send announcement to ${result.failed.length} recipients: ${result.failed.join(', ')}`);
        }

        const finalText = this.formatAnnouncementResult(result, '✅ Рассылка объявления завершена');
        const finalShortText = `<b>✅ Рассылка объявления завершена</b>\n\n` +
            `📤 Отправлено: <b>${result.sentCount}/${result.total}</b>\n` +
            `❌ Не доставлено: <b>${result.failed.length}</b>`;
        await this.updateAnnouncementJobMessage(job, finalShortText, { inline_keyboard: [] });

        let reportSent = false;
        if (job.adminChatId !== undefined && job.adminChatId !== null) {
            const reportResponse = await this.sendMessage(job.adminChatId, finalText);
            reportSent = !!(reportResponse && reportResponse.ok !== false);
        }
        if (!reportSent) {
            // Если отдельное сообщение-отчёт не ушло, показываем итог хотя бы в статус-сообщении
            await this.updateAnnouncementJobMessage(job, finalText, { inline_keyboard: [] });
        }

        await this.deletePendingAnnouncement(job.jobId);
        await this.deleteAnnouncementJob(job.jobId);
        return job;
    }

    async continueAnnouncementJob(jobId, secret, options = {}) {
        const job = await this.getAnnouncementJob(jobId);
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
            console.warn(`⚠️ Skipping announcement job ${jobId}: offset ${job.offset} != expected ${expectedOffset}`);
            return { ok: true, status: 200, job, skipped: true };
        }

        const updated = await this.runAnnouncementJobChunk(job, options);
        return { ok: true, status: 200, job: updated };
    }

    /**
     * Резервное продолжение зависшей очереди из ежеминутного cron.
     * Обрабатывает один кусок напрямую в этой инвокации, не полагаясь на self-fetch.
     * Не запускает рассылку заново: продолжает только активные задачи старше 90 секунд.
     * Использует индекс активных задач через get(), чтобы не тратить KV list-лимит.
     */
    async resumeStaleAnnouncementJobs(ctx = null) {
        const jobIds = await readActiveJobIds(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY);
        if (jobIds.length === 0) return 0;

        const now = Date.now();
        let resumed = 0;

        for (const jobId of jobIds) {
            if (resumed >= 1) break;
            if (!jobId) continue;
            try {
                const raw = await this.adminStorage.get(this.getAnnouncementJobKey(jobId));
                if (!raw) {
                    await removeActiveJobId(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY, jobId);
                    continue;
                }
                let job;
                try {
                    job = JSON.parse(raw);
                } catch (parseError) {
                    await removeActiveJobId(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY, jobId);
                    continue;
                }
                if (!job || typeof job !== 'object' || job.status !== 'active') {
                    await removeActiveJobId(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY, jobId);
                    continue;
                }
                if (!job.jobId || !job.secret || !Array.isArray(job.recipients)) {
                    await removeActiveJobId(this.adminStorage, ANNOUNCEMENT_ACTIVE_INDEX_KEY, jobId);
                    continue;
                }

                const updatedAtMs = Date.parse(job.updatedAt || job.createdAt || '') || 0;
                if (now - updatedAtMs < ANNOUNCEMENT_STALE_JOB_MS) continue;

                console.log(`♻️ Resuming stale announcement job ${job.jobId}`);
                await this.runAnnouncementJobChunk(job, { ctx, origin: job.origin });
                resumed++;
            } catch (error) {
                console.error('Error resuming stale announcement job:', error);
            }
        }

        return resumed;
    }

    buildAnnouncementKeyboard(token) {
        return {
            inline_keyboard: [
                [{ text: '✅ Отправить всем', callback_data: `admin_announce_send_${token}` }],
                [{ text: '🧪 Тест (3 ID)', callback_data: `admin_announce_test_${token}` }],
                [{ text: '❌ Отмена', callback_data: `admin_announce_cancel_${token}` }]
            ]
        };
    }

    getAnnouncementStorageKey(token) {
        return `${ANNOUNCEMENT_TOKEN_PREFIX}${token}`;
    }

    async savePendingAnnouncement(token, payload, userId) {
        const createdAt = new Date().toISOString();
        const record = typeof payload === 'string'
            ? { type: 'text', text: payload, createdBy: userId, createdAt }
            : { ...(payload || {}), createdBy: userId, createdAt };

        await this.adminStorage.put(
            this.getAnnouncementStorageKey(token),
            JSON.stringify(record),
            { expirationTtl: ANNOUNCEMENT_TTL_SECONDS }
        );
    }

    async getPendingAnnouncement(token) {
        if (!token) return null;
        try {
            const raw = await this.adminStorage.get(this.getAnnouncementStorageKey(token));
            if (!raw) return null;

            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch (parseError) {
                return { type: 'text', text: raw };
            }

            if (typeof parsed === 'string') {
                return { type: 'text', text: parsed };
            }
            if (!parsed || typeof parsed !== 'object') {
                return null;
            }

            if (parsed.type === 'copy' ||
                parsed.message_id !== undefined || parsed.sourceMessageId !== undefined) {
                const sourceChatId = parsed.sourceChatId ?? parsed.chat_id ?? parsed.from_chat_id;
                const sourceMessageId = parsed.sourceMessageId ?? parsed.message_id;
                if (sourceChatId === undefined || sourceChatId === null ||
                    sourceMessageId === undefined || sourceMessageId === null) {
                    return null;
                }
                return {
                    ...parsed,
                    type: 'copy',
                    sourceChatId,
                    sourceMessageId
                };
            }

            if (typeof parsed.text === 'string') {
                return { ...parsed, type: 'text', text: parsed.text };
            }

            return null;
        } catch (error) {
            console.error('Error loading pending announcement:', error);
            return null;
        }
    }

    async deletePendingAnnouncement(token) {
        if (!token) return;
        try {
            await this.adminStorage.delete(this.getAnnouncementStorageKey(token));
        } catch (error) {
            console.error('Error deleting pending announcement:', error);
        }
    }

    getAnnouncementWaitKey(userId) {
        return `${ANNOUNCEMENT_WAIT_PREFIX}${userId}`;
    }

    async setAnnouncementWaiting(userId, chatId, mode = 'announce') {
        await this.adminStorage.put(
            this.getAnnouncementWaitKey(userId),
            JSON.stringify({ chatId, mode, createdAt: new Date().toISOString() }),
            { expirationTtl: ANNOUNCEMENT_WAIT_TTL_SECONDS }
        );
    }

    async getAnnouncementWaiting(userId) {
        try {
            const raw = await this.adminStorage.get(this.getAnnouncementWaitKey(userId));
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') return parsed;
            } catch (parseError) {
                return { chatId: null, mode: 'announce' };
            }
            return null;
        } catch (error) {
            console.error('Error loading announcement waiting state:', error);
            return null;
        }
    }

    async clearAnnouncementWaiting(userId) {
        try {
            await this.adminStorage.delete(this.getAnnouncementWaitKey(userId));
        } catch (error) {
            console.error('Error clearing announcement waiting state:', error);
        }
    }

    async handleAnnouncementInput(message, ctx = null) {
        try {
            const userId = message?.from?.id;
            if (userId === undefined || userId === null) return false;
            if (!await this.isAdmin(userId)) return false;

            const waiting = await this.getAnnouncementWaiting(userId);
            if (!waiting) return false;

            if (typeof message.text === 'string' && message.text.startsWith('/admin')) {
                return false;
            }

            const chatId = message.chat?.id ?? waiting.chatId;
            const sourceChatId = message.chat?.id;
            const sourceMessageId = message.message_id;

            await this.clearAnnouncementWaiting(userId);

            if (sourceChatId === undefined || sourceChatId === null ||
                sourceMessageId === undefined || sourceMessageId === null) {
                await this.sendMessage(chatId, '❌ Не удалось определить сообщение для объявления. Попробуйте снова.');
                return true;
            }

            if (waiting.mode === 'test') {
                await this.handleTestAnnouncementFromSource(chatId, sourceChatId, sourceMessageId);
            } else {
                await this.createAnnouncementPreviewFromSource(chatId, userId, sourceChatId, sourceMessageId, message);
            }
            return true;
        } catch (error) {
            console.error('Error handling announcement input:', error);
            try {
                const chatId = message?.chat?.id;
                if (chatId !== undefined && chatId !== null) {
                    await this.sendMessage(chatId, '❌ Ошибка при обработке сообщения объявления.');
                }
            } catch (sendError) {
                console.error('Error sending announcement input failure:', sendError);
            }
            return true;
        }
    }

    async createAnnouncementPreviewFromSource(chatId, userId, sourceChatId, sourceMessageId, sourceMessage = null) {
        const recipients = await this.getAnnouncementRecipients();
        const userCount = recipients.filter(r => r.kind === 'user').length;
        const groupCount = recipients.length - userCount;

        const token = generateAnnouncementToken();
        const sourceType = describeAnnouncementSource(sourceMessage);
        await this.savePendingAnnouncement(token, {
            type: 'copy',
            chat_id: sourceChatId,
            message_id: sourceMessageId,
            source_type: sourceType
        }, userId);

        const snippet = getAnnouncementSnippet(sourceMessage);
        let previewText = `<b>📢 Предпросмотр объявления</b>\n\n` +
            `📎 Тип: <b>${escapeHtml(sourceType)}</b>\n`;
        if (snippet) {
            previewText += `\n${escapeHtml(truncateAnnouncementPreview(snippet))}\n`;
        }
        previewText += `\n👥 Получателей с автообновлениями: <b>${recipients.length}</b> ` +
            `(пользователей: ${userCount}, групп: ${groupCount})\n` +
            `🧪 Тестовых ID: <b>${TEST_NOTIFICATION_CHAT_IDS.length}</b>\n\n` +
            `Объявление будет скопировано получателям как новое сообщение от бота (без пометки пересылки).\n` +
            `Подтвердите рассылку, отправьте тест на 3 ID или отмените:`;

        await this.sendMessage(chatId, previewText, this.buildAnnouncementKeyboard(token));
    }

    async createAnnouncementPreviewFromText(chatId, userId, announcementText) {
        const recipients = await this.getAnnouncementRecipients();
        const userCount = recipients.filter(r => r.kind === 'user').length;
        const groupCount = recipients.length - userCount;

        const token = generateAnnouncementToken();
        await this.savePendingAnnouncement(token, announcementText, userId);

        const previewBody = escapeHtml(truncateAnnouncementPreview(announcementText));
        const previewText =
            `<b>📢 Предпросмотр объявления</b>\n\n` +
            `${previewBody}\n\n` +
            `👥 Получателей с автообновлениями: <b>${recipients.length}</b> ` +
            `(пользователей: ${userCount}, групп: ${groupCount})\n` +
            `🧪 Тестовых ID: <b>${TEST_NOTIFICATION_CHAT_IDS.length}</b>\n\n` +
            `Подтвердите рассылку, отправьте тест на 3 ID или отмените:`;

        await this.sendMessage(chatId, previewText, this.buildAnnouncementKeyboard(token));
    }

    async handleTestAnnouncementFromSource(chatId, sourceChatId, sourceMessageId) {
        await this.sendMessage(chatId,
            `🧪 Запускаю тестовую рассылку объявления на тестовые ID: ${TEST_NOTIFICATION_CHAT_IDS.join(', ')}`
        );

        const result = await this.broadcastAnnouncementCopy(sourceChatId, sourceMessageId, {
            targetChatIds: TEST_NOTIFICATION_CHAT_IDS
        });

        await this.sendMessage(chatId, this.formatAnnouncementResult(result, '🧪 Тестовая рассылка объявления'));
        return result;
    }

    formatAnnouncementResult(result, title) {
        const total = result?.total || 0;
        const sent = result?.sentCount || 0;
        const failed = Array.isArray(result?.failed) ? result.failed : [];

        let text = `<b>${escapeHtml(title)}</b>\n\n` +
            `📤 Отправлено: <b>${sent}/${total}</b>\n` +
            `❌ Не доставлено: <b>${failed.length}</b>`;

        if (failed.length > 0) {
            const shown = failed.slice(0, 30);
            text += `\n\n<b>Не доставлено:</b>\n${shown.map(id => `• ${escapeHtml(id)}`).join('\n')}`;
            if (failed.length > shown.length) {
                text += `\n• … и ещё ${failed.length - shown.length}`;
            }
        }

        if (result?.error) {
            text += `\n\n⚠️ Ошибка: ${escapeHtml(result.error)}`;
        }

        return text;
    }

    async handleAnnounceCommand(chatId, userId, text, message = null) {
        if (!await this.isAdmin(userId)) {
            await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
            return;
        }

        const reply = message?.reply_to_message;
        if (reply && reply.message_id !== undefined && reply.message_id !== null) {
            try {
                const sourceChatId = reply.chat?.id ?? message?.chat?.id ?? chatId;
                await this.createAnnouncementPreviewFromSource(chatId, userId, sourceChatId, reply.message_id, reply);
            } catch (error) {
                console.error('Error creating announcement preview from reply:', error);
                await this.sendMessage(chatId, '❌ Ошибка при создании предпросмотра объявления.');
            }
            return;
        }

        const announcementText = String(text ?? '').trim();
        if (!announcementText) {
            try {
                await this.setAnnouncementWaiting(userId, chatId, 'announce');
                await this.sendMessage(chatId,
                    '📢 <b>Режим ожидания объявления</b>\n\n' +
                    'Отправьте или перешлите боту сообщение объявления любого типа: текст, фото, видео, документ и т.п.\n' +
                    'Можно также ответить на сообщение командой <code>/admin announce</code>.\n\n' +
                    'Для отмены: <code>/admin announce_cancel</code>'
                );
            } catch (error) {
                console.error('Error entering announcement waiting mode:', error);
                await this.sendMessage(chatId, '❌ Ошибка при включении режима ожидания объявления.');
            }
            return;
        }

        if (announcementText.length > ANNOUNCEMENT_MAX_LENGTH) {
            await this.sendMessage(chatId,
                `❌ Текст объявления слишком длинный (${announcementText.length} символов). ` +
                `Максимум: ${ANNOUNCEMENT_MAX_LENGTH}.`
            );
            return;
        }

        try {
            await this.createAnnouncementPreviewFromText(chatId, userId, announcementText);
        } catch (error) {
            console.error('Error creating announcement preview:', error);
            await this.sendMessage(chatId, '❌ Ошибка при создании предпросмотра объявления.');
        }
    }

    async handleTestAnnounceCommand(chatId, userId, text, message = null) {
        if (!await this.isAdmin(userId)) {
            await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
            return;
        }

        const reply = message?.reply_to_message;
        if (reply && reply.message_id !== undefined && reply.message_id !== null) {
            const sourceChatId = reply.chat?.id ?? message?.chat?.id ?? chatId;
            await this.handleTestAnnouncementFromSource(chatId, sourceChatId, reply.message_id);
            return;
        }

        const announcementText = String(text ?? '').trim();
        if (!announcementText) {
            try {
                await this.setAnnouncementWaiting(userId, chatId, 'test');
                await this.sendMessage(chatId,
                    '🧪 <b>Режим ожидания тестового объявления</b>\n\n' +
                    'Отправьте или перешлите боту сообщение объявления любого типа (текст, фото, видео, документ и т.п.) — оно будет скопировано только на 3 тестовых ID.\n' +
                    'Можно также ответить на сообщение командой <code>/admin test_announce</code>.'
                );
            } catch (error) {
                console.error('Error entering test announcement waiting mode:', error);
                await this.sendMessage(chatId, '❌ Ошибка при включении режима ожидания тестового объявления.');
            }
            return;
        }

        if (announcementText.length > ANNOUNCEMENT_MAX_LENGTH) {
            await this.sendMessage(chatId,
                `❌ Текст объявления слишком длинный (${announcementText.length} символов). ` +
                `Максимум: ${ANNOUNCEMENT_MAX_LENGTH}.`
            );
            return;
        }

        await this.sendMessage(chatId,
            `🧪 Запускаю тестовую рассылку объявления на тестовые ID: ${TEST_NOTIFICATION_CHAT_IDS.join(', ')}`
        );

        const result = await this.broadcastAnnouncement(announcementText, {
            targetChatIds: TEST_NOTIFICATION_CHAT_IDS
        });

        await this.sendMessage(chatId, this.formatAnnouncementResult(result, '🧪 Тестовая рассылка объявления'));
    }

    async handleAnnouncementCallback(chatId, messageId, data, userId, ctx = null, requestOrigin = null) {
        if (!await this.isAdmin(userId)) {
            await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
            return false;
        }

        if (!data || !data.startsWith(ANNOUNCEMENT_CALLBACK_PREFIX)) {
            return false;
        }

        if (data === 'admin_announce_cancel' || data.startsWith('admin_announce_cancel_')) {
            const token = data.startsWith('admin_announce_cancel_')
                ? data.slice('admin_announce_cancel_'.length)
                : '';
            if (token) {
                const activeJob = await this.getAnnouncementJob(token);
                if (activeJob && activeJob.status === 'active') {
                    await this.editMessageText(chatId, messageId,
                        '⏳ Рассылка объявления уже выполняется, отменить её нельзя. Дождитесь завершения.',
                        { inline_keyboard: [] }
                    );
                    return true;
                }
            }
            await this.deletePendingAnnouncement(token);
            await this.editMessageText(chatId, messageId, '❌ Рассылка объявления отменена.', { inline_keyboard: [] });
            return true;
        }

        const isSend = data.startsWith('admin_announce_send_');
        const isTest = data.startsWith('admin_announce_test_');
        if (!isSend && !isTest) {
            return false;
        }

        const token = data.slice((isSend ? 'admin_announce_send_' : 'admin_announce_test_').length);
        if (!token) {
            await this.editMessageText(chatId, messageId, '❌ Некорректная кнопка объявления.', { inline_keyboard: [] });
            return false;
        }

        const pending = await this.getPendingAnnouncement(token);
        if (!pending) {
            await this.editMessageText(chatId, messageId,
                '❌ Объявление не найдено или срок действия истёк. Создайте новое командой /admin announce.',
                { inline_keyboard: [] }
            );
            return false;
        }

        if (isTest) {
            await this.editMessageText(chatId, messageId,
                '🧪 Отправляю тестовое объявление на 3 тестовых ID...',
                this.buildAnnouncementKeyboard(token)
            );

            const result = await this.broadcastPendingAnnouncement(pending, {
                targetChatIds: TEST_NOTIFICATION_CHAT_IDS
            });

            let resultText = this.formatAnnouncementResult(result, '🧪 Тестовая рассылка объявления');
            if (pending.type === 'text') {
                resultText += `\n\n<b>📢 Текст объявления:</b>\n${escapeHtml(truncateAnnouncementPreview(pending.text))}`;
            } else {
                resultText += `\n\n📎 Тип: <b>${escapeHtml(pending.source_type || 'Сообщение')}</b>`;
            }

            await this.editMessageText(chatId, messageId, resultText, this.buildAnnouncementKeyboard(token));
            return true;
        }

        try {
            const existingJob = await this.getAnnouncementJob(token);
            if (existingJob && existingJob.status === 'active') {
                await this.editMessageText(chatId, messageId,
                    '⏳ Рассылка этого объявления уже выполняется. Дождитесь завершения.',
                    { inline_keyboard: [] }
                );
                return true;
            }

            const recipients = await this.resolveAnnouncementRecipients();
            if (recipients.length === 0) {
                await this.editMessageText(chatId, messageId,
                    '📭 Нет получателей с включёнными автообновлениями.',
                    { inline_keyboard: [] }
                );
                await this.deletePendingAnnouncement(token);
                return true;
            }

            const origin = requestOrigin || this.env.WORKER_URL || null;

            await this.editMessageText(chatId, messageId,
                `🔄 Отправляю объявление получателям с автообновлениями...\n\n` +
                `📤 Отправлено: <b>0/${recipients.length}</b>`,
                { inline_keyboard: [] }
            );

            const job = await this.createAnnouncementJob({
                token,
                pending,
                recipients,
                adminChatId: chatId,
                statusChatId: chatId,
                statusMessageId: messageId,
                origin
            });

            // Первый кусок отправляем в этой же инвокации, остальные — через self-fetch
            // отдельными инвокациями, чтобы не упереться в лимит 50 subrequests.
            // Если self-fetch не сработал, ежеминутный cron подхватит зависшую очередь.
            await this.runAnnouncementJobChunk(job, { ctx, origin });
        } catch (error) {
            console.error('Error starting announcement broadcast job:', error);
            await this.editMessageText(chatId, messageId,
                `❌ Ошибка запуска рассылки объявления: ${escapeHtml(error?.message || String(error))}`,
                { inline_keyboard: [] }
            );
        }
        return true;
    }

    /**
     * Очищает старые расписания того же типа образования
     */
    async cleanupOldSchedulesByType(educationType, newFileName) {
        try {
            console.log(`🧹 Cleaning up old schedules of type: ${educationType}`);
            
            const schedules = await this.scheduleStorage.getAllSchedules();
            let deletedCount = 0;

            for (const schedule of schedules) {
                // Пропускаем новый файл
                if (schedule.fileName === newFileName) continue;

                const scheduleType = this.parseEducationTypeFromFileName(schedule.fileName);
                
                // Если тот же тип образования - удаляем
                if (scheduleType === educationType) {
                    console.log(`🗑️ Deleting old schedule: ${schedule.fileName}`);
                    
                    await this.scheduleStorage.storage.delete(`file_${schedule.fileName}`);
                    await this.scheduleStorage.metadata.delete(schedule.fileName);
                    await this.scheduleStorage.pdfCache.deletePDF(schedule.fileName);
                    
                    deletedCount++;
                }
            }

            console.log(`✅ Deleted ${deletedCount} old schedules of type ${educationType}`);
            
        } catch (error) {
            console.error('Error cleaning up old schedules:', error);
        }
    }

    /**
     * Скачивает файл из Telegram
     */
    async downloadTelegramFile(fileId) {
        try {
            // Получаем информацию о файле
            const fileUrl = `https://api.telegram.org/bot${this.env.BOT_TOKEN}/getFile?file_id=${fileId}`;
            const fileResponse = await fetch(fileUrl);
            const fileData = await fileResponse.json();

            if (!fileData.ok || !fileData.result.file_path) {
                throw new Error('Failed to get file path');
            }

            // Скачиваем файл
            const downloadUrl = `https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${fileData.result.file_path}`;
            const downloadResponse = await fetch(downloadUrl);

            if (!downloadResponse.ok) {
                throw new Error('Failed to download file');
            }

            return await downloadResponse.arrayBuffer();

        } catch (error) {
            console.error('Error downloading Telegram file:', error);
            return null;
        }
    }

    /**
     * Определяет тип образования из названия файла
     */
    parseEducationTypeFromFileName(fileName) {
        const lowerName = fileName.toLowerCase();
        if (lowerName.includes('спо') || lowerName.includes('spo')) {
            return 'СПО';
        } else if (lowerName.includes('во') || lowerName.includes('vo') || lowerName.includes('высшее')) {
            return 'ВО';
        }
        return null;
    }

    async forceBroadcast(chatId, fileName) {
        try {
            if (!fileName) {
                await this.sendMessage(chatId, '❌ Использование: /admin force_broadcast [имя_файла]');
                return;
            }
            
            await this.sendMessage(chatId, `🔄 Запускаю принудительную рассылку для: ${fileName}`);
            
            const scheduleStorage = new ScheduleStorage(this.env);
            const scheduleData = await scheduleStorage.getSchedule(fileName);
            
            if (!scheduleData) {
                await this.sendMessage(chatId, `❌ Файл не найден: ${fileName}`);
                return;
            }
            
            const fileInfo = {
                fileName: fileName,
                fileBuffer: scheduleData.file,
                commentDate: scheduleData.metadata?.commentDate || new Date().toISOString(),
                date: new Date(),
                size: scheduleData.metadata?.size || 0
            };
            
            await broadcastNewSchedule(this.env, fileInfo, false);
            
            await this.sendMessage(chatId, `✅ Принудительная рассылка запущена для: ${fileName}`);
            
        } catch (error) {
            console.error('Error in force broadcast:', error);
            await this.sendMessage(chatId, `❌ Ошибка: ${error.message}`);
        }
    }

    async testBroadcast(chatId, fileName = null, options = {}) {
        try {
            let targetFileName = fileName;

            if (!targetFileName) {
                const schedules = await this.scheduleStorage.getAllSchedules();
                if (schedules.length === 0) {
                    const noSchedulesText = '❌ Нет сохранённых расписаний для тестовой рассылки.';
                    if (options.statusMessageId) {
                        await this.editMessageText(chatId, options.statusMessageId, noSchedulesText);
                    } else {
                        await this.sendMessage(chatId, noSchedulesText);
                    }
                    return;
                }

                schedules.sort((a, b) => {
                    const getTimestamp = (schedule) => {
                        const meta = schedule.metadata || {};
                        return new Date(meta.saved_at || meta.downloaded_at || meta.comment_date || 0).getTime() || 0;
                    };
                    return getTimestamp(b) - getTimestamp(a);
                });
                targetFileName = schedules[0].fileName;
            }

            const scheduleData = await this.scheduleStorage.getSchedule(targetFileName);
            if (!scheduleData) {
                const notFoundText = `❌ Файл не найден: ${targetFileName}`;
                if (options.statusMessageId) {
                    await this.editMessageText(chatId, options.statusMessageId, notFoundText);
                } else {
                    await this.sendMessage(chatId, notFoundText);
                }
                return;
            }

            const startText = `🧪 Запускаю тестовую рассылку для: ${targetFileName}\n` +
                `Получатели: ${TEST_NOTIFICATION_CHAT_IDS.join(', ')}`;

            if (options.statusMessageId) {
                await this.editMessageText(chatId, options.statusMessageId, startText);
            } else {
                await this.sendMessage(chatId, startText);
            }

            const fileInfo = {
                fileName: targetFileName,
                fileBuffer: scheduleData.file,
                commentDate: new Date().toISOString(),
                date: new Date(),
                size: scheduleData.metadata?.size || 0,
                is_admin_upload: true
            };

            const result = await broadcastNewSchedule(this.env, fileInfo, false, {
                targetChatIds: TEST_NOTIFICATION_CHAT_IDS,
                force: true
            });

            if (result?.error) {
                await this.sendMessage(chatId, `❌ Ошибка тестовой рассылки: ${result.error}`);
                return;
            }

            let resultText = `✅ Тестовая рассылка завершена: отправлено ${result?.sentCount || 0}/${result?.total || TEST_NOTIFICATION_CHAT_IDS.length}`;
            if (result?.failed?.length) {
                resultText += `\n❌ Не доставлено: ${result.failed.join(', ')}`;
            }
            await this.sendMessage(chatId, resultText);
        } catch (error) {
            console.error('Error in test broadcast:', error);
            await this.sendMessage(chatId, `❌ Ошибка тестовой рассылки: ${error.message}`);
        }
    }

    async sendMessage(chatId, text, replyMarkup = null) {
        const url = `https://api.telegram.org/bot${this.env.BOT_TOKEN}/sendMessage`;
        
        const body = {
            chat_id: chatId,
            text: text,
            parse_mode: 'HTML'
        };
        
        if (replyMarkup) {
            body.reply_markup = replyMarkup;
        }
        
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            return await response.json();
        } catch (error) {
            console.error('Error sending admin message:', error);
            return null;
        }
    }

    async editMessageText(chatId, messageId, text, replyMarkup = null) {
        const url = `https://api.telegram.org/bot${this.env.BOT_TOKEN}/editMessageText`;
        
        const body = {
            chat_id: chatId,
            message_id: messageId,
            text: text,
            parse_mode: 'HTML'
        };
        
        if (replyMarkup) {
            body.reply_markup = replyMarkup;
        }
        
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            return await response.json();
        } catch (error) {
            console.error('Error editing message:', error);
            return null;
        }
    }

    async showAdminHelp(chatId) {
        const helpText = `
<b>👑 Панель администратора</b>

<b>Основные команды:</b>
/admin stats - Статистика бота
/admin clear_data [confirm] - Очистка всех данных
/admin clear_cache [confirm] - Очистка кэша PDF
/admin block [user/group] [id] - Заблокировать
/admin unblock [user/group] [id] - Разблокировать
/admin blocked - Список заблокированных
/admin check_updates - Ручная проверка обновлений
/admin cleanup - Очистка старых данных
/admin api_continue - Возобновить API конвертации PDF
/admin api_disable - Отключить API конвертации PDF
/admin reconvert_pdfs - Переконвертировать все PDF файлы
/admin force_broadcast [Расписание ВО 08.12.2025 - 14.12.2025.xlsx]
/admin test_broadcast [имя_файла] - Тестовая рассылка только на 3 тестовых ID
/admin announce - Объявление всем с автообновлениями: текст, фото, видео, документ и т.п.
/admin announce [текст] - Быстрый предпросмотр текстового объявления
/admin test_announce - Тестовая отправка объявления на 3 тестовых ID (через copyMessage)
/admin announce_cancel - Отменить режим ожидания объявления

<b>📢 Объявления:</b>
• Введите /admin announce и отправьте или перешлите боту готовое сообщение любого типа
  (текст, фото, видео, документ и т.п.), либо ответьте на сообщение командой /admin announce
• Получают только пользователи и группы с включёнными автообновлениями (любой тип образования)
• Сообщение копируется получателям как новое сообщение от бота (copyMessage) без пометки пересылки
• Перед реальной рассылкой доступны предпросмотр, тест на 3 ID и отмена

<b>📤 Загрузка своего расписания:</b>
• Просто отправьте боту Excel файл (.xlsx или .xls)
• Название должно содержать "СПО" или "ВО"
• Бот автоматически заменит старое расписание этого типа
• Можно сделать рассылку после загрузки

<b>Текущие настройки:</b>
• Интервал проверки: ${this.env.CHECK_INTERVAL_MINUTES || 10} мин
• Лимит запросов: ${this.env.MAX_REQUESTS_PER_30SEC || 3} в 30 сек
`;

        await this.sendMessage(chatId, helpText);
    }

    async showBotStats(chatId) {
        try {
            const users = await this.userStorage.getAllUsers();
            const groups = await this.groupStorage.getAllGroups();
            const schedules = await this.scheduleStorage.getAllSchedules();
            const blocked = await this.getBlockedList();
            
            // Получаем статистику кэша
            const cacheStats = await this.getCacheStats();
            
            // Проверяем статус API конвертации
            const apiEnabled = await this.isPDFApiEnabled();
            
            const statsText = `
<b>📊 Статистика бота</b>

<b>Пользователи:</b>
• Всего: ${users.length}
• С автообновлениями: ${(await this.userStorage.getUsersWithAutoUpdates()).length}

<b>Группы:</b>
• Всего: ${groups.length}
• С автообновлениями: ${(await this.groupStorage.getGroupsWithAutoUpdates()).length}

<b>Расписания:</b>
• Всего файлов: ${schedules.length}

<b>Кэш PDF:</b>
• Файлов в кэше: ${cacheStats.pdfCount}
• Общий размер: ${cacheStats.totalSize}
• API конвертации: ${apiEnabled ? '✅ Включен' : '❌ Отключен'}

<b>Безопасность:</b>
• Заблокировано: ${blocked.length}

<b>Настройки:</b>
• Интервал проверки: ${this.env.CHECK_INTERVAL_MINUTES || 10} мин
• Лимит запросов: ${this.env.MAX_REQUESTS_PER_30SEC || 3}
`;

            await this.sendMessage(chatId, statsText);
        } catch (error) {
            console.error('Error showing stats:', error);
            await this.sendMessage(chatId, '❌ Ошибка при получении статистики.');
        }
    }

    async getCacheStats() {
        try {
            // Получаем статистику PDF кэша
            const pdfCacheList = await this.env.PDF_CACHE.list();
            let pdfCount = 0;
            let totalSize = 0;

            for (const key in pdfCacheList.keys) {
                if (pdfCacheList.keys[key].name.startsWith('pdf_')) {
                    pdfCount++;
                    // Примерный расчет размера (base64 увеличивает размер на ~33%)
                    const data = await this.env.PDF_CACHE.get(pdfCacheList.keys[key].name);
                    if (data) {
                        totalSize += Math.ceil(data.length * 0.75); // Примерный размер в байтах
                    }
                }
            }

            // Форматируем размер для читаемости
            let sizeText;
            if (totalSize < 1024) {
                sizeText = `${totalSize} Б`;
            } else if (totalSize < 1024 * 1024) {
                sizeText = `${(totalSize / 1024).toFixed(2)} КБ`;
            } else {
                sizeText = `${(totalSize / (1024 * 1024)).toFixed(2)} МБ`;
            }

            return {
                pdfCount,
                totalSize: sizeText
            };
        } catch (error) {
            console.error('Error getting cache stats:', error);
            return { pdfCount: 0, totalSize: '0 Б' };
        }
    }

    async clearAllData(chatId, confirmation) {
        try {
            if (confirmation !== 'confirm') {
                await this.sendMessage(chatId, 
                    '⚠️ <b>ВНИМАНИЕ: Это действие удалит ВСЕ данные!</b>\n\n' +
                    'Будут удалены:\n' +
                    '• Все пользователи и настройки\n' +
                    '• Все групповые настройки\n' +
                    '• Все расписания\n' +
                    '• Весь кэш PDF\n\n' +
                    'Для подтверждения введите: <code>/admin clear_data confirm</code>'
                );
                return;
            }
            
            let message = '🔄 Начинаю очистку данных...\n\n';
            
            // Удаляем пользователей
            const userCount = (await this.userStorage.getAllUsers()).length;
            await this.userStorage.deleteAllUsers();
            message += `✅ Пользователи: удалено ${userCount}\n`;
            
            // Удаляем группы
            const groupCount = (await this.groupStorage.getAllGroups()).length;
            await this.groupStorage.deleteAllGroups();
            message += `✅ Группы: удалено ${groupCount}\n`;
            
            // Удаляем расписания
            const scheduleCount = await this.scheduleStorage.deleteAllSchedules();
            message += `✅ Расписания: удалено ${scheduleCount}\n`;
            
            // Очищаем кэш PDF
            const cacheCleared = await this.clearAllCache();
            message += `✅ Кэш PDF: очищен\n\n`;
            
            message += '♻️ <b>Все данные успешно удалены!</b>';
            
            await this.sendMessage(chatId, message);
            
        } catch (error) {
            console.error('Error clearing data:', error);
            await this.sendMessage(chatId, '❌ Ошибка при очистке данных.');
        }
    }

    async clearCache(chatId, confirmation) {
        try {
            if (confirmation !== 'confirm') {
                const cacheStats = await this.getCacheStats();
                
                await this.sendMessage(chatId, 
                    '🗑️ <b>Очистка кэша PDF</b>\n\n' +
                    `Текущий размер кэша: <b>${cacheStats.totalSize}</b>\n` +
                    `Файлов в кэше: <b>${cacheStats.pdfCount}</b>\n\n` +
                    '⚠️ Это действие удалит все кэшированные PDF файлы.\n' +
                    'При следующем запросе расписания они будут созданы заново.\n\n' +
                    'Для подтверждения введите: <code>/admin clear_cache confirm</code>'
                );
                return;
            }
            
            await this.sendMessage(chatId, '🔄 Начинаю очистку кэша PDF...');
            
            const result = await this.clearAllCache();
            
            if (result.success) {
                await this.sendMessage(chatId, 
                    `✅ <b>Кэш успешно очищен!</b>\n\n` +
                    `Удалено файлов: ${result.deletedCount}\n` +
                    `Освобождено места: ${result.freedSpace}`
                );
            } else {
                await this.sendMessage(chatId, '❌ Ошибка при очистке кэша.');
            }
            
        } catch (error) {
            console.error('Error clearing cache:', error);
            await this.sendMessage(chatId, '❌ Ошибка при очистке кэша.');
        }
    }

    async clearAllCache() {
        try {
            let deletedCount = 0;
            let totalFreedSize = 0;

            // Очищаем PDF кэш
            const pdfCacheList = await this.env.PDF_CACHE.list();
            
            for (const key in pdfCacheList.keys) {
                if (pdfCacheList.keys[key].name.startsWith('pdf_')) {
                    try {
                        // Получаем размер перед удалением для статистики
                        const data = await this.env.PDF_CACHE.get(pdfCacheList.keys[key].name);
                        if (data) {
                            totalFreedSize += Math.ceil(data.length * 0.75);
                        }
                        
                        await this.env.PDF_CACHE.delete(pdfCacheList.keys[key].name);
                        deletedCount++;
                        console.log(`Deleted cached PDF: ${pdfCacheList.keys[key].name}`);
                    } catch (error) {
                        console.error(`Error deleting cached file ${pdfCacheList.keys[key].name}:`, error);
                    }
                }
            }

            // Форматируем размер для читаемости
            let freedSpace;
            if (totalFreedSize < 1024) {
                freedSpace = `${totalFreedSize} Б`;
            } else if (totalFreedSize < 1024 * 1024) {
                freedSpace = `${(totalFreedSize / 1024).toFixed(2)} КБ`;
            } else {
                freedSpace = `${(totalFreedSize / (1024 * 1024)).toFixed(2)} МБ`;
            }

            console.log(`Cache cleared: ${deletedCount} files, ${freedSpace} freed`);
            
            return {
                success: true,
                deletedCount,
                freedSpace
            };
            
        } catch (error) {
            console.error('Error clearing all cache:', error);
            return {
                success: false,
                deletedCount: 0,
                freedSpace: '0 Б'
            };
        }
    }

    async setPDFApiEnabled(enabled) {
        try {
            await this.adminStorage.put('pdf_api_enabled', enabled ? 'true' : 'false');
            return true;
        } catch (error) {
            console.error('Error setting PDF API enabled:', error);
            return false;
        }
    }

    async isPDFApiEnabled() {
        try {
            const enabled = await this.adminStorage.get('pdf_api_enabled');
            return enabled !== 'false'; // По умолчанию включен
        } catch (error) {
            console.error('Error getting PDF API enabled:', error);
            return true;
        }
    }

    async reconvertAllPDFs(chatId) {
        try {
            await this.sendMessage(chatId, '🔄 Начинаю переконвертацию всех файлов в PDF...');
            
            const scheduleStorage = new ScheduleStorage(this.env);
            const pdfConverter = new PDFConverter(this.env.ZAMZAR_API_KEY);
            
            // Получаем все расписания
            const schedules = await scheduleStorage.getAllSchedules();
            
            if (schedules.length === 0) {
                await this.sendMessage(chatId, '❌ Нет файлов для конвертации.');
                return;
            }
            
            let converted = 0;
            let failed = 0;
            let skipped = 0;
            const minSize = 5 * 1024; // 5 KB
            
            await this.sendMessage(chatId, `🔄 Найдено ${schedules.length} файлов. Начинаю конвертацию...`);
            
            for (const schedule of schedules) {
                try {
                    const fileName = schedule.fileName;
                    
                    // Проверяем текущий PDF в кэше
                    const cachedPDF = await scheduleStorage.pdfCache.getPDF(fileName);
                    
                    if (cachedPDF) {
                        // Если PDF уже есть и его размер нормальный, пропускаем
                        if (cachedPDF.byteLength >= minSize) {
                            console.log(`✅ PDF уже нормальный: ${fileName} (${cachedPDF.byteLength} байт)`);
                            skipped++;
                            continue;
                        }
                        
                        console.log(`🔄 PDF слишком маленький, переконвертирую: ${fileName} (${cachedPDF.byteLength} байт)`);
                    } else {
                        console.log(`🔄 PDF отсутствует, конвертирую: ${fileName}`);
                    }
                    
                    // Получаем Excel файл
                    const scheduleData = await scheduleStorage.getSchedule(fileName);
                    if (!scheduleData || !scheduleData.file) {
                        console.log(`❌ Не удалось получить Excel файл: ${fileName}`);
                        failed++;
                        continue;
                    }
                    
                    // Конвертируем в PDF
                    console.log(`🔄 Конвертирую в PDF: ${fileName}`);
                    const pdfBuffer = await pdfConverter.convertExcelToPDF(scheduleData.file, fileName);
                    
                    if (pdfBuffer && pdfBuffer.byteLength >= minSize) {
                        // Сохраняем в кэш PDF
                        await scheduleStorage.pdfCache.savePDF(fileName, pdfBuffer);
                        converted++;
                        
                        console.log(`✅ Успешно конвертирован: ${fileName} (${pdfBuffer.byteLength} байт)`);
                        await this.sendMessage(chatId, `✅ ${fileName}: ${(pdfBuffer.byteLength / 1024).toFixed(1)} KB`);
                    } else if (pdfBuffer && pdfBuffer.byteLength < minSize) {
                        console.log(`❌ PDF слишком маленький после конвертации: ${fileName} (${pdfBuffer.byteLength} байт)`);
                        
                        // Удаляем плохой PDF из кэша
                        await scheduleStorage.pdfCache.deletePDF(fileName);
                        failed++;
                        
                        await this.sendMessage(chatId, `❌ ${fileName}: PDF слишком маленький (${pdfBuffer.byteLength} байт)`);
                    } else {
                        console.log(`❌ Ошибка конвертации: ${fileName}`);
                        failed++;
                        
                        await this.sendMessage(chatId, `❌ ${fileName}: ошибка конвертации`);
                    }
                    
                    // Задержка между конвертациями чтобы не превысить лимиты API
                    await new Promise(resolve => setTimeout(resolve, 3000));
                    
                } catch (error) {
                    console.error(`❌ Ошибка при обработке ${schedule.fileName}:`, error);
                    failed++;
                    
                    await this.sendMessage(chatId, `❌ ${schedule.fileName}: ${error.message}`);
                }
            }
            
            const resultMessage = `
<b>✅ Переконвертация завершена!</b>

📊 Результаты:
• Всего файлов: ${schedules.length}
• Успешно конвертировано: ${converted}
• Пропущено (уже нормальные): ${skipped}
• Не удалось: ${failed}

${failed > 0 ? '⚠️ <i>Некоторые файлы не удалось конвертировать. Возможно, закончились лимиты API.</i>' : '🎉 Все файлы успешно конвертированы!'}
            `.trim();
            
            await this.sendMessage(chatId, resultMessage);
            
        } catch (error) {
            console.error('Error reconverting all PDFs:', error);
            await this.sendMessage(chatId, `❌ Ошибка при переконвертации: ${error.message}`);
        }
    }

    async manualCheckUpdates(chatId) {
        try {
            await this.sendMessage(chatId, '🔄 Запускаю ручную проверку обновлений...');

            // Проверяем наличие необходимых переменных
            if (!this.env.VK_TOKEN || !this.env.VK_GROUP_ID) {
                await this.sendMessage(chatId, 
                    '❌ <b>Ошибка проверки обновлений</b>\n\n' +
                    'Не установлены переменные окружения:\n' +
                    `${!this.env.VK_TOKEN ? '• VK_TOKEN\n' : ''}` +
                    `${!this.env.VK_GROUP_ID ? '• VK_GROUP_ID\n' : ''}` +
                    '\nПроверьте настройки бота.'
                );
                return;
            }

            // Импортируем VKClient
            const { VKClient } = await import('./vk-api.js');
            const vk = new VKClient(this.env.VK_TOKEN);
            
            // Получаем закрепленный пост
            await this.sendMessage(chatId, '📋 Получаю закрепленный пост...');
            const pinnedPost = await vk.getPinnedPost(this.env.VK_GROUP_ID);
            
            if (!pinnedPost) {
                await this.sendMessage(chatId, '❌ Не удалось найти закрепленный пост в группе.');
                return;
            }

            await this.sendMessage(chatId, `✅ Найден закрепленный пост (ID: ${pinnedPost.id})`);

            // Получаем комментарии с вложениями
            await this.sendMessage(chatId, '📥 Получаю комментарии с файлами...');
            const comments = await vk.getCommentsWithAttachments(this.env.VK_GROUP_ID, pinnedPost.id);
            
            if (!comments || comments.length === 0) {
                await this.sendMessage(chatId, '❌ В комментариях не найдено файлов.');
                return;
            }

            await this.sendMessage(chatId, `✅ Найдено комментариев с вложениями: ${comments.length}`);

            // Ищем Excel файлы
            const xlsxFiles = [];
            for (const comment of comments) {
                for (const attachment of comment.attachments) {
                    if (attachment.type === 'doc') {
                        const doc = attachment.doc;
                        const fileName = doc.title;
                        
                        if (fileName.toLowerCase().endsWith('.xlsx') || fileName.toLowerCase().endsWith('.xls')) {
                            xlsxFiles.push({
                                doc: doc,
                                title: doc.title,
                                url: doc.url,
                                date: comment.date,
                                comment_id: comment.id
                            });
                        }
                    }
                }
            }

            if (xlsxFiles.length === 0) {
                await this.sendMessage(chatId, '❌ Не найдено Excel файлов в комментариях.');
                return;
            }

            await this.sendMessage(chatId, `📊 Найдено Excel файлов: ${xlsxFiles.length}`);

            // Проверяем какие файлы новые или обновленные
            let newFilesCount = 0;
            let updatedFilesCount = 0;
            let incompleteFilesCount = 0;
            let existingFilesCount = 0;
            let newFilesList = [];
            let updatedFilesList = [];
            let incompleteFilesList = [];

            for (const fileInfo of xlsxFiles) {
                const fileName = fileInfo.title;
                const hasCompleteData = await this.scheduleStorage.hasCompleteSchedule(fileName);
                const existingCommentDate = await this.scheduleStorage.getCommentDate(fileName);
                const newCommentDate = new Date(fileInfo.date * 1000);
                
                let isNew = false;
                let isUpdated = false;
                let isIncomplete = false;
                
                if (!hasCompleteData) {
                    // Файл неполный (нет метаданных или времени комментария)
                    isIncomplete = true;
                    incompleteFilesCount++;
                    incompleteFilesList.push(fileName);
                } else if (existingCommentDate && newCommentDate > existingCommentDate) {
                    isUpdated = true;
                    updatedFilesCount++;
                    updatedFilesList.push(fileName);
                } else {
                    existingFilesCount++;
                    continue;
                }
                
                if (isIncomplete || isUpdated) {
                    await this.sendMessage(chatId, `${isIncomplete ? '🔄 Неполный файл (перезагружаю)' : '🔄 Обновленный файл'}: ${fileName}`);
                    
                    try {
                        // Скачиваем файл
                        await this.sendMessage(chatId, `📥 Скачиваю файл: ${fileName}`);
                        const fileBuffer = await vk.downloadFile(fileInfo.url);
                        
                        if (fileBuffer && fileBuffer.byteLength > 1000) {
                            // Сохраняем файл
                            const { PDFConverter } = await import('./pdf-converter.js');
                            const pdfConverter = new PDFConverter(this.env.ZAMZAR_API_KEY);
                            
                            const metadata = {
                                fileName: fileName,
                                commentId: fileInfo.comment_id,
                                commentDate: new Date(fileInfo.date * 1000).toISOString(),
                                date: new Date(fileInfo.date * 1000).toISOString(),
                                size: fileInfo.doc.size,
                                url: fileInfo.url,
                                downloaded_at: new Date().toISOString()
                            };
                            
                            const saved = await this.scheduleStorage.saveSchedule(
                                fileName, 
                                fileBuffer, 
                                metadata,
                                pdfConverter
                            );
                            
                            if (saved) {
                                await this.sendMessage(chatId, `✅ Файл ${isIncomplete ? 'восстановлен' : 'обновлен'}: ${fileName}`);
                                
                                // Запускаем рассылку для нового/обновленного файла
                                await broadcastNewSchedule(this.env, {
                                    fileName: fileName,
                                    fileBuffer: fileBuffer,
                                    commentId: fileInfo.comment_id,
                                    commentDate: new Date(fileInfo.date * 1000).toISOString(),
                                    date: new Date(fileInfo.date * 1000),
                                    size: fileInfo.doc.size,
                                    url: fileInfo.url
                                }, isUpdated);
                                
                            } else {
                                await this.sendMessage(chatId, `❌ Ошибка ${isIncomplete ? 'восстановления' : 'обновления'}: ${fileName}`);
                            }
                        } else {
                            await this.sendMessage(chatId, `❌ Ошибка скачивания: ${fileName}`);
                        }
                    } catch (fileError) {
                        console.error(`Error processing file ${fileName}:`, fileError);
                        await this.sendMessage(chatId, `❌ Ошибка обработки: ${fileName}`);
                    }
                    
                    // Задержка между обработкой файлов
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }
            }

            // Очищаем старые расписания
            await this.sendMessage(chatId, '🗑️ Очищаю старые расписания...');
            const { deletedSchedules, deletedMetadata } = await this.scheduleStorage.deleteOldSchedules();

            const resultMessage = `
<b>✅ Проверка обновлений завершена</b>

📊 <b>Результаты:</b>
• Найдено файлов в ВК: ${xlsxFiles.length}
• Новых файлов: ${incompleteFilesCount}
• Обновленных файлов: ${updatedFilesCount}
• Уже существующих: ${existingFilesCount}
• Удалено старых расписаний: ${deletedSchedules}
• Удалено старых метаданных: ${deletedMetadata}

${incompleteFilesCount > 0 ? `🔄 <b>Восстановленные файлы (неполные данные):</b>\n${incompleteFilesList.map(file => `• ${file}`).join('\n')}\n\n` : ''}
${updatedFilesCount > 0 ? `🔄 <b>Обновленные файлов:</b>\n${updatedFilesList.map(file => `• ${file}`).join('\n')}\n\n` : ''}
${incompleteFilesCount === 0 && updatedFilesCount === 0 ? '📝 Новых и обновленных файлов не найдено' : ''}
            `.trim();

            await this.sendMessage(chatId, resultMessage);
            
        } catch (error) {
            console.error('Error during manual check:', error);
            await this.sendMessage(chatId, 
                '❌ <b>Ошибка при проверке обновлений</b>\n\n' +
                `Ошибка: ${error.message}\n\n` +
                'Подробности в логах бота.'
            );
        }
    }

    async blockEntity(chatId, args) {
        try {
            if (args.length < 2) {
                await this.sendMessage(chatId, '❌ Использование: /admin block [user/group] [id]');
                return;
            }
            
            const type = args[0];
            const id = args[1];
            
            await this.blockUser(id);
            await this.sendMessage(chatId, `✅ ${type === 'user' ? 'Пользователь' : 'Группа'} ${id} заблокирован(а)`);
            
        } catch (error) {
            console.error('Error blocking entity:', error);
            await this.sendMessage(chatId, '❌ Ошибка при блокировке.');
        }
    }

    async unblockEntity(chatId, args) {
        try {
            if (args.length < 2) {
                await this.sendMessage(chatId, '❌ Использование: /admin unblock [user/group] [id]');
                return;
            }
            
            const type = args[0];
            const id = args[1];
            
            await this.unblockUser(id);
            await this.sendMessage(chatId, `✅ ${type === 'user' ? 'Пользователь' : 'Группа'} ${id} разблокирован(а)`);
            
        } catch (error) {
            console.error('Error unblocking entity:', error);
            await this.sendMessage(chatId, '❌ Ошибка при разблокировке.');
        }
    }

    async showBlockedList(chatId) {
        try {
            const blocked = await this.getBlockedList();
            
            if (blocked.length === 0) {
                await this.sendMessage(chatId, '✅ Нет заблокированных пользователей/групп');
                return;
            }
            
            let message = '<b>🚫 Заблокированные:</b>\n\n';
            blocked.forEach((id, index) => {
                message += `${index + 1}. ${id}\n`;
            });
            
            await this.sendMessage(chatId, message);
            
        } catch (error) {
            console.error('Error showing blocked list:', error);
            await this.sendMessage(chatId, '❌ Ошибка при получении списка.');
        }
    }

    async manualCleanup(chatId) {
        try {
            await this.sendMessage(chatId, '🗑️ Запускаю очистку старых данных...');
            
            const { deletedSchedules, deletedMetadata } = await this.scheduleStorage.deleteOldSchedules();
            
            await this.sendMessage(chatId, 
                `✅ Очистка завершена\n\n` +
                `Удалено расписаний старше 14 дней: ${deletedSchedules}\n` +
                `Удалено метаданных старше 14 дней: ${deletedMetadata}\n` +
                `Текущее время: ${new Date().toLocaleString('ru-RU')}`
            );
            
        } catch (error) {
            console.error('Error during cleanup:', error);
            await this.sendMessage(chatId, '❌ Ошибка при очистке данных.');
        }
    }
}