import { UserStorage, GroupStorage, ScheduleStorage } from './storage.js';
import { PDFConverter } from './pdf-converter.js';
import { getScheduleType, shouldNotifyForFile } from './schedule-utils.js';
import { parseEducationType, formatDateForDisplay } from './utils.js';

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
                return false;
            }
            
            console.log('✅ Document sent successfully via Telegram');
            return true;
            
        } catch (error) {
            console.error('💥 Error sending document:', error);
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
                // Корректируем время для московского часового пояса (+3 часа)
                const moscowOffset = 3 * 60 * 60 * 1000;
                const startDateMoscow = new Date(startDate.getTime() + moscowOffset);
                const endDateMoscow = new Date(endDate.getTime() + moscowOffset);
                
                const startStr = startDateMoscow.toLocaleDateString('ru-RU', {
                    day: '2-digit',
                    month: '2-digit',
                    year: 'numeric'
                });
                const endStr = endDateMoscow.toLocaleDateString('ru-RU', {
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

export async function broadcastNewSchedule(env, file, isUpdate = false) {
    try {
        // Проверяем, нужно ли уведомлять о этом файле
        if (!shouldNotifyForFile(file.fileName, isUpdate)) {
            console.log(`❌ Не уведомляем о файле: ${file.fileName}, isUpdate: ${isUpdate}`);
            return;
        }
        
        const userStorage = new UserStorage(env);
        const groupStorage = new GroupStorage(env);
        const scheduleStorage = new ScheduleStorage(env);
        const pdfConverter = new PDFConverter(env.ZAMZAR_API_KEY);
        const telegramSender = new SimpleTelegramSender(env.BOT_TOKEN);
        
        const educationType = parseEducationType(file.fileName);
        if (!educationType) {
            console.log(`Cannot determine education type for: ${file.fileName}`);
            return;
        }

        console.log(`📨 Broadcasting schedule: ${file.fileName}, type: ${educationType}, isUpdate: ${isUpdate}`);

        const autoUpdateUsers = await userStorage.getUsersWithAutoUpdates();
        const autoUpdateGroups = await groupStorage.getGroupsWithAutoUpdates();

        console.log(`Found ${autoUpdateUsers.length} users and ${autoUpdateGroups.length} groups with auto-updates`);

        if (autoUpdateUsers.length === 0 && autoUpdateGroups.length === 0) {
            console.log('No recipients found for broadcast');
            return;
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
        } else {
            // Не должно доходить сюда благодаря shouldNotifyForFile
            console.log(`❌ Неправильный тип уведомления: scheduleType=${scheduleType}, isUpdate=${isUpdate}`);
            return;
        }

        broadcastMessage += `\n\n🎓 <b>Тип образования:</b> ${educationType}`;
        broadcastMessage += `\n📋 <b>Файл:</b> ${file.fileName}`;
        broadcastMessage += `\n\n<i>Бот автоматически проверяет обновления каждые 10 минут!</i>`;

        let sentCount = 0;

        // Функция для отправки расписания
        const sendSchedule = async (chatId) => {
            try {
                // Пробуем отправить PDF
                const pdfBuffer = await scheduleStorage.pdfCache.getPDF(file.fileName);
                
                if (pdfBuffer && pdfBuffer.byteLength > 5 * 1024) { // Проверяем размер >5KB
                    const pdfFileName = file.fileName.replace('.xlsx', '.pdf').replace('.xls', '.pdf');
                    const success = await telegramSender.sendDocument(
                        chatId, 
                        pdfBuffer, 
                        pdfFileName,
                        broadcastMessage
                    );
                    
                    if (success) {
                        console.log(`✅ PDF sent to ${chatId}: ${file.fileName}`);
                        return true;
                    }
                }
                
                // Если PDF не удалось, отправляем Excel
                const scheduleData = await scheduleStorage.getSchedule(file.fileName);
                if (scheduleData && scheduleData.file) {
                    const success = await telegramSender.sendDocument(
                        chatId, 
                        scheduleData.file, 
                        file.fileName,
                        broadcastMessage + '\n\n⚠️ <i>Используется оригинальный Excel файл</i>'
                    );
                    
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

        // Рассылка пользователям
        for (const userId of autoUpdateUsers) {
            try {
                const user = await userStorage.getUser(userId);
                if (user && user.education_type === educationType) {
                    const success = await sendSchedule(userId);
                    if (success) {
                        sentCount++;
                    }
                    
                    // Задержка 3 секунды между рассылками чтобы избежать лимитов
                    await new Promise(resolve => setTimeout(resolve, 3000));
                }
            } catch (userError) {
                console.error(`Error sending to user ${userId}:`, userError);
            }
        }

        // Рассылка группам
        for (const groupId of autoUpdateGroups) {
            try {
                const group = await groupStorage.getGroup(groupId);
                if (group && group.education_type === educationType) {
                    const success = await sendSchedule(groupId);
                    if (success) {
                        sentCount++;
                    }
                    
                    // Задержка 3 секунды между рассылками
                    await new Promise(resolve => setTimeout(resolve, 3000));
                }
            } catch (groupError) {
                console.error(`Error sending to group ${groupId}:`, groupError);
            }
        }

        console.log(`📨 Notifications sent: ${sentCount} (type: ${scheduleType === 'next' ? 'new_next_week' : 'update_current_week'})`);
        
    } catch (error) {
        console.error('Error broadcasting new schedule:', error);
    }
}