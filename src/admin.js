import { broadcastNewSchedule } from './broadcast.js';
import { UserStorage, GroupStorage, ScheduleStorage } from './storage.js';
import { PDFConverter } from './pdf-converter.js';

const TEST_NOTIFICATION_CHAT_IDS = [-5066835521, -5505299289, 1390260381];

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

    async handleAdminCommand(chatId, userId, commandText, ctx = null) {
        if (!await this.isAdmin(userId)) {
            await this.sendMessage(chatId, '❌ У вас нет прав администратора.');
            return;
        }

        const parts = commandText.split(' ');
        const command = parts[1]?.toLowerCase();
        const args = parts.slice(2);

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