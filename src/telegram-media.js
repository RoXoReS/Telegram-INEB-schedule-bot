/**
 * Отправляет несколько фото одним сообщением (альбомом) через Telegram Bot API sendMediaGroup.
 * photos: [{ buffer, contentType, fileName, caption }]
 */
export async function sendTelegramPhotoAlbum(botToken, chatId, photos) {
    const url = `https://api.telegram.org/bot${botToken}/sendMediaGroup`;

    try {
        if (!Array.isArray(photos) || photos.length === 0) {
            throw new Error('Photo album is empty');
        }

        const formData = new FormData();
        formData.append('chat_id', chatId.toString());

        const media = photos.map((photo, index) => {
            if (!photo?.buffer || photo.buffer.byteLength === 0) {
                throw new Error(`Photo buffer is empty (part ${index + 1})`);
            }
            return {
                type: 'photo',
                media: `attach://photo${index}`,
                caption: photo.caption || '',
                parse_mode: 'HTML'
            };
        });
        formData.append('media', JSON.stringify(media));

        photos.forEach((photo, index) => {
            const extension = String(photo.fileName || '').toLowerCase().endsWith('.jpg') ? 'jpg' : 'png';
            const mimeType = photo.contentType || (extension === 'jpg' ? 'image/jpeg' : 'image/png');
            const blob = new Blob([photo.buffer], { type: mimeType });
            formData.append(`photo${index}`, blob, photo.fileName || `photo${index + 1}.${extension}`);
        });

        const response = await fetch(url, {
            method: 'POST',
            body: formData
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('❌ Telegram MediaGroup API error:', errorText);
            return false;
        }

        return true;
    } catch (error) {
        console.error('💥 Error sending photo album:', error);
        return false;
    }
}
