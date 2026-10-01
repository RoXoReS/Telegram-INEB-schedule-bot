// Умный rate limiter, который отправляет предупреждение только один раз
export class CronRateLimiter {
    constructor() {
        // Храним счетчики команд бота
        this.commandCounters = new Map();
        // Храним пользователей, которым уже отправили предупреждение
        this.warnedUsers = new Map(); // key: userId_chatId, value: { warned: true, time: timestamp }
        // Время последнего сброса
        this.lastReset = Date.now();
        
        // Настройки
        this.maxCommands = 10; // 15 команд бота
        this.windowMs = 60000; // за 30 секунд
        this.resetInterval = 300000; // Сбрасывать каждые 5 минут
    }

    // Проверяем, является ли сообщение командой бота
    isBotCommand(text, chatType) {
        if (!text || typeof text !== 'string') return false;
        
        const lowerText = text.toLowerCase().trim();
        
        // Для приватных чатов все сообщения считаются командами бота
        if (chatType === 'private') {
            return lowerText.length > 0;
        }
        
        // Для групп - только определенные команды
        const botCommands = [
            'расписание', 'schedule',
            'настройк', 'setup', 'settings',
            'start', 'help', 'admin'
        ];
        
        return botCommands.some(cmd => lowerText.includes(cmd));
    }

    // Проверяем только команды бота
    check(chatId, userId, text = '', chatType = 'private') {
        const now = Date.now();
        const key = `${userId}_${chatId}`;
        const warnedKey = `warned_${key}`;
        
        // Проверяем, является ли это командой бота
        if (!this.isBotCommand(text, chatType)) {
            return { allowed: true, reason: 'not_a_bot_command' };
        }
        
        // Команды которые всегда разрешены (не считаются в лимите)
        const alwaysAllowedCommands = ['/start', '/help'];
        const lowerText = text.toLowerCase().trim();
        const isAlwaysAllowed = alwaysAllowedCommands.some(cmd => 
            lowerText === cmd || lowerText.startsWith(cmd + ' ')
        );
        
        if (isAlwaysAllowed) {
            return { allowed: true, reason: 'always_allowed_command', shouldWarn: false };
        }
        
        // Проверяем, отправляли ли уже предупреждение в текущем окне
        const warnedData = this.warnedUsers.get(warnedKey);
        if (warnedData) {
            // Проверяем, не истекло ли окно (30 секунд с момента превышения)
            if (now - warnedData.time < this.windowMs) {
                // Пользователь уже был предупрежден - блокируем без сообщения
                return {
                    allowed: false,
                    message: null, // Не отправляем сообщение повторно
                    reason: 'already_warned',
                    shouldWarn: false
                };
            } else {
                // Окно истекло - удаляем предупреждение
                this.warnedUsers.delete(warnedKey);
            }
        }
        
        // Получаем текущий счетчик команд
        let counter = this.commandCounters.get(key);
        
        // Если счетчика нет или прошло больше 30 секунд с последней команды, начинаем новый счет
        if (!counter || (now - counter.lastCommand) > this.windowMs) {
            counter = {
                count: 1,
                firstCommand: now,
                lastCommand: now
            };
            this.commandCounters.set(key, counter);
            return { allowed: true, count: 1, shouldWarn: false };
        }
        
        // Обновляем счетчик команд
        counter.count++;
        counter.lastCommand = now;
        
        // Проверяем превышение лимита команд
        if (counter.count >= this.maxCommands) {
            // Отмечаем, что отправили предупреждение
            this.warnedUsers.set(warnedKey, { warned: true, time: now });
            
            const timeSinceFirstCommand = now - counter.firstCommand;
            const resetIn = Math.max(1, Math.ceil((this.windowMs - timeSinceFirstCommand) / 1000));
            
            return {
                allowed: false,
                message: `🚫 Слишком много команд бота (${counter.count} из ${this.maxCommands}). Лимит сбросится через ${resetIn} секунд.`,
                count: counter.count,
                max: this.maxCommands,
                shouldWarn: true // Отправляем предупреждение
            };
        }
        
        return {
            allowed: true,
            remaining: this.maxCommands - counter.count,
            count: counter.count,
            shouldWarn: false
        };
    }

    // Сброс всех счетчиков и предупреждений
    resetAll() {
        const beforeCounterSize = this.commandCounters.size;
        const beforeWarnedSize = this.warnedUsers.size;
        
        this.commandCounters.clear();
        this.warnedUsers.clear();
        this.lastReset = Date.now();
        
        console.log(`Rate limit reset. Cleared ${beforeCounterSize} counters and ${beforeWarnedSize} warned users.`);
        return { counters: beforeCounterSize, warned: beforeWarnedSize };
    }

    // Очистка старых записей
    cleanup() {
        const now = Date.now();
        const counterKeysToDelete = [];
        const warnedKeysToDelete = [];
        
        // Удаляем счетчики, которые не обновлялись более 5 минут
        for (const [key, counter] of this.commandCounters.entries()) {
            if (now - counter.lastCommand > this.resetInterval) {
                counterKeysToDelete.push(key);
            }
        }
        
        // Удаляем предупреждения старше 5 минут
        for (const [key, warnedData] of this.warnedUsers.entries()) {
            if (now - warnedData.time > this.resetInterval) {
                warnedKeysToDelete.push(key);
            }
        }
        
        for (const key of counterKeysToDelete) {
            this.commandCounters.delete(key);
        }
        
        for (const key of warnedKeysToDelete) {
            this.warnedUsers.delete(key);
        }
        
        console.log(`Cleaned up ${counterKeysToDelete.length} counters and ${warnedKeysToDelete.length} warned users.`);
    }
}