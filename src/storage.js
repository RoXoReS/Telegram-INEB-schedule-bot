// Функции для конвертации ArrayBuffer <-> Base64
function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function base64ToArrayBuffer(base64) {
    const binaryString = atob(base64);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
}

// Получение всех ключей KV с учётом пагинации
async function listAllKeys(storage) {
    const keys = [];
    let cursor = null;
    
    do {
        const result = cursor ? await storage.list({ cursor }) : await storage.list();
        keys.push(...result.keys);
        cursor = result.list_complete ? null : result.cursor;
    } while (cursor);
    
    return keys;
}

const SCHEDULE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 дней

// Определяет дату, по которой проверяется возраст расписания/метаданных
function getScheduleReferenceDate(fileName, metadata) {
    const dateCandidates = [
        metadata?.saved_at,
        metadata?.downloaded_at,
        metadata?.comment_date,
        metadata?.commentDate,
        metadata?.date
    ];

    for (const value of dateCandidates) {
        if (!value) continue;
        const date = new Date(value);
        if (!isNaN(date.getTime())) return date;
    }

    // Если дат в метаданных нет, берём последнюю дату из имени файла
    const dateMatches = [...String(fileName).matchAll(/(\d{1,2})[._](\d{1,2})[._](\d{4})/g)];
    if (dateMatches.length > 0) {
        const lastMatch = dateMatches[dateMatches.length - 1];
        return new Date(
            Number(lastMatch[3]),
            Number(lastMatch[2]) - 1,
            Number(lastMatch[1]),
            23, 59, 59, 999
        );
    }

    return null;
}

function parseIdFromKey(keyName, prefix) {
    const raw = keyName.slice(prefix.length);
    return /^-?\d+$/.test(raw) ? Number(raw) : raw;
}

// Класс для PDF кэша
class PDFCache {
    constructor(storage) {
        this.storage = storage;
    }

    async savePDF(fileName, pdfBuffer) {
        try {
            const key = this.generateCacheKey(fileName);
            const base64Data = arrayBufferToBase64(pdfBuffer);
            
            await this.storage.put(key, base64Data, {
                expirationTtl: 60 * 60 * 24 * 7 // 7 дней
            });
            
            console.log(`PDF cached: ${fileName}`);
            return true;
        } catch (error) {
            console.error('Error saving PDF to cache:', error);
            return false;
        }
    }

    async getPDF(fileName) {
        try {
            const key = this.generateCacheKey(fileName);
            const base64Data = await this.storage.get(key);
            
            if (base64Data) {
                const pdfBuffer = base64ToArrayBuffer(base64Data);
                console.log(`PDF retrieved from cache: ${fileName}`);
                return pdfBuffer;
            }
            
            return null;
        } catch (error) {
            console.error('Error getting PDF from cache:', error);
            return null;
        }
    }

    async deletePDF(fileName) {
        try {
            const key = this.generateCacheKey(fileName);
            await this.storage.delete(key);
            console.log(`PDF deleted from cache: ${fileName}`);
            return true;
        } catch (error) {
            console.error('Error deleting PDF from cache:', error);
            return false;
        }
    }

    async deleteCachedPDFs(fileName) {
        try {
            const list = await this.storage.list();
            let deletedCount = 0;
            
            for (const key in list.keys) {
                if (list.keys[key].name.includes(`_${fileName}`)) {
                    await this.storage.delete(list.keys[key].name);
                    deletedCount++;
                }
            }
            
            console.log(`Deleted ${deletedCount} cached PDFs for: ${fileName}`);
            return deletedCount;
        } catch (error) {
            console.error('Error deleting cached PDFs:', error);
            return 0;
        }
    }

    generateCacheKey(fileName) {
        const normalizedFileName = fileName.replace(/[^a-zA-Z0-9]/g, '_');
        return `pdf_${normalizedFileName}`;
    }
}

// Класс для хранения пользователей
export class UserStorage {
    constructor(env) {
        this.storage = env.USER_STORAGE;
    }

    async saveUser(userId, userData) {
        try {
            await this.storage.put(`user_${userId}`, JSON.stringify({
                ...userData,
                updated_at: new Date().toISOString()
            }));
            return true;
        } catch (error) {
            console.error('Error saving user:', error);
            return false;
        }
    }

    async getUser(userId) {
        try {
            const data = await this.storage.get(`user_${userId}`);
            return data ? JSON.parse(data) : null;
        } catch (error) {
            console.error('Error getting user:', error);
            return null;
        }
    }

    async getAllUsers() {
        try {
            const keys = await listAllKeys(this.storage);
            const users = [];
            
            for (const key of keys) {
                if (!key.name.startsWith('user_')) continue;
                
                try {
                    const data = await this.storage.get(key.name);
                    if (data) {
                        const user = JSON.parse(data);
                        if (user.user_id === undefined || user.user_id === null) {
                            user.user_id = parseIdFromKey(key.name, 'user_');
                        }
                        users.push(user);
                    }
                } catch (parseError) {
                    console.error(`Error reading user ${key.name}:`, parseError);
                }
            }
            
            return users;
        } catch (error) {
            console.error('Error getting all users:', error);
            return [];
        }
    }

    async getUsersWithAutoUpdates() {
        try {
            const users = await this.getAllUsers();
            return users
                .filter(user => user.auto_updates === true)
                .map(user => user.user_id || user.id);
        } catch (error) {
            console.error('Error getting users with auto updates:', error);
            return [];
        }
    }

    async deleteAllUsers() {
        try {
            const keys = await listAllKeys(this.storage);
            let count = 0;
            
            for (const key of keys) {
                if (key.name.startsWith('user_')) {
                    await this.storage.delete(key.name);
                    count++;
                }
            }
            
            return count;
        } catch (error) {
            console.error('Error deleting all users:', error);
            return 0;
        }
    }
}

// Класс для хранения групп
export class GroupStorage {
    constructor(env) {
        this.storage = env.GROUP_STORAGE;
    }

    async saveGroup(groupId, groupData) {
        try {
            await this.storage.put(`group_${groupId}`, JSON.stringify({
                ...groupData,
                updated_at: new Date().toISOString()
            }));
            return true;
        } catch (error) {
            console.error('Error saving group:', error);
            return false;
        }
    }

    async getGroup(groupId) {
        try {
            const data = await this.storage.get(`group_${groupId}`);
            return data ? JSON.parse(data) : null;
        } catch (error) {
            console.error('Error getting group:', error);
            return null;
        }
    }

    async getAllGroups() {
        try {
            const keys = await listAllKeys(this.storage);
            const groups = [];
            
            for (const key of keys) {
                if (!key.name.startsWith('group_')) continue;
                
                try {
                    const data = await this.storage.get(key.name);
                    if (data) {
                        const group = JSON.parse(data);
                        if (group.group_id === undefined || group.group_id === null) {
                            group.group_id = parseIdFromKey(key.name, 'group_');
                        }
                        groups.push(group);
                    }
                } catch (parseError) {
                    console.error(`Error reading group ${key.name}:`, parseError);
                }
            }
            
            return groups;
        } catch (error) {
            console.error('Error getting all groups:', error);
            return [];
        }
    }

    async getGroupsWithAutoUpdates() {
        try {
            const groups = await this.getAllGroups();
            return groups
                .filter(group => group.auto_updates === true)
                .map(group => group.group_id || group.id);
        } catch (error) {
            console.error('Error getting groups with auto updates:', error);
            return [];
        }
    }

    async deleteAllGroups() {
        try {
            const keys = await listAllKeys(this.storage);
            let count = 0;
            
            for (const key of keys) {
                if (key.name.startsWith('group_')) {
                    await this.storage.delete(key.name);
                    count++;
                }
            }
            
            return count;
        } catch (error) {
            console.error('Error deleting all groups:', error);
            return 0;
        }
    }
}

// Класс для хранения расписаний
export class ScheduleStorage {
    constructor(env) {
        this.storage = env.SCHEDULE_STORAGE;
        this.metadata = env.METADATA_STORAGE;
        this.pdfCache = new PDFCache(env.PDF_CACHE);
    }

    async saveSchedule(fileName, fileBuffer, metadata, pdfConverter = null) {
        try {
            // Конвертируем ArrayBuffer в base64 для хранения в KV
            const base64Data = arrayBufferToBase64(fileBuffer);
            
            // Сохраняем файл в KV
            await this.storage.put(`file_${fileName}`, base64Data);
            
            // Кэшируем PDF файл
            if (pdfConverter) {
                console.log(`Caching PDF for: ${fileName}`);
                await this.cachePDF(fileName, fileBuffer, pdfConverter);
            }
            
            // Сохраняем метаданные с временем комментария
            await this.metadata.put(fileName, JSON.stringify({
                ...metadata,
                saved_at: new Date().toISOString(),
                file_name: fileName,
                // Добавляем время комментария из ВК
                comment_date: metadata.commentDate, // время когда был выложен комментарий
                comment_id: metadata.commentId      // ID комментария
            }));
            
            return true;
        } catch (error) {
            console.error('Error saving schedule:', error);
            return false;
        }
    }

    async cachePDF(fileName, fileBuffer, pdfConverter) {
        try {
            console.log(`Converting to PDF: ${fileName}`);
            const pdfBuffer = await pdfConverter.convertExcelToPDF(fileBuffer, fileName);
            
            if (pdfBuffer) {
                await this.pdfCache.savePDF(fileName, pdfBuffer);
                console.log(`Cached PDF: ${fileName}`);
                return true;
            }
            
            return false;
        } catch (error) {
            console.error('Error caching PDF:', error);
            return false;
        }
    }

    async getSchedule(fileName) {
        try {
            const base64Data = await this.storage.get(`file_${fileName}`);
            if (!base64Data) return null;

            const fileBuffer = base64ToArrayBuffer(base64Data);
            const metadata = await this.metadata.get(fileName);
            
            return {
                file: fileBuffer,
                metadata: metadata ? JSON.parse(metadata) : null
            };
        } catch (error) {
            console.error('Error getting schedule:', error);
            return null;
        }
    }

    // Добавляем метод для проверки полноты данных
    async hasCompleteSchedule(fileName) {
        try {
            const base64Data = await this.storage.get(`file_${fileName}`);
            const metadata = await this.metadata.get(fileName);
            
            // Файл считается полным только если есть и файл, и метаданные с временем комментария
            return base64Data && metadata && JSON.parse(metadata).comment_date;
        } catch (error) {
            console.error('Error checking complete schedule:', error);
            return false;
        }
    }

    // Добавляем метод для получения времени комментария
    async getCommentDate(fileName) {
        try {
            const metadata = await this.metadata.get(fileName);
            if (metadata) {
                const meta = JSON.parse(metadata);
                return meta.comment_date ? new Date(meta.comment_date) : null;
            }
            return null;
        } catch (error) {
            console.error('Error getting comment date:', error);
            return null;
        }
    }

    async getSchedulePDF(fileName, pdfConverter = null) {
        try {
            console.log(`🔍 Getting PDF for: ${fileName}`);
            
            // 1. Сначала проверяем кэш PDF
            const cachedPDF = await this.pdfCache.getPDF(fileName);
            if (cachedPDF) {
                console.log(`✅ Using cached PDF for: ${fileName}`);
                return cachedPDF;
            }

            // 2. Если нет в кэше, конвертируем на лету
            console.log(`🔄 Converting to PDF on the fly: ${fileName}`);
            const scheduleData = await this.getSchedule(fileName);
            if (!scheduleData || !pdfConverter) {
                return null;
            }

            const pdfBuffer = await pdfConverter.convertExcelToPDF(scheduleData.file, fileName);
            if (pdfBuffer) {
                // Сохраняем в кэш PDF для будущего использования
                await this.pdfCache.savePDF(fileName, pdfBuffer);
                return pdfBuffer;
            }

            return null;
        } catch (error) {
            console.error(`💥 Error getting schedule PDF:`, error);
            return null;
        }
    }

    async getAllSchedules() {
        try {
            const keys = await listAllKeys(this.storage);
            const schedules = [];
            
            for (const key of keys) {
                if (key.name.startsWith('file_')) {
                    const fileName = key.name.replace('file_', '');
                    const scheduleData = await this.getSchedule(fileName);
                    if (scheduleData) {
                        schedules.push({
                            fileName: fileName,
                            ...scheduleData
                        });
                    }
                }
            }
            
            return schedules;
        } catch (error) {
            console.error('Error getting all schedules:', error);
            return [];
        }
    }

    async deleteOldSchedules() {
        const now = new Date();
        let deletedSchedules = 0;

        try {
            const keys = await listAllKeys(this.storage);

            for (const key of keys) {
                if (!key.name.startsWith('file_')) continue;

                const fileName = key.name.slice('file_'.length);
                try {
                    const metadataRaw = await this.metadata.get(fileName);
                    let metadata = null;
                    if (metadataRaw) {
                        try {
                            metadata = JSON.parse(metadataRaw);
                        } catch (parseError) {
                            console.error(`Error parsing metadata for ${fileName}:`, parseError);
                        }
                    }

                    const referenceDate = getScheduleReferenceDate(fileName, metadata);
                    if (!referenceDate || isNaN(referenceDate.getTime())) {
                        continue;
                    }

                    if (now.getTime() - referenceDate.getTime() > SCHEDULE_MAX_AGE_MS) {
                        await this.storage.delete(key.name);
                        await this.metadata.delete(fileName);
                        await this.pdfCache.deletePDF(fileName);
                        deletedSchedules++;
                        console.log(`Deleted old schedule: ${fileName}`);
                    }
                } catch (fileError) {
                    console.error(`Error cleaning up schedule ${fileName}:`, fileError);
                }
            }
        } catch (error) {
            console.error('Error deleting old schedules:', error);
        }

        const deletedMetadata = await this.deleteOldMetadata();

        return { deletedSchedules, deletedMetadata };
    }

    async deleteOldMetadata() {
        const now = new Date();
        let deletedMetadata = 0;

        try {
            const keys = await listAllKeys(this.metadata);

            for (const key of keys) {
                try {
                    const metadataRaw = await this.metadata.get(key.name);
                    let metadata = null;
                    if (metadataRaw) {
                        try {
                            metadata = JSON.parse(metadataRaw);
                        } catch (parseError) {
                            console.error(`Error parsing metadata for ${key.name}:`, parseError);
                        }
                    }

                    const referenceDate = getScheduleReferenceDate(key.name, metadata);
                    if (!referenceDate || isNaN(referenceDate.getTime())) {
                        continue;
                    }

                    if (now.getTime() - referenceDate.getTime() > SCHEDULE_MAX_AGE_MS) {
                        await this.metadata.delete(key.name);
                        await this.pdfCache.deletePDF(key.name);
                        deletedMetadata++;
                        console.log(`Deleted old metadata: ${key.name}`);
                    }
                } catch (metadataError) {
                    console.error(`Error cleaning up metadata ${key.name}:`, metadataError);
                }
            }
        } catch (error) {
            console.error('Error deleting old metadata:', error);
        }

        return deletedMetadata;
    }

    async deleteAllSchedules() {
        try {
            const list = await this.storage.list();
            let count = 0;
            
            for (const key in list.keys) {
                if (list.keys[key].name.startsWith('file_')) {
                    await this.storage.delete(list.keys[key].name);
                    count++;
                }
            }
            
            // Очищаем метаданные
            const metadataList = await this.metadata.list();
            for (const key in metadataList.keys) {
                await this.metadata.delete(metadataList.keys[key].name);
            }
            
            return count;
        } catch (error) {
            console.error('Error deleting all schedules:', error);
            return 0;
        }
    }

    async clearAllCache() {
        try {
            let deletedCount = 0;
            
            // Очищаем PDF кэш через PDFCache класс
            const pdfList = await this.pdfCache.storage.list();
            for (const key in pdfList.keys) {
                if (pdfList.keys[key].name.startsWith('pdf_')) {
                    await this.pdfCache.storage.delete(pdfList.keys[key].name);
                    deletedCount++;
                }
            }
            
            console.log(`Cleared all cache: ${deletedCount} PDF files deleted`);
            return deletedCount;
            
        } catch (error) {
            console.error('Error clearing all cache:', error);
            return 0;
        }
    }
}