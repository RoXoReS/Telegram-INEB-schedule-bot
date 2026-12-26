import { parseEducationType, getWeekStart, getWeekEnd, isSunday, escapeHtml } from './utils.js';
import { fetchScheduleGroups, fetchScheduleScreenshots, getScheduleCacheVersion } from './screenshot.js';
import { sendTelegramPhotoAlbum } from './telegram-media.js';
import {
    SCHEDULE_PHOTO_CALLBACK_PREFIX,
    parseSchedulePhotoCallbackData
} from './schedule-photo-callback.js';
import { 
    getScheduleType, 
    extractDatesFromFileName, 
    calculateDateOverlap
} from './schedule-utils.js';

export class TelegramHandlers {
    constructor(env, userStorage, groupStorage, scheduleStorage, pdfConverter, rateLimiter, adminPanel = null) {
        this.env = env;
        this.userStorage = userStorage;
        this.groupStorage = groupStorage;
        this.scheduleStorage = scheduleStorage;
        this.pdfConverter = pdfConverter;
        this.rateLimiter = rateLimiter;
        this.adminPanel = adminPanel;
        this.botToken = env.BOT_TOKEN;
    }

    async ensureUserExists(userId, chatType = 'private') {
        try {
            if (chatType === 'private') {
                let entity = await this.userStorage.getUser(userId);
                if (!entity) {
                    entity = {
                        user_id: userId,
                        education_type: 'СПО',
                        auto_updates: true,
                        file_type: 'pdf',
                        experimental_screenshot: false,
                        selected_group: null,
                        created_at: new Date().toISOString(),
                        updated_at: new Date().toISOString()
                    };
                    await this.userStorage.saveUser(userId, entity);
                    console.log(`Created new user: ${userId}`);
                }
                return entity;
            } else {
                // Для групп не создаем пользователя
                return null;
            }
        } catch (error) {
            console.error('Error ensuring user exists:', error);
            return null;
        }
    }

    async ensureGroupExists(groupId) {
        try {
            let entity = await this.groupStorage.getGroup(groupId);
            if (!entity) {
                entity = {
                    group_id: groupId,
                    education_type: 'СПО',
                    auto_updates: true,
                    file_type: 'pdf',
                    experimental_screenshot: false,
                    selected_group: null,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                };
                await this.groupStorage.saveGroup(groupId, entity);
                console.log(`Created new group: ${groupId}`);
            }
            return entity;
        } catch (error) {
            console.error('Error ensuring group exists:', error);
            return null;
        }
    }

    async handleStart(chatId, userId, userName, chatType) {
        try {
            if (chatType === 'private') {
                await this.ensureUserExists(userId, chatType);
                
                const welcomeText = `👋 Привет, ${userName}!\n\n🤖 Я бот для получения расписаний из "ВК".\n\n📅 Я автоматически проверяю обновления и присылаю новые расписания.\n\n🎓 Выбери тип образования в настройках.`;

                await this.sendMessage(chatId, welcomeText, this.createPrivateMainMenuKeyboard());
            } else {
                // В группах сразу показываем настройки
                await this.showGroupSetup(chatId, userId);
            }
            
        } catch (error) {
            console.error('Error handling start:', error);
            await this.sendMessage(chatId, '❌ Произошла ошибка. Попробуйте позже.');
        }
    }

    async handleHelp(chatId, chatType) {
        const helpText = `
<b>📖 Помощь по боту</b>

<b>Основные команды:</b>
• <b>Текущая неделя</b> - расписание на текущую неделю
• <b>Следующая неделя</b> - расписание на следующую неделю
• <b>Настройки</b> - настройки бота${chatType !== 'private' ? '\n• <b>/setup</b> - настройка бота для группы' : ''}

<b>Настройки:</b>
• <b>Тип образования</b> - СПО или ВО
• <b>Автообновления</b> - автоматическая отправка новых расписаний

<b>Автоматизация:</b>
Расписания автоматически подгружаются с "ВК" каждые 10 минут.

        `.trim();

        if (chatType === 'private') {
            await this.sendMessage(chatId, helpText, this.createPrivateMainMenuKeyboard());
        } else {
            await this.sendMessage(chatId, helpText);
        }
    }

    async handleSettings(chatId, userId, chatType) {
        try {
            if (chatType === 'private') {
                const entity = await this.ensureUserExists(userId, chatType);
                if (!entity) {
                    await this.sendMessage(chatId, '❌ Ошибка загрузки настроек.');
                    return;
                }

                const settingsText = `
<b>⚙️ Настройки</b>

<b>Текущие настройки:</b>
• 🎓 Тип образования: <b>${entity.education_type || 'Не установлен'}</b>
• 🔄 Автообновления: <b>${entity.auto_updates ? 'Включены' : 'Выключены'}</b>
• 🧪 Скриншот расписания: <b>${entity.experimental_screenshot ? 'Включен' : 'Выключен'}</b>
• 👥 Группа для скриншота: <b>${entity.selected_group || 'Не выбрана'}</b>

<i>Используйте кнопки ниже для изменения настроек.</i>
                `.trim();

                const keyboard = {
                    keyboard: [
                        ["🎓 Сменить тип образования", "🔄 Автообновления"],
                        ["📅 Текущая неделя", "📅 Следующая неделя"],
                        ["🧪 Экспериментальные", "🏠 Главное меню"]
                    ],
                    resize_keyboard: true
                };
                await this.sendMessage(chatId, settingsText, keyboard);
            } else {
                // В группах показываем инлайн настройки
                await this.showGroupSetup(chatId, userId);
            }
            
        } catch (error) {
            console.error('Error handling settings:', error);
            await this.sendMessage(chatId, '❌ Ошибка загрузки настроек.');
        }
    }

    async showGroupSetup(chatId, userId, messageId = null) {
        try {
            if (!await this.isGroupAdmin(chatId, userId)) {
                await this.sendMessage(chatId, '❌ Только администраторы группы могут настраивать бота.');
                return;
            }

            const entity = await this.ensureGroupExists(chatId);
            if (!entity) {
                await this.sendMessage(chatId, '❌ Ошибка загрузки настроек.');
                return;
            }

            const setupText = `
<b>⚙️ Настройка бота для группы</b>

<b>Текущие настройки:</b>
• 🎓 Тип образования: <b>${entity.education_type || 'Не установлен'}</b>
• 🔄 Автообновления: <b>${entity.auto_updates ? 'Включены' : 'Выключены'}</b>
• 🧪 Скриншот расписания: <b>${entity.experimental_screenshot ? 'Включен' : 'Выключен'}</b>
• 👥 Группа для скриншота: <b>${entity.selected_group || 'Не выбрана'}</b>

Выберите настройку для изменения:
            `.trim();

            const keyboard = {
                inline_keyboard: [
                    [
                        { 
                            text: `🎓 Тип образования: ${entity.education_type}`, 
                            callback_data: 'group_change_education' 
                        }
                    ],
                    [
                        { 
                            text: `🔄 Автообновления: ${entity.auto_updates ? 'ВКЛ' : 'ВЫКЛ'}`, 
                            callback_data: 'group_toggle_auto_updates' 
                        }
                    ],
                    [
                        {
                            text: '🧪 Экспериментальные функции',
                            callback_data: 'exp_menu'
                        }
                    ],
                    [
                        { text: '✅ Завершить настройку', callback_data: 'group_finish_setup' }
                    ]
                ]
            };

            if (messageId) {
                await this.editMessageText(chatId, messageId, setupText, keyboard);
            } else {
                await this.sendMessage(chatId, setupText, keyboard);
            }
            
        } catch (error) {
            console.error('Error showing group setup:', error);
            await this.sendMessage(chatId, '❌ Ошибка настройки группы.');
        }
    }

    async handleGroupSetup(chatId, userId, chatType) {
        try {
            if (chatType === 'private') {
                await this.sendMessage(chatId, '❌ Эта команда доступна только в групповых чатах.');
                return;
            }
            await this.showGroupSetup(chatId, userId);
            
        } catch (error) {
            console.error('Error handling group setup:', error);
            await this.sendMessage(chatId, '❌ Ошибка настройки группы.');
        }
    }

    async loadSettingsEntity(chatId, userId, chatType) {
        if (chatType === 'private') {
            return (await this.userStorage.getUser(userId)) || (await this.ensureUserExists(userId, chatType));
        }
        return (await this.groupStorage.getGroup(chatId)) || (await this.ensureGroupExists(chatId));
    }

    async saveSettingsEntity(chatId, userId, chatType, entity) {
        entity.updated_at = new Date().toISOString();
        if (chatType === 'private') {
            return await this.userStorage.saveUser(userId, entity);
        }
        return await this.groupStorage.saveGroup(chatId, entity);
    }

    async showExperimentalMenu(chatId, userId, chatType, messageId = null) {
        try {
            const entity = await this.loadSettingsEntity(chatId, userId, chatType);
            const enabled = entity?.experimental_screenshot === true;
            const selectedGroup = entity?.selected_group || null;

            const text = `<b>🧪 Экспериментальные функции</b>\n\n` +
                `• 📸 Скриншот расписания: <b>${enabled ? 'Включен' : 'Выключен'}</b>\n` +
                `• 👥 Группа для скриншота: <b>${escapeHtml(selectedGroup || 'Не выбрана')}</b>\n\n` +
                `<i>Если скриншот не получится, бот пришлёт расписание обычным файлом.</i>`;

            const keyboard = {
                inline_keyboard: [
                    [
                        {
                            text: `📸 Скриншот расписания: ${enabled ? 'ВКЛ' : 'ВЫКЛ'}`,
                            callback_data: 'exp_toggle_screenshot'
                        }
                    ],
                    [
                        {
                            text: `👥 Выбрать группу${selectedGroup ? `: ${selectedGroup}` : ''}`,
                            callback_data: 'exp_groups_0'
                        }
                    ],
                    [
                        {
                            text: '⬅️ Назад',
                            callback_data: chatType === 'private' ? 'settings' : 'group_exp_back'
                        }
                    ]
                ]
            };

            if (messageId) {
                await this.editMessageText(chatId, messageId, text, keyboard);
            } else {
                await this.sendMessage(chatId, text, keyboard);
            }
        } catch (error) {
            console.error('Error showing experimental menu:', error);
            await this.editOrSendMessage(chatId, messageId, '❌ Ошибка загрузки экспериментальных настроек.');
        }
    }

    async showExperimentalGroupSelection(chatId, userId, chatType, messageId = null, page = 0, prompt = null) {
        try {
            const entity = await this.loadSettingsEntity(chatId, userId, chatType);
            const educationType = entity?.education_type || 'СПО';
            const groups = await fetchScheduleGroups(this.env, educationType, 'current');

            if (!groups || groups.length === 0) {
                const text = '❌ Не удалось получить список групп. Попробуйте позже.';
                const keyboard = {
                    inline_keyboard: [[{ text: '⬅️ Назад', callback_data: 'exp_menu' }]]
                };
                if (messageId) {
                    await this.editMessageText(chatId, messageId, text, keyboard);
                } else {
                    await this.sendMessage(chatId, text, keyboard);
                }
                return;
            }

            const pageSize = 10;
            const totalPages = Math.max(1, Math.ceil(groups.length / pageSize));
            const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
            const start = safePage * pageSize;
            const pageGroups = groups.slice(start, start + pageSize);
            const rows = [];

            for (let i = 0; i < pageGroups.length; i += 2) {
                const row = [];
                for (let j = i; j < Math.min(i + 2, pageGroups.length); j++) {
                    const index = start + j;
                    const name = pageGroups[j];
                    const isSelected = entity?.selected_group &&
                        name.trim().toLowerCase() === entity.selected_group.trim().toLowerCase();
                    row.push({
                        text: `${isSelected ? '✅ ' : ''}${name}`,
                        callback_data: `exp_pick_group_${index}`
                    });
                }
                rows.push(row);
            }

            if (totalPages > 1) {
                const navRow = [];
                if (safePage > 0) {
                    navRow.push({ text: '⬅️ Назад', callback_data: `exp_groups_${safePage - 1}` });
                }
                if (safePage < totalPages - 1) {
                    navRow.push({ text: 'Вперёд ➡️', callback_data: `exp_groups_${safePage + 1}` });
                }
                if (navRow.length > 0) rows.push(navRow);
            }

            rows.push([{ text: '⬅️ Назад', callback_data: 'exp_menu' }]);

            const text = prompt || `<b>👥 Выбор группы</b>\n\n` +
                `Тип образования: <b>${escapeHtml(educationType)}</b>\n` +
                `Выберите группу для скриншота:`;

            const keyboard = { inline_keyboard: rows };
            if (messageId) {
                await this.editMessageText(chatId, messageId, text, keyboard);
            } else {
                await this.sendMessage(chatId, text, keyboard);
            }
        } catch (error) {
            console.error('Error showing experimental groups:', error);
            await this.editOrSendMessage(chatId, messageId, '❌ Ошибка получения списка групп.');
        }
    }

    async toggleExperimentalScreenshot(chatId, userId, chatType, messageId) {
        try {
            const entity = await this.loadSettingsEntity(chatId, userId, chatType);
            if (!entity) {
                await this.editOrSendMessage(chatId, messageId, '❌ Ошибка загрузки настроек.');
                return;
            }

            entity.experimental_screenshot = entity.experimental_screenshot !== true;
            await this.saveSettingsEntity(chatId, userId, chatType, entity);

            if (entity.experimental_screenshot && !entity.selected_group) {
                await this.showExperimentalGroupSelection(
                    chatId,
                    userId,
                    chatType,
                    messageId,
                    0,
                    '📸 <b>Скриншот расписания включён!</b>\n\nВыберите группу для скриншота:'
                );
                return;
            }

            await this.showExperimentalMenu(chatId, userId, chatType, messageId);
        } catch (error) {
            console.error('Error toggling experimental screenshot:', error);
            await this.editOrSendMessage(chatId, messageId, '❌ Ошибка изменения настройки.');
        }
    }

    async selectExperimentalGroup(chatId, userId, chatType, messageId, index) {
        try {
            const entity = await this.loadSettingsEntity(chatId, userId, chatType);
            if (!entity) {
                await this.editOrSendMessage(chatId, messageId, '❌ Ошибка загрузки настроек.');
                return;
            }

            const educationType = entity.education_type || 'СПО';
            const groups = await fetchScheduleGroups(this.env, educationType, 'current');
            if (!groups || !Number.isInteger(index) || index < 0 || index >= groups.length) {
                await this.showExperimentalGroupSelection(chatId, userId, chatType, messageId, 0);
                return;
            }

            entity.selected_group = groups[index];
            await this.saveSettingsEntity(chatId, userId, chatType, entity);
            await this.showExperimentalMenu(chatId, userId, chatType, messageId);
        } catch (error) {
            console.error('Error selecting experimental group:', error);
            await this.editOrSendMessage(chatId, messageId, '❌ Ошибка сохранения группы.');
        }
    }

    async handleTextMessage(chatId, userId, text, chatType) {
        try {
            const lowerText = text.toLowerCase();

            // Обработка команд для групповых чатов
            if (chatType !== 'private') {
                if (lowerText.includes('расписание')) {
                    await this.handleGroupScheduleRequest(chatId, userId, lowerText);
                    return;
                } else if (lowerText === '/setup' || lowerText === '/start') {
                    await this.showGroupSetup(chatId, userId);
                    return;
                } else if (lowerText.includes('помощь') || lowerText === '/help') {
                    await this.handleHelp(chatId, chatType);
                    return;
                }
            }

            // Обработка команд для приватных чатов (с keyboard кнопками)
            if (chatType === 'private') {
                const entity = await this.ensureUserExists(userId, chatType);
                if (!entity) {
                    await this.sendMessage(chatId, '❌ Ошибка обработки сообщения.');
                    return;
                }

                if (text === '/start') {
                    await this.handleStart(chatId, userId, 'Пользователь', chatType);
                } else if (text.includes('/help') || lowerText.includes('помощь')) {
                    await this.handleHelp(chatId, chatType);
                } else if (text.includes('/settings') || text.startsWith('/setup') || lowerText.includes('настройк')) {
                    await this.handleSettings(chatId, userId, chatType);
                } else if (text === '📅 Текущая неделя') {
                    await this.sendCurrentWeekSchedule(chatId, entity, chatType);
                } else if (text === '📅 Следующая неделя') {
                    await this.sendNextWeekSchedule(chatId, entity, chatType);
                } else if (text === '🧪 Экспериментальные') {
                    await this.showExperimentalMenu(chatId, userId, chatType);
                } else if (text === '⚙️ Настройки') {
                    await this.handleSettings(chatId, userId, chatType);
                } else if (text === '🎓 Сменить тип образования') {
                    await this.changeEducationType(chatId, userId, entity);
                } else if (text === '🔄 Автообновления') {
                    await this.toggleAutoUpdates(chatId, userId, entity);
                } else if (text === 'ℹ️ Помощь') {
                    await this.handleHelp(chatId, chatType);
                } else if (text === '🏠 Главное меню') {
                    await this.showMainMenu(chatId);
                } else {
                    await this.showMainMenu(chatId, '🤔 Не понимаю команду. Используйте кнопки меню:');
                }
            } else {
                // В группах на неизвестные команды показываем справку
                if (text.startsWith('/')) {
                    await this.sendMessage(chatId, 
                        '🤖 Доступные команды в группе:\n\n' +
                        '• "расписание" - расписание на текущую неделю (в воскресенье — выбор недели)\n' +
                        '• "расписание некст" - расписание на следующую неделю\n' +
                        '• "/setup" - настройки бота\n' +
                        '• "/help" - помощь'
                    );
                }
            }
            
        } catch (error) {
            console.error('Error handling text message:', error);
            await this.sendMessage(chatId, '❌ Произошла ошибка. Попробуйте позже.');
        }
    }

    async handleGroupScheduleRequest(chatId, userId, text) {
        try {
            const groupSettings = await this.groupStorage.getGroup(chatId);
            
            // Если группа не настроена, предлагаем настройку
            if (!groupSettings) {
                await this.sendMessage(chatId, 
                    '🤖 <b>Бот не настроен для этой группы</b>\n\n' +
                    'Для использования бота необходимо сначала его настроить. ' +
                    'Настройка доступна только администраторам группы.\n\n' +
                    'Нажмите кнопку ниже чтобы начать настройку:',
                    {
                        inline_keyboard: [
                            [{ text: '⚙️ Настроить бота', callback_data: 'group_initial_setup' }]
                        ]
                    }
                );
                return;
            }

            const wantsNext = text.includes('некст') || text.includes('след') || text.includes('next');
            const wantsCurrent = text.includes('текущ');

            // В воскресенье по общей команде "расписание" уточняем неделю кнопками,
            // потому что текущая неделя уже заканчивается и легко перепутать.
            if (isSunday() && !wantsNext && !wantsCurrent) {
                await this.sendMessage(
                    chatId,
                    '📅 <b>Какое расписание отправить?</b>\n\n' +
                    'Сегодня воскресенье — выберите неделю:',
                    {
                        inline_keyboard: [
                            [{ text: '📅 Расписание на текущую неделю', callback_data: 'group_sched_current' }],
                            [{ text: '📅 Расписание на следующую неделю', callback_data: 'group_sched_next' }]
                        ]
                    }
                );
                return;
            }

            const weekOffset = wantsNext ? 1 : 0;
            await this.sendGroupSchedule(chatId, groupSettings, weekOffset);
            
        } catch (error) {
            console.error('Error handling group schedule request:', error);
            await this.sendMessage(chatId, '❌ Ошибка при получении расписания.');
        }
    }

    async showMainMenu(chatId, text = '🏠 Главное меню:') {
        const keyboard = {
            keyboard: [
                ["📅 Текущая неделя", "📅 Следующая неделя"],
                ["⚙️ Настройки", "ℹ️ Помощь"]
            ],
            resize_keyboard: true
        };

        await this.sendMessage(chatId, text, keyboard);
    }


    async sendCurrentWeekSchedule(chatId, entity, chatType, statusMessageId = null) {
        let statusId = statusMessageId;
        try {
            if (!statusId) {
                const statusMessage = await this.sendMessage(chatId, '📅 Ищу расписание на текущую неделю...');
                statusId = statusMessage?.result?.message_id ?? null;
            }
            
            const schedules = await this.scheduleStorage.getAllSchedules();
            const educationType = entity.education_type || 'СПО';
            
            const currentSchedule = this.findScheduleForCurrentWeek(schedules, educationType);
            
            if (currentSchedule) {
                const periodInfo = this.getSchedulePeriodInfo(currentSchedule.fileName);
                const caption = this.buildScheduleCaption(periodInfo, 'текущая');
                const screenshotSent = await this.trySendScheduleScreenshot(chatId, entity, 'current', caption, statusId, currentSchedule);
                if (!screenshotSent) {
                    await this.sendScheduleAsPDF(chatId, currentSchedule.fileName, caption, statusId);
                }
            } else {
                await this.editOrSendMessage(chatId, statusId, `❌ Не найдено расписание на текущую неделю для ${educationType}.`);
            }
            
        } catch (error) {
            console.error('Error sending current week schedule:', error);
            await this.editOrSendMessage(chatId, statusId, '❌ Ошибка при получении расписания.');
        }
    }

    async sendNextWeekSchedule(chatId, entity, chatType, statusMessageId = null) {
        let statusId = statusMessageId;
        try {
            if (!statusId) {
                const statusMessage = await this.sendMessage(chatId, '📅 Ищу расписание на следующую неделю...');
                statusId = statusMessage?.result?.message_id ?? null;
            }
            
            const schedules = await this.scheduleStorage.getAllSchedules();
            const educationType = entity.education_type || 'СПО';
            
            const nextSchedule = this.findScheduleForNextWeek(schedules, educationType);
            
            if (nextSchedule) {
                const periodInfo = this.getSchedulePeriodInfo(nextSchedule.fileName);
                const caption = this.buildScheduleCaption(periodInfo, 'следующая');
                const screenshotSent = await this.trySendScheduleScreenshot(chatId, entity, 'next', caption, statusId, nextSchedule);
                if (!screenshotSent) {
                    await this.sendScheduleAsPDF(chatId, nextSchedule.fileName, caption, statusId);
                }
            } else {
                await this.editOrSendMessage(chatId, statusId, `❌ Не найдено расписание на следующую неделю для ${educationType}.`);
            }
            
        } catch (error) {
            console.error('Error sending next week schedule:', error);
            await this.editOrSendMessage(chatId, statusId, '❌ Ошибка при получении расписания.');
        }
    }

    async sendGroupSchedule(chatId, groupSettings, weekOffset, existingStatusMessageId = null) {
        let statusMessageId = existingStatusMessageId;
        try {
            if (!statusMessageId) {
                const statusMessage = await this.sendMessage(chatId, '📅 Ищу расписание...');
                statusMessageId = statusMessage?.result?.message_id ?? null;
            }
            
            const schedules = await this.scheduleStorage.getAllSchedules();
            const educationType = groupSettings.education_type || 'СПО';
            
            const schedule = weekOffset === 0 
                ? this.findScheduleForCurrentWeek(schedules, educationType)
                : this.findScheduleForNextWeek(schedules, educationType);
            
            const week = weekOffset === 0 ? 'current' : 'next';
            if (schedule) {
                const periodInfo = this.getSchedulePeriodInfo(schedule.fileName);
                const weekText = weekOffset === 0 ? 'текущая' : 'следующая';
                const caption = this.buildScheduleCaption(periodInfo, weekText);
                const screenshotSent = await this.trySendScheduleScreenshot(chatId, groupSettings, week, caption, statusMessageId, schedule);
                if (!screenshotSent) {
                    await this.sendScheduleAsPDF(chatId, schedule.fileName, caption, statusMessageId);
                }
            } else {
                const weekText = weekOffset === 0 ? 'текущую' : 'следующую';
                await this.editOrSendMessage(chatId, statusMessageId, `❌ Не найдено расписание на ${weekText} неделю для ${educationType}.`);
            }
            
        } catch (error) {
            console.error('Error sending group schedule:', error);
            await this.editOrSendMessage(chatId, statusMessageId, '❌ Ошибка при получении расписания.');
        }
    }

    buildScheduleCaption(periodInfo, weekText) {
        return `🗓️ <b>${escapeHtml(periodInfo)}</b>\n` +
            `📅 Неделя ${escapeHtml(weekText)}`;
    }

    async sendScheduleScreenshotImages(chatId, screenshots, { week, group = null, caption = '' }) {
        if (
            !Array.isArray(screenshots) ||
            screenshots.length === 0 ||
            screenshots.some(image => !image?.buffer || image.buffer.byteLength < 1000)
        ) {
            console.warn('⚠️ Experimental screenshot failed: incomplete image set, falling back to document');
            return false;
        }

        const totalParts = screenshots.length;
        const groupCaption = group
            ? `\n👥 Группа: <b>${escapeHtml(group)}</b>`
            : '';

        if (totalParts === 1) {
            const image = screenshots[0];
            const extension = image.extension || 'png';
            const success = await this.sendPhoto(
                chatId,
                image.buffer,
                `schedule_${week}.${extension}`,
                `${caption}${groupCaption}`,
                image.contentType || (extension === 'jpg' ? 'image/jpeg' : 'image/png')
            );
            if (!success) {
                console.warn('⚠️ Experimental screenshot sendPhoto failed, falling back to document');
                return false;
            }
        } else {
            const photos = screenshots.map((image, index) => {
                const partNumber = index + 1;
                const extension = image.extension || 'png';
                return {
                    buffer: image.buffer,
                    contentType: image.contentType || (extension === 'jpg' ? 'image/jpeg' : 'image/png'),
                    fileName: `schedule_${week}_part${partNumber}.${extension}`,
                    caption: partNumber === 1 ? `${caption}${groupCaption}` : ''
                };
            });
            const success = await this.sendPhotoAlbum(chatId, photos);
            if (!success) {
                console.warn('⚠️ Experimental screenshot sendMediaGroup failed, falling back to document');
                return false;
            }
        }

        console.log(`✅ Experimental screenshot sent to ${chatId} (${week}, ${totalParts} part(s), group: ${group || 'default'})`);
        return true;
    }

    async fetchAndSendScheduleScreenshots(chatId, { educationType, week, group = null, scheduleVersion = null, caption = '', statusMessageId = null }) {
        try {
            const screenshots = await fetchScheduleScreenshots(this.env, {
                educationType,
                week,
                group,
                scheduleVersion
            });

            const sent = await this.sendScheduleScreenshotImages(chatId, screenshots, { week, group, caption });
            if (!sent) {
                return false;
            }

            if (statusMessageId) {
                await this.deleteMessage(chatId, statusMessageId);
            }
            return true;
        } catch (error) {
            console.error('💥 Experimental screenshot error, falling back to document:', error);
            return false;
        }
    }

    async trySendScheduleScreenshot(chatId, entity, week, caption, statusMessageId = null, schedule = null) {
        if (!entity || entity.experimental_screenshot !== true) {
            return false;
        }

        try {
            const scheduleVersion = schedule ? getScheduleCacheVersion(schedule) : null;
            return await this.fetchAndSendScheduleScreenshots(chatId, {
                educationType: entity.education_type || 'СПО',
                week,
                group: entity.selected_group || null,
                scheduleVersion,
                caption,
                statusMessageId
            });
        } catch (error) {
            console.error('💥 Experimental screenshot error, falling back to document:', error);
            return false;
        }
    }

    async sendPhoto(chatId, photoBuffer, fileName, caption = '', mimeType = 'image/png') {
        const url = `https://api.telegram.org/bot${this.botToken}/sendPhoto`;

        try {
            if (!photoBuffer || photoBuffer.byteLength === 0) {
                throw new Error('Photo buffer is empty');
            }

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

            if (!response.ok) {
                const errorText = await response.text();
                console.error('❌ Telegram Photo API error:', errorText);
                return false;
            }

            return true;
        } catch (error) {
            console.error('💥 Error sending photo:', error);
            return false;
        }
    }

    async sendPhotoAlbum(chatId, photos) {
        return sendTelegramPhotoAlbum(this.botToken, chatId, photos);
    }

    async sendScheduleAsPDF(chatId, scheduleFileName, caption = '', statusMessageId = null) {
        try {
            const adminPanel = this.adminPanel;
            let usePDF = true;
            
            // Проверяем, включен ли API конвертации
            if (adminPanel) {
                const apiEnabled = await adminPanel.isPDFApiEnabled();
                if (!apiEnabled) {
                    console.log(`📤 API отключен, отправляю Excel: ${scheduleFileName}`);
                    usePDF = false;
                }
            }
            
            if (usePDF) {
                console.log(`📤 Sending schedule as PDF: ${scheduleFileName}`);
                
                // Сначала проверяем кэш PDF
                let pdfBuffer = await this.scheduleStorage.pdfCache.getPDF(scheduleFileName);
                let fromCache = true;
                
                // Если нет в кэше, пытаемся конвертировать
                if (!pdfBuffer) {
                    console.log(`🔄 PDF не найден в кэше, конвертирую: ${scheduleFileName}`);
                    const scheduleData = await this.scheduleStorage.getSchedule(scheduleFileName);
                    if (scheduleData && scheduleData.file && this.pdfConverter) {
                        pdfBuffer = await this.pdfConverter.convertExcelToPDF(scheduleData.file, scheduleFileName);
                        fromCache = false;
                    }
                }
                
                if (pdfBuffer && pdfBuffer.byteLength > 100) {
                    // Проверяем размер PDF файла
                    const minSize = 5 * 1024; // 5 KB
                    
                    if (pdfBuffer.byteLength < minSize) {
                        console.log(`⚠️ PDF слишком маленький (${pdfBuffer.byteLength} байт < ${minSize} байт), вероятно API закончился`);
                        
                        // Удаляем плохой PDF из кэша если он оттуда
                        if (fromCache) {
                            await this.scheduleStorage.pdfCache.deletePDF(scheduleFileName);
                        }
                        
                        // Отправляем уведомление админу
                        if (this.env.ADMIN_ID) {
                            await this.sendMessage(
                                this.env.ADMIN_ID, 
                                `⚠️ <b>ВНИМАНИЕ: PDF слишком маленький!</b>\n\n` +
                                `Файл: ${scheduleFileName}\n` +
                                `Размер PDF: ${pdfBuffer.byteLength} байт (меньше 5KB)\n` +
                                `Бот переключен на отправку Excel файлов.\n\n` +
                                `Для возобновления конвертации введите /admin api_continue`
                            );
                        }
                        
                        // Отключаем API конвертации
                        if (adminPanel) {
                            await adminPanel.setPDFApiEnabled(false);
                        }
                        
                        // Переключаемся на отправку Excel
                        usePDF = false;
                    } else {
                        // PDF нормального размера
                        const pdfFileName = scheduleFileName.replace('.xlsx', '.pdf').replace('.xls', '.pdf');
                        console.log(`✅ PDF ready, size: ${pdfBuffer.byteLength} bytes, filename: ${pdfFileName}`);
                        
                        // Сохраняем в кэш если это новая конвертация
                        if (!fromCache) {
                            await this.scheduleStorage.pdfCache.savePDF(scheduleFileName, pdfBuffer);
                        }
                        
                        const success = await this.sendDocument(chatId, pdfBuffer, pdfFileName, caption);
                        if (success) {
                            console.log(`📨 PDF sent successfully: ${scheduleFileName}`);
                            if (statusMessageId) {
                                await this.deleteMessage(chatId, statusMessageId);
                            }
                            return true;
                        } else {
                            // Если отправка не удалась, переключаемся на Excel
                            usePDF = false;
                        }
                    }
                } else {
                    // Если PDF не получен, переключаемся на Excel
                    console.log(`🔄 Falling back to Excel for: ${scheduleFileName}`);
                    usePDF = false;
                }
            }
            
            // Отправляем Excel файл
            if (!usePDF) {
                const scheduleData = await this.scheduleStorage.getSchedule(scheduleFileName);
                if (scheduleData && scheduleData.file) {
                    const success = await this.sendDocument(chatId, scheduleData.file, scheduleFileName, caption);
                    if (success) {
                        if (statusMessageId) {
                            await this.deleteMessage(chatId, statusMessageId);
                        }
                        return true;
                    }
                }
            }
            
            await this.editOrSendMessage(chatId, statusMessageId, '❌ Не удалось получить расписание. Попробуйте позже.');
            return false;
            
        } catch (error) {
            console.error('💥 Error sending schedule as PDF:', error);
            
            try {
                const scheduleData = await this.scheduleStorage.getSchedule(scheduleFileName);
                if (scheduleData && scheduleData.file) {
                    const success = await this.sendDocument(chatId, scheduleData.file, scheduleFileName, caption);
                    if (success) {
                        if (statusMessageId) {
                            await this.deleteMessage(chatId, statusMessageId);
                        }
                        return true;
                    }
                }
            } catch (fallbackError) {
                console.error('💥 Fallback also failed:', fallbackError);
            }
            
            await this.editOrSendMessage(chatId, statusMessageId, '❌ Ошибка при отправке расписания.');
            return false;
        }
    }

    async changeEducationType(chatId, userId, entity) {
        try {
            // Меняем тип образования
            const newEducationType = entity.education_type === 'СПО' ? 'ВО' : 'СПО';
            entity.education_type = newEducationType;
            entity.selected_group = null;
            entity.updated_at = new Date().toISOString();
            
            await this.userStorage.saveUser(userId, entity);
            
            await this.sendMessage(chatId, 
                `✅ Тип образования изменен на: ${newEducationType}`,
                this.createPrivateMainMenuKeyboard()
            );
            
        } catch (error) {
            console.error('Error changing education type:', error);
            await this.sendMessage(chatId, '❌ Ошибка при изменении типа образования.');
        }
    }

    async toggleAutoUpdates(chatId, userId, entity) {
        try {
            // Меняем статус автообновлений
            entity.auto_updates = !entity.auto_updates;
            entity.updated_at = new Date().toISOString();
            
            await this.userStorage.saveUser(userId, entity);
            
            const statusText = entity.auto_updates ? 'включены' : 'выключены';
            await this.sendMessage(chatId, 
                `🔄 Автообновления ${statusText}`,
                this.createPrivateMainMenuKeyboard()
            );
            
        } catch (error) {
            console.error('Error toggling auto updates:', error);
            await this.sendMessage(chatId, '❌ Ошибка при изменении настроек автообновлений.');
        }
    }

    async handleCallbackQuery(chatId, messageId, data, userId, chatType = 'private', callbackQueryId = null) {
        try {
            console.log(`Handling callback: ${data} for chat ${chatId}, user ${userId}`);
            
            if (data === 'current_week') {
                if (chatType === 'private') {
                    const entity = await this.ensureUserExists(userId, chatType);
                    if (entity) {
                        await this.editMessageText(chatId, messageId, '📅 Ищу расписание на текущую неделю...');
                        await this.sendCurrentWeekSchedule(chatId, entity, chatType, messageId);
                    }
                }
                
            } else if (data === 'next_week') {
                if (chatType === 'private') {
                    const entity = await this.ensureUserExists(userId, chatType);
                    if (entity) {
                        await this.editMessageText(chatId, messageId, '📅 Ищу расписание на следующую неделю...');
                        await this.sendNextWeekSchedule(chatId, entity, chatType, messageId);
                    }
                }
                
            } else if (data === 'settings') {
                await this.editMessageText(chatId, messageId, '⚙️ Загружаю настройки...');
                await this.handleSettings(chatId, userId, chatType);
                
            } else if (data === 'help') {
                await this.editMessageText(chatId, messageId, 'ℹ️ Загружаю помощь...');
                await this.handleHelp(chatId, chatType);
                
            } else if (data === 'main_menu') {
                await this.editMessageText(chatId, messageId, '🏠 Возвращаюсь в главное меню...');
                if (chatType === 'private') {
                    await this.showMainMenu(chatId);
                }
                
            } else if (data === 'change_education') {
                await this.showEducationTypeSelection(chatId, userId, chatType);
                
            } else if (data === 'toggle_auto_updates') {
                await this.toggleAutoUpdatesCallback(chatId, userId, chatType);
                await this.handleSettings(chatId, userId, chatType);
                
            } else if (data.startsWith('education_type_')) {
                const parts = data.split('_');
                const educationType = parts[2];
                const targetChatType = parts[3] || 'private';
                
                if (targetChatType === 'private') {
                    const entity = await this.userStorage.getUser(userId);
                    if (entity) {
                        entity.education_type = educationType;
                        entity.selected_group = null;
                        entity.updated_at = new Date().toISOString();
                        await this.userStorage.saveUser(userId, entity);
                        await this.editMessageText(chatId, messageId, `✅ Тип образования изменен на: ${educationType}`);
                        await this.handleSettings(chatId, userId, targetChatType);
                    }
                }
                
            } else if (data === 'group_initial_setup') {
                await this.showGroupSetup(chatId, userId);
                
            } else if (data === 'group_change_education') {
                await this.showGroupEducationSelection(chatId, messageId, userId);
                
            } else if (data.startsWith('group_education_')) {
                const parts = data.split('_');
                const educationType = parts[2];
                
                const entity = await this.groupStorage.getGroup(chatId);
                if (entity) {
                    entity.education_type = educationType;
                    entity.selected_group = null;
                    entity.updated_at = new Date().toISOString();
                    await this.groupStorage.saveGroup(chatId, entity);
                    
                    await this.showGroupSetup(chatId, userId, messageId);
                }
                
            } else if (data === 'group_toggle_auto_updates') {
                const entity = await this.groupStorage.getGroup(chatId);
                if (entity) {
                    entity.auto_updates = !entity.auto_updates;
                    entity.updated_at = new Date().toISOString();
                    await this.groupStorage.saveGroup(chatId, entity);
                    
                    await this.showGroupSetup(chatId, userId, messageId);
                }
                
            } else if (data === 'exp_menu') {
                await this.showExperimentalMenu(chatId, userId, chatType, messageId);

            } else if (data === 'exp_toggle_screenshot') {
                await this.toggleExperimentalScreenshot(chatId, userId, chatType, messageId);

            } else if (data.startsWith('exp_groups_')) {
                const page = parseInt(data.slice('exp_groups_'.length), 10) || 0;
                await this.showExperimentalGroupSelection(chatId, userId, chatType, messageId, page);

            } else if (data.startsWith('exp_pick_group_')) {
                const index = parseInt(data.slice('exp_pick_group_'.length), 10);
                await this.selectExperimentalGroup(chatId, userId, chatType, messageId, index);

            } else if (data === 'group_exp_back') {
                await this.showGroupSetup(chatId, userId, messageId);

            } else if (data === 'group_finish_setup') {
                const entity = await this.groupStorage.getGroup(chatId);
                if (entity) {
                    await this.editMessageText(chatId, messageId, 
                        '✅ <b>Настройка группы завершена!</b>\n\n' +
                        'Теперь вы можете использовать команды:\n' +
                        '• "расписание" - расписание на текущую неделю (в воскресенье — выбор недели)\n' +
                        '• "расписание некст" - расписание на следующую неделю\n\n' +
                        '• "/setup" - перенастройка бота.'
                    );
                }
                
            } else if (data === 'group_sched_current' || data === 'group_sched_next') {
                await this.answerCallbackQuery(callbackQueryId);
                const weekOffset = data === 'group_sched_next' ? 1 : 0;
                const groupSettings = await this.groupStorage.getGroup(chatId);
                if (!groupSettings) {
                    await this.editMessageText(
                        chatId,
                        messageId,
                        '❌ Бот не настроен для этой группы. Используйте /setup для настройки.',
                        { inline_keyboard: [] }
                    );
                    return;
                }

                const statusEdit = await this.editMessageText(
                    chatId,
                    messageId,
                    '📅 Ищу расписание...',
                    { inline_keyboard: [] }
                );
                const statusMessageId = statusEdit && statusEdit.ok ? messageId : null;
                await this.sendGroupSchedule(chatId, groupSettings, weekOffset, statusMessageId);

            } else if (data.startsWith(SCHEDULE_PHOTO_CALLBACK_PREFIX)) {
                await this.handleSchedulePhotoCallback(chatId, data, callbackQueryId);

            } else {
                await this.editMessageText(chatId, messageId, '❌ Неизвестная команда.');
            }
            
        } catch (error) {
            console.error('Error handling callback query:', error);
            await this.editMessageText(chatId, messageId, '❌ Произошла ошибка.');
        }
    }

    async answerCallbackQuery(callbackQueryId, text = '', showAlert = false) {
        if (!callbackQueryId) return false;

        const url = `https://api.telegram.org/bot${this.botToken}/answerCallbackQuery`;
        const body = { callback_query_id: callbackQueryId };
        if (text) body.text = text;
        if (showAlert) body.show_alert = true;

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });

            if (!response.ok) {
                console.error('❌ Telegram answerCallbackQuery error:', await response.text());
                return false;
            }

            return true;
        } catch (error) {
            console.error('Error answering callback query:', error);
            return false;
        }
    }

    async handleSchedulePhotoCallback(chatId, data, callbackQueryId = null) {
        await this.answerCallbackQuery(callbackQueryId);

        try {
            const context = await parseSchedulePhotoCallbackData(data, this.env);
            if (!context) {
                await this.sendMessage(chatId, '❌ Не удалось обработать запрос фото расписания.');
                return;
            }

            const { week, educationType, group } = context;
            const schedules = await this.scheduleStorage.getAllSchedules();
            const schedule = week === 'next'
                ? this.findScheduleForNextWeek(schedules, educationType)
                : this.findScheduleForCurrentWeek(schedules, educationType);

            if (!schedule) {
                const weekText = week === 'next' ? 'следующую' : 'текущую';
                await this.sendMessage(chatId, `❌ Не найдено расписание на ${weekText} неделю для ${educationType}.`);
                return;
            }

            const periodInfo = this.getSchedulePeriodInfo(schedule.fileName);
            const weekText = week === 'next' ? 'следующая' : 'текущая';
            const caption = this.buildScheduleCaption(periodInfo, weekText);
            const scheduleVersion = getScheduleCacheVersion(schedule);

            const sent = await this.fetchAndSendScheduleScreenshots(chatId, {
                educationType,
                week,
                group,
                scheduleVersion,
                caption
            });

            if (!sent) {
                await this.sendMessage(chatId, '❌ Не удалось получить фото расписания. Попробуйте позже.');
            }
        } catch (error) {
            console.error('Error handling schedule photo callback:', error);
            try {
                await this.sendMessage(chatId, '❌ Не удалось получить фото расписания. Попробуйте позже.');
            } catch (sendError) {
                console.error('Error sending schedule photo failure message:', sendError);
            }
        }
    }

    async showGroupEducationSelection(chatId, messageId, userId) {
        const entity = await this.groupStorage.getGroup(chatId);
        const currentEducation = entity?.education_type || 'СПО';
        
        const keyboard = {
            inline_keyboard: [
                [
                    { 
                        text: `🎓 СПО ${currentEducation === 'СПО' ? '✅' : ''}`, 
                        callback_data: 'group_education_СПО' 
                    },
                    { 
                        text: `🎓 ВО ${currentEducation === 'ВО' ? '✅' : ''}`, 
                        callback_data: 'group_education_ВО' 
                    }
                ],
                [
                    { text: '⬅️ Назад', callback_data: 'group_setup_back' }
                ]
            ]
        };

        await this.editMessageText(chatId, messageId, '🎓 Выберите тип образования для группы:', keyboard);
    }

    async toggleAutoUpdatesCallback(chatId, userId, chatType) {
        try {
            let entity = null;
            if (chatType === 'private') {
                entity = await this.userStorage.getUser(userId);
                if (entity) {
                    entity.auto_updates = !entity.auto_updates;
                    await this.userStorage.saveUser(userId, entity);
                }
            }

            if (entity) {
                console.log(`Auto updates ${entity.auto_updates ? 'enabled' : 'disabled'} for ${chatType} ${chatId}`);
            }
            
        } catch (error) {
            console.error('Error toggling auto updates:', error);
            throw error;
        }
    }

    async showEducationTypeSelection(chatId, userId, chatType = 'private') {
        const entity = await this.userStorage.getUser(userId);
        const currentEducation = entity?.education_type || 'СПО';
        
        const keyboard = {
            inline_keyboard: [
                [
                    { 
                        text: `🎓 СПО (Среднее профессиональное) ${currentEducation === 'СПО' ? '✅' : ''}`, 
                        callback_data: `education_type_СПО_${chatType}` 
                    }
                ],
                [
                    { 
                        text: `🎓 ВО (Высшее образование) ${currentEducation === 'ВО' ? '✅' : ''}`, 
                        callback_data: `education_type_ВО_${chatType}` 
                    }
                ],
                [
                    { text: '❌ Отмена', callback_data: 'settings' }
                ]
            ]
        };

        await this.sendMessage(chatId, '🎓 Выберите тип образования:', keyboard);
    }

    async isGroupAdmin(chatId, userId) {
        try {
            const chatMember = await this.getChatMember(chatId, userId);
            return chatMember && ['creator', 'administrator'].includes(chatMember.status);
        } catch (error) {
            console.error('Error checking group admin:', error);
            return false;
        }
    }

    getScheduleType(fileName) {
        return getScheduleType(fileName);
    }

    getSchedulePeriodInfo(fileName) {
        const dates = extractDatesFromFileName(fileName);
        if (dates) {
            const { startDate, endDate } = dates;
            
            const startStr = startDate.toLocaleDateString('ru-RU');
            const endStr = endDate.toLocaleDateString('ru-RU');
            return `Период: с ${startStr} по ${endStr}`;
        }
        
        const fileNameLower = fileName.toLowerCase();
        if (fileNameLower.includes('текущ')) return '📅 Текущая неделя';
        if (fileNameLower.includes('следующ')) return '📅 Следующая неделя';
        
        return '📅 Актуальное расписание';
    }

    extractDatesFromFileName(fileName) {
        return extractDatesFromFileName(fileName);
    }

    calculateDateOverlap(dates, rangeStart, rangeEnd) {
        return calculateDateOverlap(dates, rangeStart, rangeEnd);
    }

    getWeekStart(date, weekOffset = 0) {
        return getWeekStart(date, weekOffset);
    }

    getWeekEnd(date, weekOffset = 0) {
        return getWeekEnd(date, weekOffset);
    }

    parseEducationType(fileName) {
        return parseEducationType(fileName);
    }

    findScheduleForCurrentWeek(schedules, educationType) {
        const now = new Date();
        const moscowOffset = 3 * 60 * 60 * 1000; // +3 часа для Москвы
        const moscowTime = new Date(now.getTime() + moscowOffset);
        const currentWeekStart = this.getWeekStart(moscowTime);
        const currentWeekEnd = this.getWeekEnd(moscowTime);
        
        console.log(`Looking for current week: ${currentWeekStart.toISOString()} to ${currentWeekEnd.toISOString()}`);
        
        const matchingSchedules = schedules.filter(schedule => {
            const scheduleEducationType = this.parseEducationType(schedule.fileName);
            if (scheduleEducationType !== educationType) {
                return false;
            }
            
            const dates = this.extractDatesFromFileName(schedule.fileName);
            if (!dates) {
                // Файлы без дат в имени определяем по ключевым словам ("текущ"/"следующ")
                const type = this.getScheduleType(schedule.fileName);
                return type === 'current' || type === 'both';
            }
            
            const { startDate, endDate } = dates;
            const overlaps = startDate <= currentWeekEnd && endDate >= currentWeekStart;
            
            if (overlaps) {
                console.log(`Found matching schedule: ${schedule.fileName}, dates: ${startDate.toISOString()} - ${endDate.toISOString()}`);
            }
            
            return overlaps;
        });
        
        if (matchingSchedules.length > 0) {
            return matchingSchedules.sort((a, b) => {
                const datesA = this.extractDatesFromFileName(a.fileName);
                const datesB = this.extractDatesFromFileName(b.fileName);
                const overlapA = this.calculateDateOverlap(datesA, currentWeekStart, currentWeekEnd);
                const overlapB = this.calculateDateOverlap(datesB, currentWeekStart, currentWeekEnd);
                return overlapB - overlapA;
            })[0];
        }
        
        return null;
    }

    findScheduleForNextWeek(schedules, educationType) {
        const now = new Date();
        const moscowOffset = 3 * 60 * 60 * 1000; // +3 часа для Москвы
        const moscowTime = new Date(now.getTime() + moscowOffset);
        const nextWeekStart = this.getWeekStart(moscowTime, 1);
        const nextWeekEnd = this.getWeekEnd(moscowTime, 1);
        
        console.log(`Looking for next week: ${nextWeekStart.toISOString()} to ${nextWeekEnd.toISOString()}`);
        
        const matchingSchedules = schedules.filter(schedule => {
            const scheduleEducationType = this.parseEducationType(schedule.fileName);
            if (scheduleEducationType !== educationType) {
                return false;
            }
            
            const dates = this.extractDatesFromFileName(schedule.fileName);
            if (!dates) {
                // Файлы без дат в имени определяем по ключевым словам ("текущ"/"следующ")
                const type = this.getScheduleType(schedule.fileName);
                return type === 'next' || type === 'both';
            }
            
            const { startDate, endDate } = dates;
            const overlaps = startDate <= nextWeekEnd && endDate >= nextWeekStart;
            
            if (overlaps) {
                console.log(`Found matching schedule: ${schedule.fileName}, dates: ${startDate.toISOString()} - ${endDate.toISOString()}`);
            }
            
            return overlaps;
        });
        
        if (matchingSchedules.length > 0) {
            return matchingSchedules.sort((a, b) => {
                const datesA = this.extractDatesFromFileName(a.fileName);
                const datesB = this.extractDatesFromFileName(b.fileName);
                const overlapA = this.calculateDateOverlap(datesA, nextWeekStart, nextWeekEnd);
                const overlapB = this.calculateDateOverlap(datesB, nextWeekStart, nextWeekEnd);
                return overlapB - overlapA;
            })[0];
        }
        
        return null;
    }

    createPrivateMainMenuKeyboard() {
        return {
            keyboard: [
                ["📅 Текущая неделя", "📅 Следующая неделя"],
                ["⚙️ Настройки", "ℹ️ Помощь"]
            ],
            resize_keyboard: true
        };
    }

    async sendMessage(chatId, text, replyMarkup = null) {
        const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
        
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

    async editMessageText(chatId, messageId, text, replyMarkup = null) {
        const url = `https://api.telegram.org/bot${this.botToken}/editMessageText`;
        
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

    async editOrSendMessage(chatId, messageId, text, replyMarkup = null) {
        if (messageId) {
            const edited = await this.editMessageText(chatId, messageId, text, replyMarkup);
            if (edited && edited.ok) {
                return edited;
            }
        }
        return this.sendMessage(chatId, text, replyMarkup);
    }

    async deleteMessage(chatId, messageId) {
        const url = `https://api.telegram.org/bot${this.botToken}/deleteMessage`;
        
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    message_id: messageId
                })
            });
            
            if (!response.ok) {
                console.error('Telegram deleteMessage error:', await response.text());
                return false;
            }
            
            return true;
        } catch (error) {
            console.error('Error deleting message:', error);
            return false;
        }
    }

    async sendDocument(chatId, documentBuffer, fileName, caption = '') {
        const url = `https://api.telegram.org/bot${this.botToken}/sendDocument`;
        
        try {
            if (!documentBuffer || documentBuffer.byteLength === 0) {
                throw new Error('Document buffer is empty');
            }

            const formData = new FormData();
            formData.append('chat_id', chatId.toString());
            formData.append('caption', caption);
            formData.append('parse_mode', 'HTML');
            
            let mimeType = 'application/octet-stream';
            if (fileName.toLowerCase().endsWith('.pdf')) {
                mimeType = 'application/pdf';
            } else if (fileName.toLowerCase().endsWith('.xlsx')) {
                mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
            } else if (fileName.toLowerCase().endsWith('.xls')) {
                mimeType = 'application/vnd.ms-excel';
            }
            
            console.log(`📎 Preparing document: ${fileName}, type: ${mimeType}, size: ${documentBuffer.byteLength} bytes`);
            
            const blob = new Blob([documentBuffer], { type: mimeType });
            formData.append('document', blob, fileName);
            
            const response = await fetch(url, {
                method: 'POST',
                body: formData
            });
            
            if (!response.ok) {
                const errorText = await response.text();
                console.error('❌ Telegram Document API error:', errorText);
                
                if (errorText.includes('file too large') || errorText.includes('413')) {
                    await this.sendMessage(chatId, '❌ Файл слишком большой для отправки через Telegram.');
                }
                
                return false;
            }
            
            console.log('✅ Document sent successfully via Telegram');
            return true;
            
        } catch (error) {
            console.error('💥 Error sending document:', error);
            
            try {
                await this.sendMessage(chatId, 
                    `❌ Не удалось отправить файл ${fileName}. Ошибка: ${error.message}\n\n` +
                    'Попробуйте запросить расписание позже.'
                );
            } catch (msgError) {
                console.error('Even message sending failed:', msgError);
            }
            
            return false;
        }
    }

    async getChatMember(chatId, userId) {
        const url = `https://api.telegram.org/bot${this.botToken}/getChatMember`;
        
        const body = {
            chat_id: chatId,
            user_id: userId
        };
        
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            
            if (!response.ok) {
                return null;
            }
            
            const result = await response.json();
            return result.result;
        } catch (error) {
            console.error('Error getting chat member:', error);
            return null;
        }
    }
}