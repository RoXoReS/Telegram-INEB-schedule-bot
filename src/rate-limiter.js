export class RateLimiter {
    constructor(env) {
        this.storage = env.RATE_LIMIT_STORAGE;
        this.maxRequests = parseInt(env.MAX_REQUESTS_PER_30SEC) || 3;
        this.windowMs = 30000; // 30 seconds
    }

    async checkLimit(identifier) {
        const key = `rate_limit_${identifier}`;
        const now = Date.now();
        
        try {
            const data = await this.storage.get(key);
            let requests = data ? JSON.parse(data) : [];
            
            // Удаляем старые запросы (старше 30 секунд)
            requests = requests.filter(timestamp => now - timestamp < this.windowMs);
            
            if (requests.length >= this.maxRequests) {
                return false; // Лимит превышен
            }
            
            // Добавляем текущий запрос
            requests.push(now);
            
            // Сохраняем обновленный список (TTL минимум 60 секунд)
            await this.storage.put(key, JSON.stringify(requests), {
                expirationTtl: Math.max(60, Math.ceil(this.windowMs / 1000) + 1) // Минимум 60 секунд
            });
            
            return true;
            
        } catch (error) {
            console.error('Error checking rate limit:', error);
            return true; // В случае ошибки разрешаем запрос
        }
    }

    async getRateLimitInfo(identifier) {
        const key = `rate_limit_${identifier}`;
        
        try {
            const data = await this.storage.get(key);
            const requests = data ? JSON.parse(data) : [];
            const now = Date.now();
            
            // Фильтруем только актуальные запросы
            const recentRequests = requests.filter(timestamp => now - timestamp < this.windowMs);
            
            return {
                current: recentRequests.length,
                max: this.maxRequests,
                resetIn: this.windowMs - (now - (recentRequests[0] || now))
            };
        } catch (error) {
            console.error('Error getting rate limit info:', error);
            return { current: 0, max: this.maxRequests, resetIn: 0 };
        }
    }

    async clearRateLimit(identifier) {
        const key = `rate_limit_${identifier}`;
        try {
            await this.storage.delete(key);
            return true;
        } catch (error) {
            console.error('Error clearing rate limit:', error);
            return false;
        }
    }

    async getAllActiveLimits() {
        try {
            const list = await this.storage.list();
            const activeLimits = [];
            
            for (const key in list.keys) {
                if (list.keys[key].name.startsWith('rate_limit_')) {
                    const identifier = list.keys[key].name.replace('rate_limit_', '');
                    const info = await this.getRateLimitInfo(identifier);
                    
                    if (info.current > 0) {
                        activeLimits.push({
                            identifier: identifier,
                            current: info.current,
                            max: info.max,
                            resetIn: Math.ceil(info.resetIn / 1000)
                        });
                    }
                }
            }
            
            // Сортируем по количеству запросов (по убыванию)
            return activeLimits.sort((a, b) => b.current - a.current);
        } catch (error) {
            console.error('Error getting all active limits:', error);
            return [];
        }
    }
}