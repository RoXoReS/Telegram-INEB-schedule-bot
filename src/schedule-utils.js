// schedule-utils.js
import { 
    getMoscowTime, 
    getWeekStart, 
    getWeekEnd,
    isWorkingDay,
    isSunday
} from './utils.js';

export { getWeekStart, getWeekEnd };

export function extractDatesFromFileName(fileName) {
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
            endDate.setHours(23, 59, 59, 999);
            
            if (!isNaN(startDate.getTime()) && !isNaN(endDate.getTime()) && startDate <= endDate) {
                return { startDate, endDate };
            }
        }
    }
    
    return null;
}

export function getScheduleType(fileName) {
    const now = getMoscowTime();
    const currentWeekStart = getWeekStart(now);
    const currentWeekEnd = getWeekEnd(now);
    const nextWeekStart = getWeekStart(now, 1);
    const nextWeekEnd = getWeekEnd(now, 1);
    
    const dates = extractDatesFromFileName(fileName);
    if (!dates) {
        const fileNameLower = fileName.toLowerCase();
        if (fileNameLower.includes('текущ')) return 'current';
        if (fileNameLower.includes('следующ')) return 'next';
        return 'unknown';
    }
    
    const { startDate, endDate } = dates;
    
    const overlapsCurrent = startDate <= currentWeekEnd && endDate >= currentWeekStart;
    const overlapsNext = startDate <= nextWeekEnd && endDate >= nextWeekStart;
    
    if (overlapsCurrent && overlapsNext) {
        return 'both';
    } else if (overlapsCurrent) {
        return 'current';
    } else if (overlapsNext) {
        return 'next';
    } else {
        return 'future';
    }
}

export function shouldDownloadFile(fileName, hasNextWeekSchedule) {
    const scheduleType = getScheduleType(fileName);
    
    // Только в воскресенье, если уже есть расписание на следующую неделю,
    // не скачиваем текущую неделю (она уже заканчивается).
    // В субботу (и пятницу) текущее расписание ещё нужно.
    if (isSunday() && hasNextWeekSchedule && scheduleType === 'current') {
        console.log(`Пропускаем файл текущей недели (${fileName}) в воскресенье при наличии расписания на следующую неделю`);
        return false;
    }
    
    return true;
}

export function shouldNotifyForFile(fileName, isUpdate = false) {
    const scheduleType = getScheduleType(fileName);
    
    // Уведомляем только о двух случаях:
    // 1. Новое расписание на следующую неделю (всегда)
    // 2. Обновление расписания на текущую неделю (всегда)
    
    if (scheduleType === 'next' && !isUpdate) {
        return true; // Новое расписание на следующую неделю
    }
    
    if (scheduleType === 'current' && isUpdate) {
        return true; // Обновление расписания на текущую неделю
    }
    
    // Все остальные случаи - не уведомляем
    return false;
}

export function calculateDateOverlap(dates, rangeStart, rangeEnd) {
    if (!dates) return 0;
    
    const { startDate, endDate } = dates;
    const overlapStart = new Date(Math.max(startDate.getTime(), rangeStart.getTime()));
    const overlapEnd = new Date(Math.min(endDate.getTime(), rangeEnd.getTime()));
    
    if (overlapStart <= overlapEnd) {
        return (overlapEnd - overlapStart) / (1000 * 60 * 60 * 24);
    }
    
    return 0;
}