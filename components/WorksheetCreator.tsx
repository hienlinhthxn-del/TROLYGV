import React, { useState, useEffect, useRef } from 'react';
import { generateWorksheetContentDetailed, geminiService, FilePart } from '../services/geminiService';
import { convertPdfToImages } from '../services/pdfService';
import { exportWorksheetToDocx } from '../docxHelper';

interface WorksheetQuestion {
    id: string;
    type: string;
    question: string;
    imagePrompt?: string;
    imageUrl?: string;
    options?: string[];
    answer?: string;
    numbers?: string[];
    pairs?: string[][];
}

interface Worksheet {
    id?: string;
    title: string;
    subject: string;
    questions: WorksheetQuestion[];
    readingPassage?: string;
    lastModified?: string;
}

const WorksheetCreator: React.FC = () => {
    const [topic, setTopic] = useState('');
    const [subject, setSubject] = useState('Toán');
    const [sampleImage, setSampleImage] = useState<string | null>(null);
    const [samplePdf, setSamplePdf] = useState<{ name: string; data: string; size: number } | null>(null);
    const [history, setHistory] = useState<Worksheet[]>([]);
    const [showHistory, setShowHistory] = useState(false);
    const [autoGenerateImages, setAutoGenerateImages] = useState(true);
    const [imageProgress, setImageProgress] = useState({ current: 0, total: 0 });
    const [activeImageIndexes, setActiveImageIndexes] = useState<number[]>([]);

    // Hạng mục cấu trúc câu hỏi chi tiết
    const [config, setConfig] = useState({
        mcq: 2,
        tf: 1,
        fill: 1,
        match: 0,
        essay: 1,
        arrange: 1,
        circle: 2,
        compare: 1,
        reading: 0
    });

    const [worksheet, setWorksheet] = useState<Worksheet | null>(null);
    const worksheetRef = useRef<Worksheet | null>(null);
    const [isGenerating, setIsGenerating] = useState(false);
    const [isGeneratingImages, setIsGeneratingImages] = useState(false);
    const [progress, setProgress] = useState('');
    const forceStopRef = useRef(false);

    useEffect(() => {
        worksheetRef.current = worksheet;
    }, [worksheet]);

    const subjects = ['Toán', 'Tiếng Việt', 'Tự nhiên & Xã hội', 'Đạo đức', 'Âm nhạc', 'Mỹ thuật'];

    // Xử lý dán ảnh mẫu trực tiếp
    useEffect(() => {
        const handlePaste = (e: ClipboardEvent) => {
            const items = e.clipboardData?.items;
            if (!items) return;

            for (let i = 0; i < items.length; i++) {
                if (items[i].type.indexOf('image') !== -1) {
                    const file = items[i].getAsFile();
                    if (file) {
                        e.preventDefault();
                        const reader = new FileReader();
                        reader.onload = (re) => setSampleImage(re.target?.result as string);
                        reader.readAsDataURL(file);
                    }
                }
            }
        };
        document.addEventListener('paste', handlePaste);
        return () => document.removeEventListener('paste', handlePaste);
    }, []);

    useEffect(() => {
        try {
            const saved = localStorage.getItem('worksheet_history');
            if (saved) {
                const parsed = JSON.parse(saved);
                if (Array.isArray(parsed)) setHistory(parsed);
            }
        } catch (e) {
            console.warn('Không thể đọc lịch sử phiếu học tập:', e);
            localStorage.removeItem('worksheet_history');
        }
    }, []);

    const persistHistorySafely = (items: Worksheet[]) => {
        try {
            localStorage.setItem('worksheet_history', JSON.stringify(items.slice(0, 10)));
        } catch {
            try {
                // Nếu vượt quá bộ nhớ localStorage (5MB) do ảnh base64 nặng, lược bỏ ảnh base64 ở các phiếu cũ
                const lightItems = items.slice(0, 10).map((item, idx) => ({
                    ...item,
                    questions: (item.questions || []).map(q => ({
                        ...q,
                        imageUrl: idx === 0 && q.imageUrl && q.imageUrl.length < 150000
                            ? q.imageUrl
                            : (q.imageUrl?.startsWith('data:') ? undefined : q.imageUrl)
                    }))
                }));
                localStorage.setItem('worksheet_history', JSON.stringify(lightItems));
            } catch (e2) {
                console.warn('Bộ nhớ trình duyệt đã đầy, chỉ lưu lịch sử trong phiên hiện tại:', e2);
            }
        }
    };

    const saveToHistory = (ws: Worksheet) => {
        if (!ws) return;
        try {
            const updatedWs: Worksheet = {
                ...ws,
                id: ws.id || Date.now().toString(),
                lastModified: new Date().toISOString()
            };
            setHistory(prev => {
                const newHistory = [updatedWs, ...prev.filter(h => h.id !== updatedWs.id)].slice(0, 20);
                persistHistorySafely(newHistory);
                return newHistory;
            });
        } catch (e) {
            console.warn('Lỗi khi lưu lịch sử:', e);
        }
    };

    const handleDeleteFromHistory = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        if (window.confirm('Bạn có chắc muốn xóa phiếu này khỏi lịch sử?')) {
            const updated = history.filter(h => h.id !== id);
            setHistory(updated);
            persistHistorySafely(updated);
        }
    };

    const handleRenameFromHistory = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        const item = history.find(h => h.id === id);
        if (!item) return;
        const newName = prompt('Nhập tên mới cho phiếu học tập:', item.title);
        if (newName && newName.trim() !== '') {
            const updated = history.map(h => h.id === id ? { ...h, title: newName.trim() } : h);
            setHistory(updated);
            persistHistorySafely(updated);
        }
    };

    const handlePdfUpload = (file: File) => {
        const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
        if (!isPdf) {
            alert('Vui lòng chọn tệp có định dạng PDF (.pdf)!');
            return;
        }
        if (file.size > 20 * 1024 * 1024) {
            alert('Tệp PDF quá lớn (tối đa 20MB). Vui lòng chọn tệp nhỏ hơn!');
            return;
        }
        const reader = new FileReader();
        reader.onload = (re) => {
            const result = re.target?.result as string;
            const base64 = result?.includes(',') ? result.split(',')[1] : result;
            if (base64) {
                setSamplePdf({
                    name: file.name,
                    data: base64,
                    size: file.size
                });
            }
        };
        reader.readAsDataURL(file);
    };

    const handleGenerate = async () => {
        if (!topic.trim() && !sampleImage && !samplePdf) {
            alert('Vui lòng nhập chủ đề, tải lên ảnh mẫu hoặc thêm tệp PDF!');
            return;
        }

        const total = Object.values(config).reduce((a: number, b: number) => a + b, 0);
        if (total === 0) {
            alert('Vui lòng chọn ít nhất 1 câu hỏi!');
            return;
        }

        setIsGenerating(true);
        setProgress(samplePdf ? 'Đang đọc tệp PDF mẫu và chuẩn bị nội dung...' : 'Đang đọc tài liệu mẫu và tạo nội dung câu hỏi...');

        try {
            const fileParts: FilePart[] = [];

            if (sampleImage) {
                const mimeMatch = sampleImage.match(/^data:([^;]+);base64,/);
                const imgMime = mimeMatch ? mimeMatch[1] : 'image/png';
                const imgData = sampleImage.includes(',') ? sampleImage.split(',')[1] : sampleImage;
                fileParts.push({ inlineData: { data: imgData, mimeType: imgMime } });
            }

            if (samplePdf) {
                try {
                    const pdfImages = await convertPdfToImages(samplePdf.data, 10);
                    if (pdfImages.length > 0) {
                        pdfImages.forEach((img) => {
                            fileParts.push({ inlineData: img.inlineData });
                        });
                    } else {
                        fileParts.push({ inlineData: { data: samplePdf.data, mimeType: 'application/pdf' } });
                    }
                } catch (pdfErr) {
                    console.warn('Chuyển PDF sang ảnh thất bại, gửi trực tiếp PDF cho AI:', pdfErr);
                    fileParts.push({ inlineData: { data: samplePdf.data, mimeType: 'application/pdf' } });
                }
                setProgress('Đã đọc xong tệp PDF! AI đang soạn câu hỏi...');
            }

            // Logic xử lý prompt: Nếu có ảnh hoặc PDF mẫu, yêu cầu AI học theo cấu trúc tài liệu mẫu nhưng tạo nội dung mới
            let effectiveTopic = topic;
            if (sampleImage || samplePdf) {
                const sourceLabel = sampleImage && samplePdf
                    ? `ẢNH MẪU VÀ TỆP PDF MẪU (${samplePdf.name})`
                    : samplePdf
                        ? `TỆP PDF MẪU (${samplePdf.name})`
                        : 'ẢNH MẪU';
                effectiveTopic = `HÃY TẠO PHIẾU BÀI TẬP MỚI DỰA TRÊN ${sourceLabel}.\n`;
                if (topic.trim()) effectiveTopic += `Chủ đề yêu cầu: "${topic}".\n`;
                effectiveTopic += `Yêu cầu quan trọng: Phân tích kỹ tài liệu đính kèm để hiểu nội dung, cấu trúc, dạng bài và độ khó. Sau đó tạo ra các câu hỏi MỚI HOÀN TOÀN (không chép lại nội dung cũ) có phong cách tương tự tài liệu mẫu${topic.trim() ? ` và phù hợp với chủ đề "${topic}"` : ''}.`;
            }

            const content = await generateWorksheetContentDetailed(
                effectiveTopic,
                subject,
                config,
                fileParts.length > 0 ? fileParts : undefined
            );
            if (forceStopRef.current) throw new Error('Yêu cầu đã bị dừng.');

            // Kiểm tra xem content có lỗi không
            if (content && content.error) {
                alert(`⚠️ ${content.error}\n\nVui lòng thử lại hoặc điều chỉnh yêu cầu.`);
                return;
            }

            // Kiểm tra xem có câu hỏi không
            if (!content || !content.questions || !Array.isArray(content.questions) || content.questions.length === 0) {
                alert("⚠️ AI không tạo được câu hỏi nào.\n\nGợi ý:\n1. Thử lại với chủ đề cụ thể hơn\n2. Giảm số lượng câu hỏi\n3. Kiểm tra kết nối mạng");
                return;
            }

            setWorksheet(content);
            if (autoGenerateImages) {
                setProgress('Câu hỏi đã xong! Đang vẽ hình minh họa...');
                try {
                    await generateImages(content);
                } catch (imgError: any) {
                    console.error('Lỗi khi vẽ ảnh:', imgError);
                    // Giữ lại worksheet ngay cả khi có lỗi vẽ ảnh
                    setProgress('⚠️ Vẽ ảnh có lỗi, nhưng phiếu vẫn được tạo. Bạn có thể vẽ lại sau!');
                    setTimeout(() => setProgress(''), 5000);
                }
            } else {
                setProgress('Tạo câu hỏi hoàn tất! Nhấn "🎨 Vẽ tất cả ảnh" để tạo hình minh họa.');
                setTimeout(() => setProgress(''), 5000);
            }
        } catch (error: any) {
            console.error('Lỗi khi tạo phiếu học tập:', error);
            const msg = error.message || "";
            if (msg.includes("429") || msg.toLowerCase().includes("quota") || msg.includes("resource_exhausted")) {
                alert("⚠️ Hết lượt sử dụng miễn phí (Quota Exceeded).\n\nVui lòng vào Cài đặt (🔑) để nhập API Key mới.");
                try { window.dispatchEvent(new Event('openApiSettings')); } catch { }
            } else if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
                alert("⚠️ Mô hình AI hiện tại không khả dụng (404). Hệ thống đã tự động đặt lại cấu hình. Vui lòng thử lại.");
                localStorage.removeItem('preferred_gemini_model');
                localStorage.removeItem('preferred_gemini_version');
            } else {
                alert(`Có lỗi xảy ra: ${msg || 'Lỗi không xác định'}. Thầy Cô vui lòng thử lại nhé!`);
            }
        } finally {
            setIsGenerating(false);
        }
    };

    const generateImages = async (ws: Worksheet) => {
        if (!ws || !ws.questions) return;
        
        try {
            setIsGeneratingImages(true);
            forceStopRef.current = false;

            const wsToGen: Worksheet = {
                ...ws,
                id: ws.id || Date.now().toString(),
                questions: [...ws.questions]
            };
            worksheetRef.current = wsToGen;
            setWorksheet(wsToGen);

            const pendingIndexes = wsToGen.questions
                .map((q, idx) => ({ q, idx }))
                .filter(({ q }) => !q.imageUrl || q.imageUrl === 'error')
                .map(({ idx }) => idx);

            if (pendingIndexes.length === 0) {
                setProgress('✅ Tất cả ảnh đã hoàn thành!');
                saveToHistory(wsToGen);
                setTimeout(() => setProgress(''), 3000);
                return;
            }

            setImageProgress({ current: 0, total: pendingIndexes.length });
            let doneCount = 0;
            const concurrency = 2;
            const queue = [...pendingIndexes];

            const processQueue = async () => {
                while (queue.length > 0 && !forceStopRef.current) {
                    const index = queue.shift();
                    if (index === undefined) break;

                    setActiveImageIndexes(prev => [...prev, index]);

                    try {
                        const currentWs = worksheetRef.current;
                        if (!currentWs) break;
                        const q = currentWs.questions[index];
                        if (!q) continue;
                        
                        const promptToUse = (q.imagePrompt && q.imagePrompt.trim()) ? q.imagePrompt.trim() : q.question;

                        if (!promptToUse) {
                            doneCount++;
                            continue;
                        }

                        setProgress(`🎨 Đang vẽ ảnh câu ${index + 1}...`);

                        const imageUrl = await geminiService.generateImage(promptToUse);

                        setWorksheet(prev => {
                            if (!prev) return null;
                            const newQuestions = [...prev.questions];
                            newQuestions[index] = { ...newQuestions[index], imageUrl: imageUrl || 'error' };
                            const nextWs = { ...prev, questions: newQuestions };
                            worksheetRef.current = nextWs;
                            return nextWs;
                        });
                    } catch (error) {
                        console.error(`Lỗi vẽ ảnh cho câu ${index + 1}:`, error);
                        setWorksheet(prev => {
                            if (!prev) return null;
                            const newQuestions = [...prev.questions];
                            newQuestions[index] = { ...newQuestions[index], imageUrl: 'error' };
                            const nextWs = { ...prev, questions: newQuestions };
                            worksheetRef.current = nextWs;
                            return nextWs;
                        });
                    } finally {
                        doneCount++;
                        setImageProgress(prev => ({ ...prev, current: doneCount }));
                        setActiveImageIndexes(prev => prev.filter(i => i !== index));
                        await new Promise(r => setTimeout(r, 600));
                    }
                }
            };

            const workers = Array(Math.min(concurrency, queue.length)).fill(null).map(() => processQueue());
            await Promise.all(workers);

            if (!forceStopRef.current && worksheetRef.current) {
                setProgress(`✅ Đã xong ${doneCount} ảnh!`);
                saveToHistory(worksheetRef.current);
            }
        } catch (error: any) {
            console.error('Lỗi toàn bộ quá trình vẽ ảnh:', error);
            setProgress(`❌ Lỗi: ${error.message || 'Không thể vẽ ảnh'}`);
        } finally {
            setIsGeneratingImages(false);
            setActiveImageIndexes([]);
            setImageProgress({ current: 0, total: 0 });
            setTimeout(() => setProgress(''), 4000);
        }
    };

    const handleRetryImage = async (index: number) => {
        if (!worksheet || isGeneratingImages) return;
        const updatedQuestions = [...worksheet.questions];
        const q = updatedQuestions[index];
        const promptToRetry = q.imagePrompt || q.question;
        setProgress(`Đang vẽ lại hình minh họa câu ${index + 1}...`);
        try {
            const imageUrl = await geminiService.generateImage(promptToRetry);
            updatedQuestions[index].imageUrl = imageUrl;
            const nextWs = { ...worksheet, questions: updatedQuestions };
            worksheetRef.current = nextWs;
            setWorksheet(nextWs);
            setProgress('Đã vẽ lại ảnh mới!');
            setTimeout(() => setProgress(''), 3000);
        } catch (error) {
            alert('Máy chủ ảnh đang bận. Thầy Cô thử lại sau nhé!');
            setProgress('Lỗi vẽ ảnh.');
        }
    };

    const handleExportPDF = () => {
        if (!worksheet) return;
        try {
            saveToHistory(worksheet);
            const printWindow = window.open('', '_blank');
            if (!printWindow) {
                alert('Trình duyệt đã chặn cửa sổ bật lên (Pop-up). Thầy Cô vui lòng cho phép Pop-up để in PDF nhé!');
                return;
            }
            const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <title>${worksheet.title || 'Phiếu bài tập'}</title>
        <style>
          @page { size: A4; margin: 15mm; }
          body { font-family: 'Arial', sans-serif; max-width: 210mm; margin: 0 auto; padding: 20px; color: #333; }
          .header { text-align: center; border-bottom: 3px solid #FF6B9D; padding-bottom: 15px; margin-bottom: 20px; }
          .header h1 { color: #FF6B9D; margin: 0; font-size: 26px; }
          .student-info { margin-bottom: 20px; padding: 10px; border: 1px dashed #999; border-radius: 5px; font-size: 14px; }
          .reading-box { margin-bottom: 20px; padding: 15px; border: 1px solid #FFE082; background: #FFFDE7; border-radius: 8px; line-height: 1.6; }
          .question { margin: 20px 0; padding: 15px; border: 1px solid #eee; border-radius: 10px; page-break-inside: avoid; }
          .question-header { font-weight: bold; color: #1976D2; margin-bottom: 10px; font-size: 16px; }
          .question-image { text-align: center; margin: 12px 0; }
          .question-image img { max-width: 65%; max-height: 220px; border-radius: 10px; }
          .options { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
          .option { padding: 10px; border: 1px solid #ddd; border-radius: 5px; background: #fff; }
          .footer { margin-top: 30px; text-align: center; font-size: 12px; color: #999; border-top: 1px solid #eee; padding-top: 10px; }
        </style>
      </head>
      <body>
        <div class="header">
          <h1>${worksheet.title || 'Phiếu Bài Tập'}</h1>
          <p>Môn: ${worksheet.subject || ''}</p>
        </div>
        <div class="student-info">Họ tên: ........................................................... Lớp: ................. Ngày: ..../..../20....</div>
        ${worksheet.readingPassage ? `<div class="reading-box"><strong>📖 Bài đọc hiểu:</strong><br/>${worksheet.readingPassage.replace(/\n/g, '<br/>')}</div>` : ''}
        ${(worksheet.questions || []).map((q, index) => {
            const opts = (q.options && q.options.length > 0) ? q.options : (q.numbers || []);
            const pairsHtml = (q.type === 'compare' && Array.isArray(q.pairs) && q.pairs.length > 0)
                ? `<div class="options">${q.pairs.map((p: any) => `<div class="option" style="text-align:center;font-weight:bold;">${Array.isArray(p) ? `${p[0] ?? ''} &nbsp; [ ... ] &nbsp; ${p[1] ?? ''}` : String(p)}</div>`).join('')}</div>`
                : '';
            const optsHtml = (opts && opts.length > 0 && q.type !== 'compare')
                ? `<div class="options">${opts.map((opt: any) => `<div class="option">${typeof opt === 'string' ? opt : (opt?.text ?? String(opt))}</div>`).join('')}</div>`
                : (q.type !== 'compare' ? `<div style="height: 50px; border-bottom: 1px dotted #ccc; margin-top: 15px;">Trả lời:....................................................................</div>` : '');
            return `
          <div class="question">
            <div class="question-header">Câu ${index + 1}: ${typeof q.question === 'string' ? q.question : JSON.stringify(q.question || '')}</div>
            ${q.imageUrl && q.imageUrl !== 'error' ? `<div class="question-image"><img src="${q.imageUrl}" /></div>` : ''}
            ${pairsHtml}
            ${optsHtml}
          </div>
        `;
        }).join('')}
        <div class="footer">Dành cho học sinh lớp 1 - Chúc các em học tốt!</div>
      </body>
      </html>
    `;
            printWindow.document.write(html);
            printWindow.document.close();
            setTimeout(() => printWindow.print(), 1000);
        } catch (e: any) {
            console.error('Lỗi khi xuất PDF:', e);
            alert('Lỗi khi xuất PDF: ' + (e?.message || e));
        }
    };

    const handleExportJSON = () => {
        if (!worksheet) return;
        try {
            saveToHistory(worksheet);
            const jsonStr = JSON.stringify(worksheet, null, 2);
            const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${worksheet.title || 'quiz'}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
        } catch (e: any) {
            alert('Lỗi khi xuất JSON: ' + (e.message || e));
        }
    };

    const handleExportDOCX = async () => {
        const currentWs = worksheetRef.current || worksheet;
        if (!currentWs) return;
        if (isGeneratingImages) {
            forceStopRef.current = true;
        }
        setProgress('Đang chuẩn bị nội dung file Word...');

        try {
            saveToHistory(currentWs);
            await exportWorksheetToDocx(currentWs, { skipImages: false });
            setProgress('✅ Đã xuất file Word (.docx) thành công!');
            setTimeout(() => setProgress(''), 3000);
        } catch (e: any) {
            console.error('Lỗi khi xuất DOCX:', e);
            const errorMsg = e?.message || String(e) || 'Lỗi không xác định';
            alert('Lỗi khi xuất DOCX: ' + errorMsg);
            setProgress('Lỗi xuất file Word.');
            setTimeout(() => setProgress(''), 3000);
        }
    };

    const handleExportFast = async () => {
        const currentWs = worksheetRef.current || worksheet;
        if (!currentWs) return;
        setProgress('Đang xuất nhanh (không ảnh)...');

        try {
            saveToHistory(currentWs);
            await exportWorksheetToDocx(currentWs, { skipImages: true });
            setProgress('✓ Xuất nhanh thành công!');
            setTimeout(() => setProgress(''), 3000);
        } catch (e: any) {
            console.error('Lỗi khi xuất DOCX:', e);
            const errorMsg = e?.message || String(e) || 'Lỗi không xác định';
            alert('Lỗi khi xuất DOCX: ' + errorMsg);
            setProgress('Lỗi xuất file Word.');
            setTimeout(() => setProgress(''), 3000);
        }
    };

    return (
        <div style={{ padding: '0px', maxWidth: '1200px', margin: '0 auto', background: 'transparent', minHeight: '100%', display: 'flex', flexDirection: 'column' }} className="custom-scrollbar w-full">
            <div style={{ background: 'white', borderRadius: '0px', boxShadow: 'none', flex: 1 }} className="p-3 sm:p-7">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
                    <div style={{ flex: 1, textAlign: 'center', minWidth: '200px' }}>
                        <h1 style={{ color: '#FF6B9D', margin: 0 }} className="text-xl sm:text-2xl font-black">📚 Tạo Phiếu Học Tập Lớp 1</h1>
                        <p className="text-xs sm:text-sm text-slate-500">Thông minh - Đa dạng - Visual đẹp</p>
                    </div>
                    <button
                        onClick={() => setShowHistory(!showHistory)}
                        style={{ padding: '10px 15px', background: '#9C27B0', color: 'white', border: 'none', borderRadius: '10px', fontWeight: 'bold', cursor: 'pointer' }}
                    >
                        {showHistory ? '✖ Đóng Lịch Sử' : '🕒 Phiếu Cũ'}
                    </button>
                </div>

                {showHistory && (
                    <div style={{ marginBottom: '30px', background: '#F3E5F5', padding: '20px', borderRadius: '15px', border: '1px solid #E1BEE7' }}>
                        <h3 style={{ margin: '0 0 15px 0', color: '#7B1FA2' }}>📋 Danh sách Phiếu đã tạo gần đây:</h3>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: '15px' }}>
                            {history.length > 0 ? history.map((ws) => (
                                <div key={ws.id || Math.random()} onClick={() => { setWorksheet(ws); setShowHistory(false); }} style={{ padding: '15px', background: 'white', borderRadius: '10px', border: '1px solid #ce93d8', cursor: 'pointer', transition: 'all 0.2s', position: 'relative' }} className="group" onMouseEnter={e => e.currentTarget.style.transform = 'translateY(-2px)'} onMouseLeave={e => e.currentTarget.style.transform = 'translateY(0)'}>
                                    <div style={{ fontWeight: 'bold', color: '#1976D2', marginBottom: '5px', paddingRight: '30px' }} className="line-clamp-1">{ws.title}</div>
                                    <div style={{ fontSize: '11px', color: '#888' }}>Môn: {ws.subject} - {ws.questions?.length || 0} câu</div>
                                    <div style={{ fontSize: '10px', color: '#aaa', marginTop: '5px' }}>{ws.lastModified ? new Date(ws.lastModified).toLocaleString('vi-VN') : ''}</div>
                                    <div className="absolute top-3 right-3 flex flex-col gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                        <button onClick={(e) => handleRenameFromHistory(ws.id!, e)} title="Đổi tên" className="w-7 h-7 flex items-center justify-center bg-white text-slate-500 hover:bg-indigo-50 hover:text-indigo-600 rounded-full border border-slate-200 transition-all">
                                            <i className="fas fa-pen text-xs"></i>
                                        </button>
                                        <button onClick={(e) => handleDeleteFromHistory(ws.id!, e)} title="Xóa" className="w-7 h-7 flex items-center justify-center bg-white text-slate-500 hover:bg-rose-50 hover:text-rose-600 rounded-full border border-slate-200 transition-all">
                                            <i className="fas fa-trash-alt text-xs"></i>
                                        </button>
                                    </div>
                                </div>
                            )) : <p style={{ fontSize: '13px', color: '#888' }}>Chưa có phiếu học tập nào được lưu.</p>}
                        </div>
                    </div>
                )}

                {!worksheet && (
                    <div style={{ background: '#FFF9C4', padding: '25px', borderRadius: '15px', border: '1px solid #FFA726' }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '20px', marginBottom: '20px' }}>
                            <div>
                                <label style={{ fontWeight: 'bold', display: 'block', marginBottom: '8px' }}>📖 Môn học:</label>
                                <select value={subject} onChange={(e) => setSubject(e.target.value)} style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '1px solid #FF9800' }}>
                                    {subjects.map(s => <option key={s} value={s}>{s}</option>)}
                                </select>
                            </div>
                            <div style={{ gridColumn: 'span 1 md:span 2' }}>
                                <label style={{ fontWeight: 'bold', display: 'block', marginBottom: '8px' }}>💡 Chủ đề / Lời nhắc (Nếu có ảnh hoặc tệp PDF mẫu, AI sẽ tạo phiếu mới có cấu trúc tương tự):</label>
                                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                    <input type="text" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="VD: So sánh số có 2 chữ số..." style={{ flex: 1, minWidth: '200px', padding: '10px', borderRadius: '8px', border: '1px solid #ccc' }} />
                                    <input type="file" id="sample-upload" accept="image/*" hidden onChange={(e: any) => {
                                        const file = e.target.files?.[0];
                                        if (file) {
                                            if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
                                                handlePdfUpload(file);
                                            } else {
                                                const reader = new FileReader();
                                                reader.onload = (re) => setSampleImage(re.target?.result as string);
                                                reader.readAsDataURL(file);
                                            }
                                        }
                                        e.target.value = '';
                                    }} />
                                    <input type="file" id="pdf-sample-upload" accept="application/pdf,.pdf" hidden onChange={(e: any) => {
                                        const file = e.target.files?.[0];
                                        if (file) {
                                            handlePdfUpload(file);
                                        }
                                        e.target.value = '';
                                    }} />
                                    <button type="button" onClick={() => document.getElementById('sample-upload')?.click()} style={{ padding: '10px 15px', background: sampleImage ? '#4CAF50' : '#2196F3', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
                                        {sampleImage ? '✅ Đã có ảnh mẫu' : '📸 Chọn ảnh mẫu'}
                                    </button>
                                    <button type="button" onClick={() => document.getElementById('pdf-sample-upload')?.click()} style={{ padding: '10px 15px', background: samplePdf ? '#4CAF50' : '#E53935', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
                                        {samplePdf ? '✅ Đã có tệp PDF' : '📄 Thêm tệp PDF'}
                                    </button>
                                </div>
                                {sampleImage && (
                                    <div style={{ marginTop: '8px', fontSize: '12px', color: '#2E7D32', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                        <span>🖼️ Đã đính kèm ảnh mẫu — AI sẽ tạo phiếu mới có cấu trúc tương tự.</span>
                                        <button type="button" onClick={() => setSampleImage(null)} style={{ border: 'none', background: 'none', color: '#F44336', cursor: 'pointer', textDecoration: 'underline', fontWeight: 'bold' }}>Xóa ảnh</button>
                                    </div>
                                )}
                                {samplePdf && (
                                    <div style={{ marginTop: '8px', fontSize: '12px', color: '#C62828', background: '#FFEBEE', padding: '8px 12px', borderRadius: '8px', border: '1px solid #FFCDD2', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                                        <span>📄 <strong>{samplePdf.name}</strong> ({(samplePdf.size / 1024).toFixed(1)} KB) — AI sẽ phân tích tệp PDF này để soạn phiếu.</span>
                                        <button type="button" onClick={() => setSamplePdf(null)} style={{ border: 'none', background: 'none', color: '#D32F2F', cursor: 'pointer', textDecoration: 'underline', fontWeight: 'bold' }}>Xóa PDF</button>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div style={{ background: 'white', padding: '20px', borderRadius: '12px', border: '1px solid #FFE082', marginBottom: '20px' }}>
                            <label style={{ fontWeight: 'bold', display: 'block', marginBottom: '15px' }}>📝 Chọn cơ cấu bài tập:</label>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '15px' }}>
                                {[
                                    { id: 'circle', label: '⭕ Khoanh tròn', color: '#E91E63' },
                                    { id: 'compare', label: '⚖️ So sánh >, <, =', color: '#00BCD4' },
                                    { id: 'mcq', label: '✅ Trắc nghiệm', color: '#4CAF50' },
                                    { id: 'tf', label: '✔️ Đúng / Sai', color: '#2196F3' },
                                    { id: 'fill', label: '✏️ Điền khuyết', color: '#FF9800' },
                                    { id: 'arrange', label: '🔢 Sắp xếp', color: '#673AB7' },
                                    { id: 'essay', label: '📝 Tự luận', color: '#F44336' },
                                    { id: 'match', label: '🔗 Nối cột', color: '#9C27B0' },
                                    { id: 'reading', label: '📖 Đọc hiểu', color: '#795548' }
                                ].map(type => (
                                    <div key={type.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px', background: '#F5F5F5', borderRadius: '8px' }}>
                                        <span style={{ fontSize: '13px', fontWeight: 'bold' }}>{type.label}</span>
                                        <input type="number" min="0" max="10" value={config[type.id as keyof typeof config]} onChange={(e) => setConfig({ ...config, [type.id]: parseInt(e.target.value) || 0 })} style={{ width: '45px', padding: '5px', borderRadius: '5px', border: `2px solid ${type.color}`, textAlign: 'center' }} />
                                    </div>
                                ))}
                            </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 16px', background: 'white', borderRadius: '10px', border: '1px solid #FFE082', marginBottom: '15px' }}>
                            <span style={{ fontSize: '20px' }}>🎨</span>
                            <div style={{ flex: 1 }}>
                                <div style={{ fontWeight: 'bold', fontSize: '14px' }}>Tự động tạo hình minh họa</div>
                                <div style={{ fontSize: '12px', color: '#888' }}>AI vẽ ảnh minh họa cho mỗi câu hỏi sau khi soạn xong (mất thêm 1-2 phút)</div>
                            </div>
                            <button
                                onClick={() => setAutoGenerateImages(!autoGenerateImages)}
                                style={{
                                    width: '52px', height: '28px', borderRadius: '14px', border: 'none', cursor: 'pointer',
                                    background: autoGenerateImages ? '#4CAF50' : '#ccc',
                                    position: 'relative', transition: 'background 0.3s'
                                }}
                            >
                                <span style={{
                                    position: 'absolute', top: '3px', width: '22px', height: '22px',
                                    background: 'white', borderRadius: '50%', transition: 'left 0.3s',
                                    left: autoGenerateImages ? '27px' : '3px', boxShadow: '0 1px 3px rgba(0,0,0,0.3)'
                                }} />
                            </button>
                        </div>

                        <button onClick={handleGenerate} disabled={isGenerating} style={{ width: '100%', padding: '15px', background: '#FF6B9D', color: 'white', border: 'none', borderRadius: '10px', fontWeight: 'bold', fontSize: '18px', cursor: 'pointer', boxShadow: '0 4px 15px rgba(255,107,157,0.4)' }}>
                            {isGenerating ? '⏳ AI ĐANG LÀM VIỆC...' : '✨ BẮT ĐẦU SOẠN PHIẾU'}
                        </button>
                    </div>
                )}

                {(progress || isGeneratingImages) && (
                    <div style={{ margin: '20px 0', padding: '15px 20px', background: '#E3F2FD', borderRadius: '12px', border: '1px solid #BBDEFB' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: imageProgress.total > 0 ? '10px' : '0' }}>
                            <div style={{ color: '#1976D2', fontWeight: 'bold', fontSize: '14px' }}>{progress}</div>
                            {isGeneratingImages && (
                                <button
                                    onClick={() => { forceStopRef.current = true; }}
                                    style={{ padding: '5px 12px', background: '#FF5252', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold', whiteSpace: 'nowrap', marginLeft: '10px' }}
                                >
                                    ⏹️ Dừng
                                </button>
                            )}
                        </div>
                        {imageProgress.total > 0 && (
                            <div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#1565C0', marginBottom: '4px' }}>
                                    <span>Tiến độ: {imageProgress.current}/{imageProgress.total} ảnh</span>
                                    <span>{Math.round((imageProgress.current / imageProgress.total) * 100)}%</span>
                                </div>
                                <div style={{ height: '8px', background: '#BBDEFB', borderRadius: '4px', overflow: 'hidden' }}>
                                    <div style={{
                                        height: '100%', borderRadius: '4px', transition: 'width 0.5s ease',
                                        background: 'linear-gradient(90deg, #1976D2, #42A5F5)',
                                        width: `${Math.round((imageProgress.current / imageProgress.total) * 100)}%`
                                    }} />
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {worksheet && (
                    <div style={{ marginTop: '20px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', borderBottom: '2px solid #eee', paddingBottom: '12px', flexWrap: 'wrap', gap: '12px' }}>
                            <input
                                type="text"
                                value={worksheet.title}
                                onChange={(e) => setWorksheet({ ...worksheet, title: e.target.value })}
                                style={{ fontWeight: 'bold', color: '#1976D2', border: 'none', background: 'transparent', flex: '1 1 240px', minWidth: '200px' }}
                                className="text-lg sm:text-2xl"
                            />
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-start' }}>
                                <button
                                    onClick={() => { forceStopRef.current = false; generateImages(worksheet); }}
                                    disabled={isGeneratingImages}
                                    title="Tạo/vẽ lại toàn bộ hình minh họa cho phiếu"
                                    style={{ padding: '8px 14px', background: isGeneratingImages ? '#ccc' : '#FF6B9D', color: 'white', border: 'none', borderRadius: '8px', cursor: isGeneratingImages ? 'not-allowed' : 'pointer', fontWeight: 'bold', fontSize: '13px' }}
                                >
                                    {isGeneratingImages ? '⏳ Đang vẽ...' : '🎨 Vẽ tất cả ảnh'}
                                </button>
                                <button onClick={() => saveToHistory(worksheet)} style={{ padding: '8px 14px', background: '#FF9800', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', fontSize: '13px' }}>💾 Lưu</button>
                                <button onClick={handleExportDOCX} style={{ padding: '8px 14px', background: '#3F51B5', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', fontSize: '13px' }}>📝 DOCX</button>
                                <button onClick={handleExportPDF} disabled={isGeneratingImages} style={{ padding: '8px 14px', background: isGeneratingImages ? '#ccc' : '#4CAF50', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', fontSize: '13px' }}>🖨️ PDF</button>
                                <button onClick={() => setWorksheet(null)} style={{ padding: '8px 14px', background: '#f0f0f0', border: 'none', borderRadius: '8px', cursor: 'pointer', fontSize: '13px' }}>← Quay lại</button>
                            </div>
                        </div>

                        {/* Đoạn văn đọc hiểu (nếu có) */}
                        {worksheet.readingPassage && (
                            <div style={{ padding: '20px', background: '#FFF8E1', borderRadius: '15px', marginBottom: '20px', border: '2px solid #FFE082' }}>
                                <div style={{ fontSize: '14px', fontWeight: 'bold', color: '#F57F17', marginBottom: '10px' }}>📖 Bài đọc hiểu:</div>
                                <textarea
                                    value={worksheet.readingPassage}
                                    onChange={(e) => setWorksheet({ ...worksheet, readingPassage: e.target.value })}
                                    style={{ width: '100%', padding: '15px', borderRadius: '10px', border: '1px solid #FFE082', fontSize: '15px', minHeight: '150px', lineHeight: '1.8', background: 'white', fontFamily: 'serif' }}
                                />
                            </div>
                        )}

                        {worksheet.questions.map((q, index) => {
                            const typeLabel: Record<string, { icon: string, color: string, name: string }> = {
                                circle: { icon: '⭕', color: '#E91E63', name: 'Khoanh tròn' },
                                compare: { icon: '⚖️', color: '#00BCD4', name: 'So sánh' },
                                mcq: { icon: '✅', color: '#4CAF50', name: 'Trắc nghiệm' },
                                tf: { icon: '✔️', color: '#2196F3', name: 'Đúng/Sai' },
                                fill: { icon: '✏️', color: '#FF9800', name: 'Điền khuyết' },
                                arrange: { icon: '🔢', color: '#673AB7', name: 'Sắp xếp' },
                                essay: { icon: '📝', color: '#F44336', name: 'Tự luận' },
                                match: { icon: '🔗', color: '#9C27B0', name: 'Nối cột' },
                                reading: { icon: '📖', color: '#795548', name: 'Đọc hiểu' },
                            };
                            const tl = typeLabel[q.type] || { icon: '❓', color: '#999', name: q.type };

                            return (
                                <div key={index} style={{ padding: '20px', background: '#f9f9f9', borderRadius: '15px', marginBottom: '20px', border: `1px solid #eee`, borderLeft: `4px solid ${tl.color}`, position: 'relative' }}>
                                    {/* Header: số câu + badge loại + nút AI đọc câu hỏi */}
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px', flexWrap: 'wrap' }}>
                                        <span style={{ fontWeight: 'bold', fontSize: '16px', color: '#1976D2' }}>Câu {index + 1}</span>
                                        <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '10px', background: tl.color, color: 'white', fontWeight: 'bold' }}>{tl.icon} {tl.name}</span>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const speechText = geminiService.formatQuestionForSpeech(q.question, q.options, index + 1);
                                                geminiService.speakQuestionText(speechText, 'Puck');
                                            }}
                                            style={{ background: '#FFF8E1', color: '#F57F17', border: '1px solid #FFE082', borderRadius: '8px', padding: '4px 10px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}
                                            title="AI đọc to câu hỏi và đáp án cho học sinh"
                                        >
                                            🔊 Đọc câu hỏi
                                        </button>
                                        <div style={{ marginLeft: 'auto', display: 'flex', gap: '5px' }}>
                                            <button onClick={() => {
                                                const updated = worksheet.questions.filter((_, i) => i !== index);
                                                setWorksheet({ ...worksheet, questions: updated });
                                            }} style={{ background: '#FF5252', color: 'white', border: 'none', borderRadius: '5px', width: '28px', height: '28px', cursor: 'pointer', fontSize: '12px' }}>🗑️</button>
                                        </div>
                                    </div>

                                    {/* Nội dung câu hỏi */}
                                    <textarea value={q.question} onChange={(e) => {
                                        const updated = [...worksheet.questions];
                                        updated[index].question = e.target.value;
                                        setWorksheet({ ...worksheet, questions: updated });
                                    }} style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '1px solid #ddd', fontSize: '15px', minHeight: '45px', marginBottom: '10px' }} />

                                    {/* Hình minh họa */}
                                    <div style={{ textAlign: 'center', margin: '10px 0' }}>
                                        {q.imageUrl && q.imageUrl !== 'error' ? (
                                            <div style={{ position: 'relative', display: 'inline-block' }}>
                                                <img src={q.imageUrl} style={{ maxWidth: '100%', maxHeight: '280px', borderRadius: '10px', border: '1px solid #eee' }} />
                                                <div style={{ position: 'absolute', top: '8px', right: '8px', display: 'flex', gap: '4px' }}>
                                                    <button onClick={() => handleRetryImage(index)} title="Vẽ lại" style={{ background: 'white', border: 'none', borderRadius: '50%', width: '32px', height: '32px', cursor: 'pointer', boxShadow: '0 2px 5px rgba(0,0,0,0.2)', fontSize: '14px' }}>🔄</button>
                                                    <label title="Tải ảnh" style={{ background: 'white', border: 'none', borderRadius: '50%', width: '32px', height: '32px', cursor: 'pointer', boxShadow: '0 2px 5px rgba(0,0,0,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '14px' }}>
                                                        📁 <input type="file" hidden accept="image/*" onChange={(e: any) => {
                                                            const file = e.target.files[0];
                                                            if (file) {
                                                                const reader = new FileReader();
                                                                reader.onload = (re) => {
                                                                    const updated = [...worksheet.questions];
                                                                    updated[index].imageUrl = re.target?.result as string;
                                                                    setWorksheet({ ...worksheet, questions: updated });
                                                                };
                                                                reader.readAsDataURL(file);
                                                            }
                                                        }} />
                                                    </label>
                                                    <button onClick={() => { const updated = [...worksheet.questions]; updated[index].imageUrl = undefined; setWorksheet({ ...worksheet, questions: updated }); }} title="Xóa ảnh" style={{ background: '#FF5252', color: 'white', border: 'none', borderRadius: '50%', width: '32px', height: '32px', cursor: 'pointer', boxShadow: '0 2px 5px rgba(0,0,0,0.2)', fontSize: '14px' }}>❌</button>
                                                </div>
                                            </div>
                                        ) : (
                                            <div
                                                style={{ minHeight: '70px', background: q.imageUrl === 'error' ? '#FFEBEE' : '#f5f5f5', border: q.imageUrl === 'error' ? '2px dashed #EF5350' : '2px dashed #ddd', borderRadius: '10px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '4px', cursor: isGeneratingImages ? 'default' : 'pointer', padding: '10px' }}
                                                onClick={() => !isGeneratingImages && handleRetryImage(index)}
                                            >
                                                <span style={{ fontSize: '22px' }}>{activeImageIndexes.includes(index) ? '⏳' : (q.imageUrl === 'error' ? '⚠️' : (isGeneratingImages ? '🕒' : '🖼️'))}</span>
                                                <span style={{ fontSize: '11px', color: q.imageUrl === 'error' ? '#D32F2F' : '#999', fontWeight: q.imageUrl === 'error' ? 'bold' : 'normal' }}>
                                                    {activeImageIndexes.includes(index) ? 'AI đang vẽ...' : (q.imageUrl === 'error' ? 'Lỗi vẽ ảnh. Nhấn để thử lại' : (isGeneratingImages ? 'Đang chờ vẽ...' : 'Nhấn để AI vẽ hình minh họa'))}
                                                </span>
                                                {q.imagePrompt && !isGeneratingImages && (
                                                    <span style={{ fontSize: '10px', color: '#bbb', fontStyle: 'italic', maxWidth: '90%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={q.imagePrompt}>💡 {q.imagePrompt}</span>
                                                )}
                                            </div>
                                        )}
                                    </div>

                                    {/* Hiển thị dữ liệu đặc thù theo type */}
                                    {q.type === 'circle' && Array.isArray(q.numbers) && q.numbers.length > 0 && (
                                        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', justifyContent: 'center', margin: '10px 0', padding: '10px', background: 'white', borderRadius: '10px', border: '1px solid #eee' }}>
                                            {q.numbers.map((num: any, ni: number) => (
                                                <div key={ni} style={{ width: '50px', height: '50px', borderRadius: '50%', border: '3px solid #E91E63', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px', fontWeight: 'bold', color: '#E91E63', background: '#FCE4EC' }}>
                                                    {typeof num === 'string' || typeof num === 'number' ? num : (num?.text ?? JSON.stringify(num))}
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {q.type === 'compare' && Array.isArray(q.pairs) && q.pairs.length > 0 && (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', margin: '10px 0' }}>
                                            {q.pairs.map((pair: any, pi: number) => (
                                                <div key={pi} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', padding: '8px', background: 'white', borderRadius: '8px', border: '1px solid #eee' }}>
                                                    <span style={{ padding: '6px 14px', background: '#E0F7FA', borderRadius: '6px', fontWeight: 'bold', fontSize: '16px', border: '1px solid #00BCD4' }}>{Array.isArray(pair) ? String(pair[0] ?? '') : String(pair ?? '')}</span>
                                                    <span style={{ width: '40px', height: '36px', border: '2px solid #FF9800', borderRadius: '6px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '16px', fontWeight: 'bold', color: '#FF9800', background: '#FFF8E1' }}>?</span>
                                                    <span style={{ padding: '6px 14px', background: '#E0F7FA', borderRadius: '6px', fontWeight: 'bold', fontSize: '16px', border: '1px solid #00BCD4' }}>{Array.isArray(pair) ? String(pair[1] ?? '') : ''}</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {q.type === 'arrange' && Array.isArray(q.options) && q.options.length > 0 && (
                                        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center', margin: '10px 0', padding: '12px', background: 'white', borderRadius: '10px', border: '1px dashed #673AB7' }}>
                                            {q.options.map((opt: any, oi: number) => (
                                                <span key={oi} style={{ padding: '8px 16px', background: '#EDE7F6', borderRadius: '8px', fontWeight: 'bold', fontSize: '15px', color: '#673AB7', border: '1px solid #B39DDB' }}>{typeof opt === 'string' ? opt : (opt?.text ?? String(opt))}</span>
                                            ))}
                                            <span style={{ fontSize: '12px', color: '#999', width: '100%', textAlign: 'center', marginTop: '4px' }}>↕ Sắp xếp các phần tử trên theo thứ tự đúng</span>
                                        </div>
                                    )}

                                    {/* Options cho MCQ, TF, Reading */}
                                    {(q.type === 'mcq' || q.type === 'tf' || q.type === 'reading') && Array.isArray(q.options) && q.options.length > 0 && (
                                        <div style={{ display: 'grid', gridTemplateColumns: q.options.length <= 3 ? '1fr' : 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px', marginBottom: '12px' }}>
                                            {q.options.map((opt: any, i: number) => (
                                                <div key={i} style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                                                    <span style={{ fontWeight: 'bold', color: '#555', minWidth: '22px' }}>{String.fromCharCode(65 + i)}.</span>
                                                    <input type="text" value={typeof opt === 'string' ? opt : (opt?.text ?? String(opt))} onChange={(e) => {
                                                        const updated = [...worksheet.questions];
                                                        if (updated[index].options) {
                                                            updated[index].options![i] = e.target.value;
                                                            setWorksheet({ ...worksheet, questions: updated });
                                                        }
                                                    }} style={{ flex: 1, padding: '8px', border: '1px solid #ddd', borderRadius: '5px', fontSize: '14px' }} />
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* Fill type: hiển thị chỗ trống */}
                                    {q.type === 'fill' && (
                                        <div style={{ padding: '12px', background: '#FFF3E0', borderRadius: '8px', border: '1px dashed #FF9800', margin: '8px 0', textAlign: 'center' }}>
                                            <span style={{ fontSize: '13px', color: '#E65100' }}>✏️ Học sinh điền vào chỗ trống trong câu hỏi</span>
                                        </div>
                                    )}

                                    {/* Đáp án */}
                                    <div style={{ background: '#E8F5E9', padding: '10px 12px', borderRadius: '8px', marginTop: '8px' }}>
                                        <label style={{ fontSize: '11px', fontWeight: 'bold', color: '#2E7D32', display: 'block', marginBottom: '4px' }}>✅ Đáp án:</label>
                                        <input type="text" value={q.answer || ''} onChange={(e) => {
                                            const updated = [...worksheet.questions];
                                            updated[index].answer = e.target.value;
                                            setWorksheet({ ...worksheet, questions: updated });
                                        }} style={{ width: '100%', padding: '8px', border: '1px solid #A5D6A7', borderRadius: '5px', fontSize: '14px' }} />
                                    </div>
                                </div>
                            );
                        })}

                        <div style={{ display: 'flex', gap: '10px', padding: '15px', background: 'rgba(255,255,255,0.95)', backdropFilter: 'blur(12px)', borderRadius: '0px', boxShadow: 'none', border: 'none', flexWrap: 'wrap', marginTop: '20px' }}>
                            <button onClick={handleExportPDF} disabled={isGeneratingImages} style={{ flex: 2, minWidth: '140px', padding: '15px', background: isGeneratingImages ? '#ccc' : '#4CAF50', color: 'white', border: 'none', borderRadius: '12px', fontWeight: 'bold', fontSize: '16px', cursor: isGeneratingImages ? 'not-allowed' : 'pointer' }}>
                                {isGeneratingImages ? '⏳ ĐANG VẼ ẢNH...' : '🖨️ XUẤT PDF & IN'}
                            </button>
                            <button
                                onClick={handleExportDOCX}
                                disabled={isGeneratingImages}
                                style={{ flex: 1, minWidth: '120px', padding: '15px', background: isGeneratingImages ? '#ccc' : '#2196F3', color: 'white', border: 'none', borderRadius: '12px', fontWeight: 'bold', fontSize: '15px', cursor: isGeneratingImages ? 'not-allowed' : 'pointer' }}
                            >
                                📝 Xuất Word
                            </button>
                            <button
                                onClick={handleExportFast}
                                disabled={isGeneratingImages}
                                style={{ flex: 1, minWidth: '140px', padding: '15px', background: isGeneratingImages ? '#ccc' : '#FF9800', color: 'white', border: 'none', borderRadius: '12px', fontWeight: 'bold', fontSize: '15px', cursor: isGeneratingImages ? 'not-allowed' : 'pointer' }}
                                title="Xuất Word nhanh (không ảnh) - nếu gặp lỗi timeout"
                            >
                                ⚡ Xuất Nhanh
                            </button>
                            <button
                                onClick={() => { forceStopRef.current = false; generateImages(worksheet); }}
                                disabled={isGeneratingImages}
                                style={{ flex: 1, minWidth: '120px', padding: '15px', background: isGeneratingImages ? '#ccc' : '#FF6B9D', color: 'white', border: 'none', borderRadius: '12px', fontWeight: 'bold', fontSize: '15px', cursor: isGeneratingImages ? 'not-allowed' : 'pointer' }}
                            >
                                🎨 Vẽ lại ảnh
                            </button>
                            <button onClick={() => {
                                const newQ: WorksheetQuestion = { id: Date.now().toString(), type: 'essay', question: 'Câu hỏi mới...' };
                                setWorksheet({ ...worksheet, questions: [...worksheet.questions, newQ] });
                            }} style={{ flex: 1, minWidth: '100px', padding: '15px', background: '#9C27B0', color: 'white', border: 'none', borderRadius: '12px', fontWeight: 'bold', fontSize: '15px' }}>➕ Thêm câu</button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default WorksheetCreator;
