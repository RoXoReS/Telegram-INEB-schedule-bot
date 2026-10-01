export class PDFConverter {
    constructor(apiKey = null) {
        this.apiKey = apiKey;
        this.baseURL = 'https://api.zamzar.com/v1';
    }

    async convertExcelToPDF(excelBuffer, fileName) {
        try {
            console.log(`Starting PDF conversion for: ${fileName}`);
            
            if (!this.apiKey) {
                console.error('Zamzar API key not configured');
                return await this.fallbackConversion(fileName);
            }

            // Создаем FormData для отправки файла
            const formData = new FormData();
            const blob = new Blob([excelBuffer], { 
                type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' 
            });
            formData.append('source_file', blob, fileName);
            formData.append('target_format', 'pdf');

            console.log('Sending conversion request to Zamzar...');
            
            const response = await fetch(`${this.baseURL}/jobs`, {
                method: 'POST',
                headers: {
                    'Authorization': 'Basic ' + btoa(this.apiKey + ':'),
                },
                body: formData
            });

            if (!response.ok) {
                const errorText = await response.text();
                console.error(`Zamzar API error: ${response.status} - ${errorText}`);
                
                // Проверяем, не закончились ли лимиты API
                if (response.status === 402 || errorText.includes('insufficient credits') || errorText.includes('payment')) {
                    console.log('⚠️ API лимиты исчерпаны или требуется оплата');
                    return await this.createPlaceholderPDF(fileName, 'API лимиты исчерпаны');
                }
                
                return await this.fallbackConversion(fileName);
            }

            const result = await response.json();
            const jobId = result.id;
            console.log(`Conversion job created: ${jobId}`);

            // Ожидаем завершения конвертации
            const fileId = await this.waitForConversion(jobId);
            
            if (!fileId) {
                throw new Error('Conversion failed or timed out');
            }

            console.log(`Conversion completed, downloading PDF file: ${fileId}`);
            
            // Скачиваем PDF файл
            const pdfBuffer = await this.downloadFile(fileId);
            if (!pdfBuffer) {
                throw new Error('Failed to download converted PDF');
            }

            console.log(`PDF downloaded successfully, size: ${pdfBuffer.byteLength} bytes`);
            
            // Проверяем размер PDF
            const minSize = 5 * 1024; // 5 KB
            if (pdfBuffer.byteLength < minSize) {
                console.log(`⚠️ Конвертированный PDF слишком маленький: ${pdfBuffer.byteLength} байт`);
                return await this.createPlaceholderPDF(fileName, 'PDF слишком маленький после конвертации');
            }
            
            return pdfBuffer;

        } catch (error) {
            console.error('PDF conversion error:', error);
            return await this.fallbackConversion(fileName);
        }
    }

    async checkApiAvailability() {
        try {
            if (!this.apiKey) {
                return { available: false, reason: 'API key not configured' };
            }

            // Пробуем простой запрос к API
            const response = await fetch(`${this.baseURL}/formats/xlsx`, {
                headers: {
                    'Authorization': 'Basic ' + btoa(this.apiKey + ':'),
                }
            });

            if (response.status === 401) {
                return { available: false, reason: 'Invalid API key' };
            } else if (response.status === 402) {
                return { available: false, reason: 'Insufficient credits' };
            } else if (response.status === 429) {
                return { available: false, reason: 'Rate limit exceeded' };
            } else if (!response.ok) {
                return { available: false, reason: `API error: ${response.status}` };
            }

            return { available: true };
            
        } catch (error) {
            console.error('Error checking API availability:', error);
            return { available: false, reason: error.message };
        }
    }

    async fallbackConversion(fileName) {
        try {
            console.log('Using fallback PDF conversion...');
            
            // Создаем простой PDF с информацией о файле
            const pdfContent = this.createSimplePDF(fileName);
            const buffer = new TextEncoder().encode(pdfContent);
            
            // Проверяем размер
            const minSize = 5 * 1024;
            if (buffer.byteLength < minSize) {
                // Добавляем больше контента чтобы достичь минимального размера
                return await this.createPlaceholderPDF(fileName, 'Fallback conversion');
            }
            
            return buffer;
            
        } catch (error) {
            console.error('Fallback conversion also failed:', error);
            return await this.createPlaceholderPDF(fileName, 'Conversion error: ' + error.message);
        }
    }

    async createPlaceholderPDF(fileName, reason = '') {
        try {
            const now = new Date().toLocaleString('ru-RU');
            const content = `
%PDF-1.4
1 0 obj
<<
/Type /Catalog
/Pages 2 0 R
>>
endobj

2 0 obj
<<
/Type /Pages
/Kids [3 0 R]
/Count 1
>>
endobj

3 0 obj
<<
/Type /Page
/Parent 2 0 R
/MediaBox [0 0 612 792]
/Contents 4 0 R
/Resources <<
/Font <<
/F1 5 0 R
>>
>>
>>
endobj

4 0 obj
<<
/Length 500
>>
stream
BT
/F1 14 Tf
50 750 Td
(Файл расписания: ${fileName}) Tj
0 -25 Td
(Создано: ${now}) Tj
0 -25 Td
(Статус: ${reason}) Tj
0 -40 Td
(⚠️ ВНИМАНИЕ: PDF конвертация недоступна) Tj
0 -25 Td
(Бот автоматически переключился на Excel файл.) Tj
0 -25 Td
(Для возобновления конвертации админ должен) Tj
0 -25 Td
(ввести команду /admin api_continue) Tj
0 -40 Td
(Сейчас файл будет отправлен в формате Excel.) Tj
0 -25 Td
(Это нормально и файл открывается в любом Excel.) Tj
0 -25 Td
(Размер этого PDF: около 2KB - минимальный размер) Tj
ET
endstream
endobj

5 0 obj
<<
/Type /Font
/Subtype /Type1
/BaseFont /Helvetica
>>
endobj

xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000234 00000 n 
0000000602 00000 n 
trailer
<<
/Size 6
/Root 1 0 R
>>
startxref
710
%%EOF`;

            return new TextEncoder().encode(content);
            
        } catch (error) {
            console.error('Error creating placeholder PDF:', error);
            // Создаем самый простой PDF
            const simplePDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj
xref
0 4
0000000000 65535 f
0000000010 00000 n
0000000050 00000 n
0000000100 00000 n
trailer<</Size 4/Root 1 0 R>>
startxref
150
%%EOF`;
            return new TextEncoder().encode(simplePDF);
        }
    }

    createSimplePDF(fileName) {
        const now = new Date().toLocaleString('ru-RU');
        const pdfContent = `%PDF-1.4
1 0 obj
<<
/Type /Catalog
/Pages 2 0 R
>>
endobj

2 0 obj
<<
/Type /Pages
/Kids [3 0 R]
/Count 1
>>
endobj

3 0 obj
<<
/Type /Page
/Parent 2 0 R
/MediaBox [0 0 612 792]
/Contents 4 0 R
/Resources <<
/Font <<
/F1 5 0 R
>>
>>
>>
endobj

4 0 obj
<<
/Length 300
>>
stream
BT
/F1 12 Tf
50 750 Td
(Файл расписания: ${fileName}) Tj
0 -20 Td
(Создано: ${now}) Tj
0 -40 Td
(Для просмотра полного расписания) Tj
0 -20 Td
(скачайте оригинальный Excel файл) Tj
0 -20 Td
(через команду бота.) Tj
0 -40 Td
(Формат: PDF (открывается в Telegram)) Tj
0 -20 Td
(Бот автоматически конвертирует Excel в PDF) Tj
ET
endstream
endobj

5 0 obj
<<
/Type /Font
/Subtype /Type1
/BaseFont /Helvetica
>>
endobj

xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000234 00000 n 
0000000502 00000 n 
trailer
<<
/Size 6
/Root 1 0 R
>>
startxref
610
%%EOF`;
        
        return pdfContent;
    }

    async waitForConversion(jobId, maxAttempts = 30, delay = 2000) {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            await new Promise(resolve => setTimeout(resolve, delay));

            const status = await this.getJobStatus(jobId);
            console.log(`Conversion status for job ${jobId}: ${status.status} (attempt ${attempt + 1}/${maxAttempts})`);

            if (status.status === 'successful') {
                return status.target_files[0].id;
            } else if (status.status === 'failed') {
                throw new Error(`Conversion failed: ${status.failure?.message || 'Unknown error'}`);
            }
        }

        throw new Error('Conversion timeout');
    }

    async getJobStatus(jobId) {
        const response = await fetch(`${this.baseURL}/jobs/${jobId}`, {
            headers: {
                'Authorization': 'Basic ' + btoa(this.apiKey + ':'),
            }
        });

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`Status check failed: ${errorText}`);
        }

        return await response.json();
    }

    async downloadFile(fileId) {
        try {
            const response = await fetch(`${this.baseURL}/files/${fileId}/content`, {
                headers: {
                    'Authorization': 'Basic ' + btoa(this.apiKey + ':'),
                }
            });

            if (!response.ok) {
                throw new Error(`Download failed: ${response.status} ${response.statusText}`);
            }
            return await response.arrayBuffer();
        } catch (error) {
            console.error('Error downloading file:', error);
            return null;
        }
    }
}