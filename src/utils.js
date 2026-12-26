// Утилиты для работы с датами и временем
export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function getWeekDates(weekOffset = 0) {
    const now = getMoscowTime();
    const startOfWeek = new Date(now);
    
    const dayOfWeek = now.getDay();
    const daysToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    
    startOfWeek.setDate(now.getDate() + daysToMonday + (weekOffset * 7));
    startOfWeek.setHours(0, 0, 0, 0);
    
    const endOfWeek = new Date(startOfWeek);
    endOfWeek.setDate(startOfWeek.getDate() + 6);
    endOfWeek.setHours(23, 59, 59, 999);
    
    return { start: startOfWeek, end: endOfWeek };
}

export function formatDateForDisplay(date) {
    // Корректируем для московского времени если нужно
    const moscowDate = new Date(date.getTime() + (3 * 60 * 60 * 1000));
    return moscowDate.toLocaleDateString('ru-RU', {
        weekday: 'long',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    });
}

export function getMoscowTime() {
    const now = new Date();
    const moscowOffset = 3 * 60 * 60 * 1000; // +3 часа для Москвы
    return new Date(now.getTime() + moscowOffset);
}

export function parseEducationType(fileName) {
    const lowerName = fileName.toLowerCase();
    if (lowerName.includes('спо') || lowerName.includes('spo')) {
        return 'СПО';
    } else if (lowerName.includes('во') || lowerName.includes('vo') || lowerName.includes('высшее')) {
        return 'ВО';
    }
    return null;
}

export function getCurrentWeekRange() {
    const moscowTime = getMoscowTime();
    const monday = getWeekStart(moscowTime);
    const sunday = getWeekEnd(moscowTime);
    return { start: monday, end: sunday };
}

export function getNextWeekRange() {
    const moscowTime = getMoscowTime();
    const monday = getWeekStart(moscowTime, 1);
    const sunday = getWeekEnd(moscowTime, 1);
    return { start: monday, end: sunday };
}

export function getWeekStart(date, weekOffset = 0) {
    const result = new Date(date);
    const day = result.getDay();
    const diff = result.getDate() - day + (day === 0 ? -6 : 1) + (weekOffset * 7);
    result.setDate(diff);
    result.setHours(0, 0, 0, 0);
    return result;
}

export function getWeekEnd(date, weekOffset = 0) {
    const start = getWeekStart(date, weekOffset);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    end.setHours(23, 59, 59, 999);
    return end;
}

export function isWorkingDay() {
    const moscowTime = getMoscowTime();
    const dayOfWeek = moscowTime.getDay();
    return dayOfWeek >= 1 && dayOfWeek <= 4; // пн-чт
}

export function isWeekendOrFriday() {
    const moscowTime = getMoscowTime();
    const dayOfWeek = moscowTime.getDay();
    return dayOfWeek === 0 || dayOfWeek === 5 || dayOfWeek === 6; // вс, пт, сб
}

export function isSunday() {
    const moscowTime = getMoscowTime();
    return moscowTime.getDay() === 0;
}