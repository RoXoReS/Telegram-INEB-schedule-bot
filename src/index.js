import { UserStorage, GroupStorage, ScheduleStorage } from './storage.js';
import { TelegramHandlers } from './telegram-handlers.js';
import { VKClient } from './vk-api.js';
import { PDFConverter } from './pdf-converter.js';
import { CronRateLimiter } from './memory-rate-limiter.js';
import { AdminPanel } from './admin.js';
import { broadcastNewSchedule, continueScheduleBroadcastJob, resumeStaleScheduleBroadcastJobs } from './broadcast.js';
import { getScheduleType, shouldDownloadFile, shouldNotifyForFile } from './schedule-utils.js';
import { parseEducationType } from './utils.js';

// Глобальная переменная для лимитера (будет пересоздаваться при холодном старте)
let rateLimiter = null;

// Публичные команды для меню Telegram (без админских команд)
const PUBLIC_BOT_COMMANDS = [
    { command: 'start', description: 'Запустить бота' },
    { command: 'help', description: 'Помощь по боту' },
    { command: 'setup', description: 'Настройки бота' }
];

async function registerBotCommands(env) {
    if (!env.BOT_TOKEN) return false;

    try {
        const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setMyCommands`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ commands: PUBLIC_BOT_COMMANDS })
        });

        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.ok) {
            console.error('❌ Не удалось обновить меню команд:', data?.description || response.status);
            return false;
        }

        console.log('✅ Меню команд бота обновлено');
        return true;
    } catch (error) {
        console.error('Error setting bot commands:', error);
        return false;
    }
}

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'POST' && path === '/webhook') {
        return await handleTelegramUpdate(request, env, ctx);
    }

    if (request.method === 'POST' && path === '/internal/announcement-continue') {
        return await handleAnnouncementContinuation(request, env, ctx);
    }

    if (request.method === 'POST' && path === '/internal/schedule-broadcast-continue') {
        return await handleScheduleBroadcastContinuation(request, env, ctx);
    }

    if (path === '/status') {
        return new Response('🤖 Бот расписания работает с PDF конвертацией!', {
            headers: { 'Content-Type': 'text/plain' }
        });
    }

    if (path === '/check-updates' && request.method === 'POST') {
        ctx.waitUntil(checkForUpdates(env));
        return new Response('Проверка обновлений запущена', {
            headers: { 'Content-Type': 'text/plain' }
        });
    }

    if (path === '/cleanup-old-schedules' && request.method === 'POST') {
        const scheduleStorage = new ScheduleStorage(env);
        const { deletedSchedules, deletedMetadata } = await scheduleStorage.deleteOldSchedules();
        return new Response(`Очистка старых расписаний завершена. Удалено расписаний: ${deletedSchedules}, метаданных: ${deletedMetadata}`, {
            headers: { 'Content-Type': 'text/plain' }
        });
    }

    if (path === '/clear-cache' && request.method === 'POST') {
        const scheduleStorage = new ScheduleStorage(env);
        const deletedCount = await scheduleStorage.clearAllCache();
        return new Response(`Очистка кэша завершена. Удалено файлов: ${deletedCount}`, {
            headers: { 'Content-Type': 'text/plain' }
        });
    }

    // Эндпоинт для сброса rate limit (можно вызывать по крону)
    if (path === '/reset-rate-limit' && request.method === 'POST') {
        if (!rateLimiter) {
            rateLimiter = new CronRateLimiter();
        }
        const resetCount = rateLimiter.resetAll();
        return new Response(`Rate limit сброшен. Очищено ${resetCount} счетчиков.`, {
            headers: { 'Content-Type': 'text/plain' }
        });
    }

    if (path === '/startup-check' && request.method === 'POST') {
        ctx.waitUntil(startupTasks(env));
        return new Response('Стартовые проверки запущены', {
            headers: { 'Content-Type': 'text/plain' }
        });
    }

    if (path === '/' && request.method === 'GET') {
        return new Response(`
            <html>
                <head>
                    <title>🤖 Бот расписаний</title>
                    <style>
                        body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; }
                        .status { background: #f0f8ff; padding: 20px; border-radius: 10px; margin: 20px 0; }
                        .endpoints { background: #f9f9f9; padding: 15px; border-radius: 5px; }
                    </style>
                </head>
                <body>
                    <h1>🤖 Бот расписаний</h1>
                    <div class="status">
                        <h3>✅ Бот работает!</h3>
                        <p>Статус: <strong>Активен</strong></p>
                        <p>Проверка обновлений: каждые ${env.CHECK_INTERVAL_MINUTES || 10} минут</p>
                        <p>Формат: PDF (открывается прямо в Telegram)</p>
                        <p>Лимит запросов: 15 в 30 секунд (сбрасывается каждые 5 минут)</p>
                        <p>Уведомления: новые файлы на текущую неделю (пн-чт) + все файлы на следующую неделю</p>
                    </div>
                    <div class="endpoints">
                        <h4>Доступные эндпоинты:</h4>
                        <ul>
                            <li><strong>GET /</strong> - эта страница</li>
                            <li><strong>GET /status</strong> - статус бота</li>
                            <li><strong>POST /check-updates</strong> - ручная проверка обновлений</li>
                            <li><strong>POST /cleanup-old-schedules</strong> - очистка старых расписаний</li>
                            <li><strong>POST /reset-rate-limit</strong> - сброс rate limit</li>
                            <li><strong>POST /startup-check</strong> - стартовые проверки</li>
                            <li><strong>POST /webhook</strong> - вебхук Telegram</li>
                        </ul>
                    </div>
                </body>
            </html>
        `, {
            headers: { 'Content-Type': 'text/html' }
        });
    }

    return new Response('Not Found', { status: 404 });
}

async function handleTelegramUpdate(request, env, ctx) {
    try {
        const update = await request.json();
        
        // Инициализируем умный лимитер при первом запросе
        if (!rateLimiter) {
            rateLimiter = new CronRateLimiter();
            console.log('Smart rate limiter initialized');
        }
        
        // Инициализируем хранилища и обработчики
        const userStorage = new UserStorage(env);
        const groupStorage = new GroupStorage(env);
        const scheduleStorage = new ScheduleStorage(env);
        const pdfConverter = new PDFConverter(env.ZAMZAR_API_KEY);
        const adminPanel = new AdminPanel(env, userStorage, groupStorage, scheduleStorage);
        const handlers = new TelegramHandlers(env, userStorage, groupStorage, scheduleStorage, pdfConverter, null, adminPanel);

        // Проверяем команды администратора (без ограничений)
        if (update.message && update.message.text && update.message.text.startsWith('/admin')) {
            const userId = update.message.from.id;
            const chatId = update.message.chat.id;
            const text = update.message.text;
            
            if (await adminPanel.isAdmin(userId)) {
                await adminPanel.handleAdminCommand(chatId, userId, text, ctx, update.message);
                return new Response('OK', { status: 200 });
            }
        }

        // Если админ в режиме ожидания объявления — принимаем любое сообщение (текст, фото, видео, документ и т.п.)
        if (update.message && update.message.from) {
            const userId = update.message.from.id;
            const chatId = update.message.chat.id;

            if (await adminPanel.isAdmin(userId)) {
                const handledAnnouncement = await adminPanel.handleAnnouncementInput(update.message, ctx);
                if (handledAnnouncement) {
                    return new Response('OK', { status: 200 });
                }
            }
        }

        // Обрабатываем загруженные файлы от администратора
        if (update.message && update.message.document) {
            const userId = update.message.from.id;
            const chatId = update.message.chat.id;
            const document = update.message.document;
            const fileName = document.file_name;
            const fileId = document.file_id;

            // Проверяем, является ли отправитель администратором
            if (await adminPanel.isAdmin(userId)) {
                console.log(`📎 Admin uploaded file: ${fileName}`);
                
                // Обрабатываем файл
                await adminPanel.handleAdminFileUpload(chatId, userId, fileId, fileName, ctx);
                return new Response('OK', { status: 200 });
            } else {
                // Не админ пытается загрузить файл — игнорируем
                console.log(`⛔ Non-admin attempted to upload file: ${userId}`);
                return new Response('OK', { status: 200 });
            }
        }
        
        // Проверяем блокировку
        if (update.message) {
            const userId = update.message.from.id;
            const chatId = update.message.chat.id;
            
            if (await adminPanel.isBlocked(userId) || await adminPanel.isBlocked(chatId)) {
                console.log(`🚫 Blocked user/chat attempted access: ${userId}/${chatId}`);
                return new Response('OK', { status: 200 });
            }
        }

        // Обрабатываем callback queries (включая админские)
        if (update.callback_query) {
            const data = update.callback_query.data;
            
            // Проверяем админские callback'и
            if (
                data.startsWith('admin_broadcast_') ||
                data.startsWith('admin_announce_') ||
                data === 'admin_test_broadcast' ||
                data === 'admin_broadcast_cancel'
            ) {
                const userId = update.callback_query.from.id;
                const chatId = update.callback_query.message.chat.id;
                const messageId = update.callback_query.message.message_id;
                
                if (await adminPanel.isAdmin(userId)) {
                    if (data.startsWith('admin_announce_')) {
                        await adminPanel.handleAnnouncementCallback(
                            chatId,
                            messageId,
                            data,
                            userId,
                            ctx,
                            new URL(request.url).origin
                        );
                    } else {
                        await adminPanel.handleBroadcastCallback(chatId, messageId, data, userId, ctx);
                    }
                    return new Response('OK', { status: 200 });
                }
            }
        }

        // Обрабатываем сообщения
        if (update.message) {
            const chatId = update.message.chat.id;
            const userId = update.message.from.id;
            const userName = update.message.from.first_name;
            const chatType = update.message.chat.type;
            const text = update.message.text || '';
            
            // Проверяем лимит только для команд бота
            const limitCheck = rateLimiter.check(chatId, userId, text, chatType);
            
            if (!limitCheck.allowed) {
                console.log(`Rate limit exceeded for user ${userId} in chat ${chatType} ${chatId}: ${limitCheck.count || 0} bot commands`);
                
                if (limitCheck.shouldWarn && chatType === 'private' && limitCheck.message) {
                    try {
                        await handlers.sendMessage(chatId, limitCheck.message);
                    } catch (e) {
                        console.error('Failed to send rate limit message:', e);
                    }
                }
                
                return new Response('OK', { status: 200 });
            }
            
            // Команды которые обрабатываются всегда (даже если не бот команда)
            if (text.startsWith('/start')) {
                await handlers.handleStart(chatId, userId, userName, chatType);
            } else if (text.startsWith('/help')) {
                await handlers.handleHelp(chatId, chatType);
            } else if (text.startsWith('/settings')) {
                await handlers.handleSettings(chatId, userId, chatType);
            } else if (text.startsWith('/setup')) {
                if (chatType === 'private') {
                    await handlers.handleSettings(chatId, userId, chatType);
                } else {
                    await handlers.handleGroupSetup(chatId, userId, chatType);
                }
            } else {
                // Остальные сообщения - только если это команда бота
                if (rateLimiter.isBotCommand(text, chatType)) {
                    await handlers.handleTextMessage(chatId, userId, text, chatType);
                } else {
                    if (chatType !== 'private') {
                        return new Response('OK', { status: 200 });
                    }
                }
            }
        }

        if (update.callback_query) {
            const chatId = update.callback_query.message.chat.id;
            const messageId = update.callback_query.message.message_id;
            const data = update.callback_query.data;
            const userId = update.callback_query.from.id;
            const chatType = update.callback_query.message.chat.type;
            const callbackQueryId = update.callback_query.id;

            // Для callback-запросов проверяем как команду бота
            const limitCheck = rateLimiter.check(chatId, userId, 'callback_query', chatType);
            if (!limitCheck.allowed && chatType === 'private' && limitCheck.shouldWarn && limitCheck.message) {
                try {
                    await handlers.sendMessage(chatId, limitCheck.message);
                } catch (e) {
                    console.error('Failed to send rate limit message for callback:', e);
                }
                return new Response('OK', { status: 200 });
            } else if (!limitCheck.allowed) {
                return new Response('OK', { status: 200 });
            }
            
            await handlers.handleCallbackQuery(chatId, messageId, data, userId, chatType, callbackQueryId);
        }

        return new Response('OK', { status: 200 });
    } catch (error) {
        console.error('💥 Error handling Telegram update:', error);
        return new Response('Error', { status: 500 });
    }
}

/**
 * Внутренний эндпоинт для продолжения рассылки объявлений по частям.
 * Авторизация — случайный секрет конкретной задачи из ADMIN_STORAGE.
 */
async function handleAnnouncementContinuation(request, env, ctx) {
    try {
        let body;
        try {
            body = await request.json();
        } catch (error) {
            return new Response('Bad Request', { status: 400 });
        }

        const jobId = typeof body?.jobId === 'string' ? body.jobId : '';
        const secret = typeof body?.secret === 'string' ? body.secret : '';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobId) || !/^[A-Za-z0-9_-]{16,128}$/.test(secret)) {
            return new Response('Forbidden', { status: 403 });
        }
        const expectedOffset = Number.isInteger(body?.expectedOffset) && body.expectedOffset >= 0
            ? body.expectedOffset
            : undefined;

        const adminPanel = new AdminPanel(
            env,
            new UserStorage(env),
            new GroupStorage(env),
            new ScheduleStorage(env)
        );

        const result = await adminPanel.continueAnnouncementJob(jobId, secret, {
            ctx,
            origin: new URL(request.url).origin,
            expectedOffset
        });

        if (result?.status === 404) {
            return new Response('Not Found', { status: 404 });
        }
        if (result?.status === 403) {
            return new Response('Forbidden', { status: 403 });
        }
        return new Response('OK', { status: 200 });
    } catch (error) {
        console.error('💥 Error handling announcement continuation:', error);
        return new Response('Error', { status: 500 });
    }
}

/**
 * Внутренний эндпоинт для продолжения очереди уведомлений о расписании.
 * Авторизация — случайный секрет конкретной задачи из ADMIN_STORAGE.
 */
async function handleScheduleBroadcastContinuation(request, env, ctx) {
    try {
        let body;
        try {
            body = await request.json();
        } catch (error) {
            return new Response('Bad Request', { status: 400 });
        }

        const jobId = typeof body?.jobId === 'string' ? body.jobId : '';
        const secret = typeof body?.secret === 'string' ? body.secret : '';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobId) || !/^[A-Za-z0-9_-]{16,128}$/.test(secret)) {
            return new Response('Forbidden', { status: 403 });
        }
        const expectedOffset = Number.isInteger(body?.expectedOffset) && body.expectedOffset >= 0
            ? body.expectedOffset
            : undefined;

        const result = await continueScheduleBroadcastJob(env, jobId, secret, {
            ctx,
            origin: new URL(request.url).origin,
            expectedOffset
        });

        if (result?.status === 404) {
            return new Response('Not Found', { status: 404 });
        }
        if (result?.status === 403) {
            return new Response('Forbidden', { status: 403 });
        }
        return new Response('OK', { status: 200 });
    } catch (error) {
        console.error('💥 Error handling schedule broadcast continuation:', error);
        return new Response('Error', { status: 500 });
    }
}

async function checkForUpdates(env) {
    try {
        console.log('🔍 Checking for updates...');
        
        if (!env.VK_TOKEN || !env.VK_GROUP_ID) {
            console.error('❌ VK_TOKEN or VK_GROUP_ID not set');
            return;
        }

        const vk = new VKClient(env.VK_TOKEN);
        const scheduleStorage = new ScheduleStorage(env);
        
        let files;
        try {
            // Ограничиваем количество попыток скачивания
            console.log('⚠️ Starting limited download session...');
            files = await vk.findScheduleFiles(env.VK_GROUP_ID);
            console.log(`✅ Found ${files.length} schedule files`);
        } catch (error) {
            console.error('❌ Error getting files from VK:', error);
            return;
        }

        // Если файлов слишком много, ограничиваем обработку
        if (files.length > 5) {
            console.log(`⚠️ Too many files (${files.length}), processing only first 5`);
            files = files.slice(0, 5);
        }

        // Получаем все расписания из хранилища
        const allSchedules = await scheduleStorage.getAllSchedules();
        
        // Определяем, есть ли уже расписание на следующую неделю
        let hasNextWeekSchedule = false;
        for (const schedule of allSchedules) {
            const scheduleType = getScheduleType(schedule.fileName);
            if (scheduleType === 'next') {
                hasNextWeekSchedule = true;
                break;
            }
        }

        let newFilesCount = 0;
        let updatedFilesCount = 0;

        for (const file of files) {
            try {
                // Проверяем, нужно ли скачивать этот файл
                if (!shouldDownloadFile(file.fileName, hasNextWeekSchedule)) {
                    console.log(`Пропускаем файл: ${file.fileName}`);
                    continue;
                }
                
                const hasCompleteData = await scheduleStorage.hasCompleteSchedule(file.fileName);
                const existingCommentDate = await scheduleStorage.getCommentDate(file.fileName);
                const newCommentDate = new Date(file.commentDate);
                
                let isUpdated = false;
                
                if (!hasCompleteData) {
                    // Файл неполный - это новое расписание
                    console.log(`🔄 New file found: ${file.fileName}`);
                } else if (existingCommentDate && newCommentDate > existingCommentDate) {
                    // Файл обновлен
                    console.log(`🔄 File updated: ${file.fileName}`);
                    isUpdated = true;
                } else {
                    console.log(`📁 File already exists and not updated: ${file.fileName}`);
                    continue;
                }
                
                // Очищаем старый кэш
                await scheduleStorage.pdfCache.deletePDF(file.fileName);
                
                const metadata = {
                    fileName: file.fileName,
                    commentId: file.commentId,
                    commentDate: file.commentDate,
                    date: file.date.toISOString(),
                    size: file.size,
                    url: file.url,
                    downloaded_at: new Date().toISOString()
                };
                
                const pdfConverter = new PDFConverter(env.ZAMZAR_API_KEY);
                
                const saved = await scheduleStorage.saveSchedule(
                    file.fileName, 
                    file.fileBuffer, 
                    metadata,
                    pdfConverter
                );
                
                if (saved) {
                    // Проверяем, нужно ли уведомлять о этом файле
                    const shouldNotify = shouldNotifyForFile(file.fileName, isUpdated);
                    
                    if (shouldNotify) {
                        console.log(`🔄 Broadcasting: ${file.fileName} (${isUpdated ? 'update' : 'new'})`);
                        await broadcastNewSchedule(env, file, isUpdated);
                    } else {
                        console.log(`Не уведомляем о файле: ${file.fileName}, isUpdated: ${isUpdated}`);
                    }
                }
                
                // Задержка между обработкой файлов
                await new Promise(resolve => setTimeout(resolve, 5000));
                
            } catch (fileError) {
                console.error(`❌ Error processing file ${file.fileName}:`, fileError);
            }
        }

        console.log(`✅ Check completed. New files: ${newFilesCount}, Updated files: ${updatedFilesCount}`);
        
    } catch (error) {
        console.error('❌ Error checking for updates:', error);
    }
}

async function cleanupOldCachedFiles(scheduleStorage, newFileName) {
    try {
        console.log(`🧹 Cleaning up old cached files before saving: ${newFileName}`);
        
        const allSchedules = await scheduleStorage.getAllSchedules();
        const newFileEducationType = parseEducationType(newFileName);
        
        if (!newFileEducationType) {
            console.log('Cannot determine education type for new file, skipping cleanup');
            return;
        }
        
        const oldFilesSameType = allSchedules.filter(schedule => 
            parseEducationType(schedule.fileName) === newFileEducationType
        );
        
        console.log(`Found ${oldFilesSameType.length} old files of same education type: ${newFileEducationType}`);
        
        for (const oldFile of oldFilesSameType) {
            try {
                console.log(`🗑️ Deleting old cached file: ${oldFile.fileName}`);
                
                await scheduleStorage.storage.delete(`file_${oldFile.fileName}`);
                await scheduleStorage.metadata.delete(oldFile.fileName);
                await scheduleStorage.pdfCache.deleteCachedPDFs(oldFile.fileName);
                
                console.log(`✅ Successfully deleted old file: ${oldFile.fileName}`);
            } catch (deleteError) {
                console.error(`Error deleting old file ${oldFile.fileName}:`, deleteError);
            }
        }
        
    } catch (error) {
        console.error('Error cleaning up old cached files:', error);
    }
}

async function startupTasks(env) {
    try {
        console.log('🚀 Выполняю стартовые задачи...');

        await registerBotCommands(env);
        
        const adminPanel = new AdminPanel(env, 
            new UserStorage(env), 
            new GroupStorage(env), 
            new ScheduleStorage(env)
        );
        
        // Проверяем, включен ли API конвертации
        const apiEnabled = await adminPanel.isPDFApiEnabled();
        
        if (apiEnabled) {
            console.log('✅ API конвертации включен, проверяю состояние PDF файлов...');
            
            const scheduleStorage = new ScheduleStorage(env);
            const schedules = await scheduleStorage.getAllSchedules();
            const minSize = 5 * 1024; // 5 KB
            
            let badPDFs = 0;
            let goodPDFs = 0;
            
            for (const schedule of schedules) {
                const pdfBuffer = await scheduleStorage.pdfCache.getPDF(schedule.fileName);
                if (pdfBuffer) {
                    if (pdfBuffer.byteLength < minSize) {
                        badPDFs++;
                        console.log(`⚠️ Найден плохой PDF: ${schedule.fileName} (${pdfBuffer.byteLength} байт)`);
                    } else {
                        goodPDFs++;
                        console.log(`✅ Хороший PDF: ${schedule.fileName} (${pdfBuffer.byteLength} байт)`);
                    }
                } else {
                    console.log(`📭 PDF отсутствует: ${schedule.fileName}`);
                }
            }
            
            if (badPDFs > 0 && env.ADMIN_ID) {
                // Отправляем уведомление админу
                const url = `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`;
                const body = {
                    chat_id: env.ADMIN_ID,
                    text: `⚠️ <b>Старт бота: обнаружены проблемы с PDF файлами!</b>\n\n` +
                          `Всего файлов: ${schedules.length}\n` +
                          `Хороших PDF (>5KB): ${goodPDFs}\n` +
                          `Плохих PDF (<5KB): ${badPDFs}\n` +
                          `API конвертации отключен. Для возобновления введите /admin api_continue`,
                    parse_mode: 'HTML'
                };
                
                try {
                    await fetch(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body)
                    });
                } catch (error) {
                    console.error('Ошибка отправки уведомления админу:', error);
                }
                
                // Отключаем API конвертации
                await adminPanel.setPDFApiEnabled(false);
            }
        }
        
        console.log('✅ Стартовые задачи завершены');
        
    } catch (error) {
        console.error('❌ Ошибка при выполнении стартовых задач:', error);
    }
}

async function cleanupOldSchedules(env) {
    try {
        const scheduleStorage = new ScheduleStorage(env);
        const { deletedSchedules, deletedMetadata } = await scheduleStorage.deleteOldSchedules();
        if (deletedSchedules > 0 || deletedMetadata > 0) {
            console.log(`🗑️ Deleted ${deletedSchedules} old schedule files and ${deletedMetadata} old metadata entries (older than 14 days)`);
        }
    } catch (error) {
        console.error('Error cleaning up old schedules:', error);
    }
}

async function resumeStaleAnnouncementJobs(env, ctx) {
    try {
        const adminPanel = new AdminPanel(
            env,
            new UserStorage(env),
            new GroupStorage(env),
            new ScheduleStorage(env)
        );
        return await adminPanel.resumeStaleAnnouncementJobs(ctx);
    } catch (error) {
        console.error('Error resuming stale announcement jobs:', error);
        return 0;
    }
}

function getScheduledUtcDate(event) {
    const scheduledTime = Number(event?.scheduledTime);
    if (!Number.isFinite(scheduledTime)) return null;
    const date = new Date(scheduledTime);
    return Number.isNaN(date.getTime()) ? null : date;
}

function isHourlyMaintenanceRun(event) {
    const date = getScheduledUtcDate(event);
    return !!date && date.getUTCMinutes() === 0;
}

function isDailyMaintenanceRun(event) {
    const date = getScheduledUtcDate(event);
    return !!date && date.getUTCHours() === 0 && date.getUTCMinutes() === 0;
}

async function handleScheduled(event, env, ctx) {
    console.log('⏰ Scheduled check triggered');

    // Ежеминутный cron занимается только досылкой очередей объявлений и уведомлений,
    // чтобы не запускать проверку расписаний каждую минуту.
    if (event?.cron === '* * * * *') {
        ctx.waitUntil((async () => {
            const resumedAnnouncements = await resumeStaleAnnouncementJobs(env, ctx);
            if (!resumedAnnouncements) {
                await resumeStaleScheduleBroadcastJobs(env, ctx);
            }
        })());
        return;
    }

    // Проверяем обновления каждые 10 минут
    ctx.waitUntil(checkForUpdates(env));
    
    // Удаляем файлы расписаний старше 14 дней раз в сутки (00:00 UTC),
    // чтобы не расходовать KV list-лимит на каждом 10-минутном запуске.
    if (isDailyMaintenanceRun(event)) {
        ctx.waitUntil(cleanupOldSchedules(env));
    }
    
    // Сбрасываем rate limit каждые 5 минут
    if (rateLimiter) {
        const resetResult = rateLimiter.resetAll();
        console.log(`🔄 Rate limit reset via cron. Cleared ${resetResult.counters} counters and ${resetResult.warned} warned users.`);
    }
    
    // Стартовые задачи запускаем раз в час (в начале часа), а не каждые 10 минут.
    if (isHourlyMaintenanceRun(event)) {
        ctx.waitUntil(startupTasks(env));
    }
}

export default {
    async fetch(request, env, ctx) {
        const path = new URL(request.url).pathname;
        // При первом запросе запускаем стартовые задачи (кроме внутренних continuation-запросов)
        if (!path.startsWith('/internal/') && !globalThis._startupComplete) {
            ctx.waitUntil(startupTasks(env));
            globalThis._startupComplete = true;
        }
        return handleRequest(request, env, ctx);
    },
    
    async scheduled(event, env, ctx) {
        return handleScheduled(event, env, ctx);
    }
};

export { broadcastNewSchedule };