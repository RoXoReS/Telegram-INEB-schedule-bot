// src/vk-client.js
export class VKClient {
    constructor(accessToken, options = {}) {
        this.accessToken = accessToken;
        this.baseURL = 'https://api.vk.com/method';
        this.version = options.version || '5.131';
        this.downloadCache = new Map();
        this.userAgent = options.userAgent
            || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
        // Как в боте — 3 попытки. VK рандомно отдаёт файл, retry повышает шанс.
        this.maxRetries = options.maxRetries ?? 3;
        this.retryDelayMs = options.retryDelayMs ?? 3000;
    }

    async makeRequest(method, params = {}) {
        const url = new URL(`${this.baseURL}/${method}`);
        url.search = new URLSearchParams({
            ...params,
            access_token: this.accessToken,
            v: this.version
        }).toString();

        try {
            const response = await fetch(url.toString());
            const data = await response.json();

            if (data.error) {
                console.error('[VK] API Error:', data.error);
                return null;
            }
            return data.response;
        } catch (error) {
            console.error('[VK] Request Error:', error);
            return null;
        }
    }

    async getGroupWall(groupId, count = 20) {
        return await this.makeRequest('wall.get', {
            owner_id: groupId,
            count: count,
            filter: 'owner'
        });
    }

    async getPinnedPost(groupId) {
        const wall = await this.getGroupWall(groupId, 10);
        if (!wall || !wall.items) return null;

        return wall.items.find(post => post.is_pinned) || null;
    }

    async findScheduleAnnouncementPost(groupId) {
        try {
            console.log('[VK] Looking for schedule announcement post...');

            const wall = await this.getGroupWall(groupId, 20);
            if (!wall || !wall.items) {
                console.log('[VK] No wall posts found');
                return null;
            }

            const keywords = [
                '‼Внимание, студенты!!!',
                'Доступно новое расписание',
                '‼Внимание, студенты!!! Доступно новое расписание',
                'новое расписание'
            ];

            for (const post of wall.items) {
                const text = post.text || '';
                const hasKeyword = keywords.some(keyword =>
                    text.toLowerCase().includes(keyword.toLowerCase())
                );

                if (hasKeyword) {
                    console.log(`[VK] ✅ Found schedule announcement post: ID ${post.id}`);
                    return post;
                }
            }

            console.log('[VK] ❌ No schedule announcement post found');
            return null;

        } catch (error) {
            console.error('[VK] Error finding schedule announcement post:', error);
            return null;
        }
    }

    async getPostComments(ownerId, postId, count = 100) {
        return await this.makeRequest('wall.getComments', {
            owner_id: ownerId,
            post_id: postId,
            count: count,
            extended: 0
        });
    }

    async getCommentsWithAttachments(ownerId, postId) {
        const comments = await this.getPostComments(ownerId, postId);
        if (!comments || !comments.items) return [];

        return comments.items.filter(comment =>
            comment.attachments && comment.attachments.length > 0
        );
    }

    // ============================================================
    //  СПИСОК ФАЙЛОВ БЕЗ СКАЧИВАНИЯ
    // ============================================================

    async listScheduleFiles(groupId) {
        console.log(`[VK] 🔍 Listing schedule files in group: ${groupId}`);

        this.downloadCache.clear();

        let files = await this.#collectFilesFromPinned(groupId);

        if (files.length === 0) {
            console.log('[VK] No files in pinned post, checking announcement post...');
            files = await this.#collectFilesFromAnnouncement(groupId);
        }

        console.log(`[VK] 📊 Found ${files.length} schedule files (metadata only)`);
        return files;
    }

    async #collectFilesFromPinned(groupId) {
        const pinnedPost = await this.getPinnedPost(groupId);
        if (!pinnedPost) {
            console.log('[VK] No pinned post found');
            return [];
        }
        console.log(`[VK] 📌 Found pinned post: ${pinnedPost.id}`);
        return this.#extractFileList(groupId, pinnedPost.id);
    }

    async #collectFilesFromAnnouncement(groupId) {
        const post = await this.findScheduleAnnouncementPost(groupId);
        if (!post) {
            console.log('[VK] No announcement post found');
            return [];
        }
        console.log(`[VK] 📢 Found announcement post: ${post.id}`);
        return this.#extractFileList(groupId, post.id);
    }

    async #extractFileList(groupId, postId) {
        const comments = await this.getCommentsWithAttachments(groupId, postId);
        console.log(`[VK] Found ${comments.length} comments with attachments in post ${postId}`);

        const out = [];

        for (const comment of comments) {
            for (const attachment of comment.attachments) {
                if (attachment.type !== 'doc') continue;

                const doc = attachment.doc;
                const fileName = doc.title || '';

                if (!fileName.toLowerCase().endsWith('.xlsx') &&
                    !fileName.toLowerCase().endsWith('.xls')) {
                    continue;
                }

                out.push({
                    fileName: fileName,
                    url: doc.url,
                    size: doc.size,
                    commentId: comment.id,
                    commentDate: new Date(comment.date * 1000).toISOString(),
                    commentTimestamp: comment.date * 1000
                });

                console.log(`[VK] 📄 Found Excel: ${fileName} (${doc.size} bytes)`);
            }
        }

        return out;
    }

    // ============================================================
    //  СКАЧИВАНИЕ — КАК В БОТЕ (redirect: 'follow')
    // ============================================================

    async downloadFile(url) {
        if (this.downloadCache.has(url)) {
            console.log('[VK] Using cached file');
            return this.downloadCache.get(url);
        }

        let lastError = null;

        for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
            try {
                const buffer = await this._downloadOnce(url);
                this.downloadCache.set(url, buffer);
                return buffer;
            } catch (error) {
                lastError = error;
                console.log(`[VK] Attempt ${attempt}/${this.maxRetries} failed: ${error.message}`);

                // Hard fail — только если реально нет смысла в retry
                const msg = error.message || '';
                const isHardFail =
                    msg.includes('Too many subrequests') ||
                    msg.includes('Failed to resolve doc URL');

                if (isHardFail) {
                    console.log('[VK] Hard fail — no retry');
                    throw error;
                }

                if (attempt < this.maxRetries) {
                    const delay = this.retryDelayMs * attempt;
                    console.log(`[VK] Retrying in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                }
            }
        }

        console.error(`[VK] All ${this.maxRetries} attempts failed for ${url}`);
        throw lastError;
    }

    /**
     * Одна попытка скачивания.
     * `redirect: 'follow'` — как в рабочем боте. VK рандомно отдаёт файл,
     * поэтому несколько попыток с паузами имеют смысл.
     */
    async _downloadOnce(url) {
        let downloadUrl = url;

        if (url.includes('vk.com/doc') || url.includes('vk.ru/doc')) {
            console.log('[VK] Detected doc URL, resolving via API...');
            const docIdMatch = url.match(/doc(-?\d+)_(\d+)/);
            if (!docIdMatch) {
                throw new Error('Cannot parse doc ID from URL');
            }

            const [, ownerId, docId] = docIdMatch;
            const docInfo = await this.makeRequest('docs.getById', {
                docs: `${ownerId}_${docId}`
            });

            if (!docInfo || !docInfo[0] || !docInfo[0].url) {
                throw new Error('Failed to resolve doc URL via API');
            }

            downloadUrl = docInfo[0].url;
            console.log('[VK] Resolved CDN URL:', downloadUrl.substring(0, 100) + '...');
        }

        console.log('[VK] Downloading from CDN (follow redirects)...');
        const response = await fetch(downloadUrl, {
            headers: {
                'User-Agent': this.userAgent,
                'Accept': 'application/octet-stream, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, */*',
                'Referer': 'https://vk.com/'
            },
            redirect: 'follow'
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('text/html')) {
            throw new Error('Received HTML instead of file — VK protection');
        }

        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength < 1000) {
            throw new Error(`File too small: ${arrayBuffer.byteLength} bytes`);
        }

        console.log(`[VK] ✅ File downloaded, size: ${arrayBuffer.byteLength} bytes`);
        return arrayBuffer;
    }

    // ============================================================
    //  DEPRECATED (оставлен на всякий случай)
    // ============================================================

    async findScheduleFiles(groupId, options = {}) {
        const { maxFiles = 5, delayMs = 3000 } = options;

        let files = await this.listScheduleFiles(groupId);
        if (files.length > maxFiles) files = files.slice(0, maxFiles);

        const result = [];
        for (const f of files) {
            try {
                const buffer = await this.downloadFile(f.url);
                result.push({ ...f, fileBuffer: buffer });
                await new Promise(r => setTimeout(r, delayMs));
            } catch (e) {
                console.error(`[VK] Download failed: ${f.fileName} — ${e.message}`);
            }
        }

        return result;
    }

    parseEducationTypeFromFileName(fileName) {
        const lowerName = fileName.toLowerCase();
        if (lowerName.includes('спо') || lowerName.includes('spo')) {
            return 'СПО';
        } else if (lowerName.includes('во') || lowerName.includes('vo') || lowerName.includes('высшее')) {
            return 'ВО';
        }
        return null;
    }
}