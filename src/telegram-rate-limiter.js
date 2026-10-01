// Простой rate limiter для Telegram - блокирует запросы при превышении лимита
export class TelegramRateLimiter {
    constructor() {
        // Настройки лимитов
        this.settings = {
            private: {
                maxPerMinute: 5,  // 20 сообщений в минуту в приватных чатах
                windowMs: 60000    // окно в 1 минуту
            },
            group: {
                maxPerMinute: 5,  // 30 сообщений в минуту в группах
                windowMs: 60000
            }
        };
        
        // Хранилище счетчиков в памяти (только для текущего воркера)
        this.messageCounters = new Map();
    }

    // Проверяем лимит без задержек
    async checkLimit(chatId, chatType = 'private') {
        const now = Date.now();
        const settings = this.settings[chatType] || this.settings.private;
        const counterKey = `${chatType}_${chatId}`;
        
        // Получаем текущий счетчик
        let counter = this.messageCounters.get(counterKey);
        
        // Если счетчика нет или окно истекло, создаем новый
        if (!counter || (now - counter.windowStart) > settings.windowMs) {
            counter = {
                count: 1,
                windowStart: now,
                lastReset: now
            };
            this.messageCounters.set(counterKey, counter);
            return {
                allowed: true,
                remaining: settings.maxPerMinute - 1,
                resetIn: Math.ceil(settings.windowMs / 1000)
            };
        }
        
        // Проверяем превышение лимита
        if (counter.count >= settings.maxPerMinute) {
            const timePassed = now - counter.windowStart;
            const resetInMs = settings.windowMs - timePassed;
            
            return {
                allowed: false,
                message: `🚫 Слишком много запросов. Попробуйте через ${Math.ceil(resetInMs / 1000)} секунд.`,
                resetIn: Math.ceil(resetInMs / 1000),
                current: counter.count,
                max: settings.maxPerMinute
            };
        }
        
        // Увеличиваем счетчик и разрешаем запрос
        counter.count++;
        counter.lastReset = now;
        
        return {
            allowed: true,
            remaining: settings.maxPerMinute - counter.count,
            resetIn: Math.ceil((settings.windowMs - (now - counter.windowStart)) / 1000)
        };
    }

    // Простая проверка - возвращает только true/false
    async check(chatId, chatType = 'private') {
        const result = await this.checkLimit(chatId, chatType);
        return result.allowed;
    }

    // Получить информацию о лимите
    async getLimitInfo(chatId, chatType = 'private') {
        const now = Date.now();
        const settings = this.settings[chatType] || this.settings.private;
        const counterKey = `${chatType}_${chatId}`;
        
        const counter = this.messageCounters.get(counterKey);
        
        if (!counter) {
            return {
                current: 0,
                max: settings.maxPerMinute,
                resetIn: 0,
                remaining: settings.maxPerMinute
            };
        }
        
        const timePassed = now - counter.windowStart;
        
        // Если окно истекло, возвращаем пустой счетчик
        if (timePassed > settings.windowMs) {
            return {
                current: 0,
                max: settings.maxPerMinute,
                resetIn: 0,
                remaining: settings.maxPerMinute
            };
        }
        
        const resetInMs = settings.windowMs - timePassed;
        
        return {
            current: counter.count,
            max: settings.maxPerMinute,
            resetIn: Math.ceil(resetInMs / 1000),
            remaining: Math.max(0, settings.maxPerMinute - counter.count)
        };
    }

    // Очистка старых счетчиков
    cleanup() {
        const now = Date.now();
        const keysToDelete = [];
        
        for (const [key, counter] of this.messageCounters.entries()) {
            // Удаляем счетчики старше 2 минут
            if (now - counter.lastReset > 120000) {
                keysToDelete.push(key);
            }
        }
        
        for (const key of keysToDelete) {
            this.messageCounters.delete(key);
        }
        
        console.log(`Cleaned up ${keysToDelete.length} old rate limit counters`);
    }
}

// Ультра-простая версия - только блокировка при лимите
export class SimpleRateLimiter {
    constructor() {
        // Лимит: 3 запроса в 30 секунд для всех чатов
        this.maxRequests = 3;
        this.windowMs = 30000;
        this.requests = new Map();
        
        // Белый список команд, которые всегда разрешены
        this.allowedCommands = ['/start', '/help', '/settings', '/setup'];
    }

    async check(chatId, userId, message = '') {
        const now = Date.now();
        const userKey = `${chatId}_${userId}`;
        
        // Команды из белого списка всегда разрешены
        if (message) {
            const trimmedMsg = message.trim().toLowerCase();
            if (this.allowedCommands.some(cmd => trimmedMsg === cmd || trimmedMsg.startsWith(cmd + ' '))) {
                return {
                    allowed: true,
                    reason: 'whitelisted_command'
                };
            }
        }
        
        // Получаем запросы пользователя
        let userRequests = this.requests.get(userKey) || [];
        
        // Фильтруем старые запросы (вне окна 30 секунд)
        const windowStart = now - this.windowMs;
        userRequests = userRequests.filter(time => time > windowStart);
        
        // Проверяем лимит
        if (userRequests.length >= this.maxRequests) {
            // Рассчитываем время до сброса
            const oldestRequest = Math.min(...userRequests);
            const resetTime = oldestRequest + this.windowMs;
            const waitSeconds = Math.ceil((resetTime - now) / 1000);
            
            return {
                allowed: false,
                message: `🚫 Слишком много запросов. Подождите ${waitSeconds} секунд.`,
                waitSeconds,
                current: userRequests.length,
                max: this.maxRequests
            };
        }
        
        // Добавляем текущий запрос
        userRequests.push(now);
        this.requests.set(userKey, userRequests);
        
        // Периодическая очистка
        if (Math.random() < 0.01) {
            this.cleanup();
        }
        
        return {
            allowed: true,
            remaining: this.maxRequests - userRequests.length
        };
    }

    cleanup() {
        const now = Date.now();
        const windowStart = now - (this.windowMs * 2); // Удаляем старше 2 окон
        
        for (const [key, requests] of this.requests.entries()) {
            const recentRequests = requests.filter(time => time > windowStart);
            if (recentRequests.length === 0) {
                this.requests.delete(key);
            } else {
                this.requests.set(key, recentRequests);
            }
        }
    }
}