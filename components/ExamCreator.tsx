
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { ExamQuestion, CognitiveLevel, Attachment } from '../types';
import { geminiService, FilePart } from '../services/geminiService';
import { convertPdfToImages, ocrImages } from '../services/pdfService';
import { buildVisualSvgString } from '../services/visualSvg';
import { exportWorksheetToDocx } from '../docxHelper';

interface ExamCreatorProps {
  onExportToWorkspace: (content: string) => void;
  onStartPractice?: (subject: string, grade: string, questions: ExamQuestion[], assignmentId: string | null) => void;
  onCreateAssignment?: (title: string) => string; // Returns the new assignment ID
}

const SUBJECT_STRANDS: Record<string, string[]> = {
  'Toán': ['Số và Phép tính', 'Hình học và Đo lường', 'Thống kê và Xác suất'],
  'Tiếng Việt': ['Đọc', 'Viết', 'Nói và nghe', 'Kiến thức tiếng Việt'],
  'Tiếng Anh': ['Phonetics', 'Vocabulary', 'Grammar', 'Reading', 'Writing'],
  'Tự nhiên và Xã hội': ['Gia đình', 'Trường học', 'Cộng đồng địa phương', 'Thực vật và động vật', 'Con người và sức khỏe', 'Trái đất và bầu trời'],
  'Khoa học': ['Chất', 'Năng lượng', 'Thực vật và động vật', 'Nấm, Vi khuẩn, Virus', 'Con người và sức khỏe', 'Sinh vật và môi trường']
};

const COGNITIVE_LEVELS: CognitiveLevel[] = ['Nhận biết', 'Thông hiểu', 'Vận dụng', 'Vận dụng cao'];

interface LevelConfig { mcq: number; essay: number; }
interface StrandConfig { [strandName: string]: { [level in CognitiveLevel]: LevelConfig; }; }

interface SavedExam {
  id: string;
  name: string;
  questions: ExamQuestion[];
  readingPassage: string;
  examHeader: string;
  timestamp: string;
}

const ExamCreator: React.FC<ExamCreatorProps> = ({ onExportToWorkspace, onStartPractice, onCreateAssignment }) => {
  const [config, setConfig] = useState({ subject: 'Toán', grade: '1', topic: '' });
  const [strandMatrix, setStrandMatrix] = useState<StrandConfig>({});
  const [isGenerating, setIsGenerating] = useState(false);
  const [questions, setQuestions] = useState<ExamQuestion[]>([]);
  const [readingPassage, setReadingPassage] = useState<string>('');
  const [viewMode, setViewMode] = useState<'config' | 'matrix'>('config');
  const [examHeader, setExamHeader] = useState<string>('');
  const [editingStrand, setEditingStrand] = useState<string | null>(null);
  const [createdAssignmentId, setCreatedAssignmentId] = useState<string | null>(null);
  const [tempStrandName, setTempStrandName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [speakingQuestionId, setSpeakingQuestionId] = useState<string | null>(null);

  const handleSpeakExamQuestion = async (q: ExamQuestion, idx: number) => {
    if (speakingQuestionId === q.id) {
      geminiService.stopSpeakingQuestion();
      setSpeakingQuestionId(null);
      return;
    }
    const speechText = geminiService.formatQuestionForSpeech(
      q.content,
      q.type === 'Trắc nghiệm' ? q.options : [],
      idx + 1
    );
    setSpeakingQuestionId(q.id);
    await geminiService.speakQuestionText(
      speechText,
      'Puck',
      () => setSpeakingQuestionId(q.id),
      () => setSpeakingQuestionId(null)
    );
  };
  const [referenceFile, setReferenceFile] = useState<Attachment | null>(null);
  const [referenceFileSize, setReferenceFileSize] = useState<number>(0);
  const [pdfCloneMode, setPdfCloneMode] = useState<'similar' | 'variant'>('variant');
  const [autoGenerateImages, setAutoGenerateImages] = useState<boolean>(true);
  const [isGeneratingImages, setIsGeneratingImages] = useState<boolean>(false);
  const [imageGenProgress, setImageGenProgress] = useState<{ current: number; total: number }>({ current: 0, total: 0 });
  const [activeImageIds, setActiveImageIds] = useState<string[]>([]);
  const stopImageGenRef = useRef<boolean>(false);
  const [generationStatus, setGenerationStatus] = useState<string>('');
  const referenceFileInputRef = useRef<HTMLInputElement>(null);
  const pdfReferenceInputRef = useRef<HTMLInputElement>(null);

  const stripOptionPrefix = (text: string): string =>
    String(text ?? '').trim().replace(/^(?:[A-Fa-f]\s*[.):\-]\s*)+/, '').trim();

  const stripQuestionPrefix = (text: string): string =>
    String(text ?? '')
      .trim()
      .replace(/^(?:(?:Câu|Bài)\s*\d+\s*[:.]\s*)+/i, '')
      .replace(/\$\s*\\(?:square|Box|framebox)\s*\$/g, '☐')
      .replace(/\\(?:square|Box)\b/g, '☐')
      .replace(/\[\s*\]/g, '☐')
      .trim();

  const questionMentionsVisual = (q: ExamQuestion): boolean => {
    const c = String(q.content || '').toLowerCase();
    return /(quan sát tranh|nhìn tranh|trong tranh|bức tranh|hình dưới đây|hình bên|hình vẽ|hình sau|mấy hình|bao nhiêu hình|khối hình|nối phép tính)/i.test(c);
  };

  const sanitizeEquationBoxSvg = (svg: string, content: string): string => {
    if (!svg.startsWith('<svg')) return svg;
    if (!/(viết phép tính|phép tính thích hợp)/i.test(content)) return svg;
    // Xóa các thẻ <text> chỉ chứa chữ số hoặc dấu +, -, =, ×, : (tránh AI điền sẵn đáp án vào 5 ô trống)
    return svg.replace(/<text\b[^>]*>\s*[0-9+\-−×x÷:=]\s*<\/text>/gi, '');
  };

  const isInlineTrueFalseFill = (content: string): boolean =>
    /đúng ghi\s*đ.*sai ghi\s*s/i.test(content) && /☐/.test(content);

  const normalizeSvgString = (rawImg: string): string => {
    const trimmed = String(rawImg ?? '').trim();
    if (!trimmed.startsWith('<svg')) return trimmed;
    let svg = trimmed;
    if (!/xmlns=/.test(svg)) {
      svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    if (!/viewBox=/i.test(svg)) {
      svg = svg.replace('<svg', '<svg viewBox="0 0 480 180"');
    }
    return svg;
  };

  const isRenderableVisual = (img?: string): boolean => {
    if (!img || typeof img !== 'string') return false;
    const t = img.trim();
    return t.startsWith('<svg') || /^(http|https|data:image)/i.test(t);
  };

  const getQuestionImagePrompt = (q: ExamQuestion): string => {
    if (q.imagePrompt && q.imagePrompt.trim()) return q.imagePrompt.trim();
    if (q.image && q.image.trim() && !isRenderableVisual(q.image)) {
      return q.image.replace(/^\[?HÌNH ẢNH\s*:?\s*/i, '').replace(/\]$/, '').trim();
    }
    if (questionMentionsVisual(q)) {
      const hint = [q.content, q.explanation].filter(Boolean).join('. ');
      return `Vietnamese grade ${config.grade} ${config.subject} exam worksheet illustration on pure white background, clean flat colorful educational vector cartoon, no answer text: ${hint}`;
    }
    return '';
  };

  const generateExamImages = async (targetQuestions: ExamQuestion[], includeMissingPrompts = false) => {
    if (!targetQuestions || targetQuestions.length === 0) return;

    const pending = targetQuestions.filter(q => {
      if (isRenderableVisual(q.image)) return false;
      const p = getQuestionImagePrompt(q);
      return p.length > 0 || includeMissingPrompts;
    });

    if (pending.length === 0) return;

    stopImageGenRef.current = false;
    setIsGeneratingImages(true);
    setImageGenProgress({ current: 0, total: pending.length });

    let doneCount = 0;
    const queue = [...pending];
    const concurrency = 2;

    const worker = async () => {
      while (queue.length > 0 && !stopImageGenRef.current) {
        const q = queue.shift();
        if (!q) break;

        setActiveImageIds(prev => [...prev, q.id]);
        try {
          const basePrompt = getQuestionImagePrompt(q) || `Vietnamese grade ${config.grade} ${config.subject} exam illustration for question: ${q.content}. Clean flat educational cartoon on pure white background, no text, no watermark`;
          const imageUrl = await geminiService.generateImage(basePrompt);
          if (imageUrl && !stopImageGenRef.current) {
            setQuestions(prev => prev.map(item => item.id === q.id ? { ...item, image: imageUrl } : item));
          }
        } catch (err) {
          console.error(`Lỗi vẽ ảnh cho câu ${q.id}:`, err);
        } finally {
          doneCount++;
          setImageGenProgress({ current: doneCount, total: pending.length });
          setActiveImageIds(prev => prev.filter(id => id !== q.id));
          await new Promise(r => setTimeout(r, 400));
        }
      }
    };

    try {
      const workers = Array(Math.min(concurrency, queue.length)).fill(null).map(() => worker());
      await Promise.all(workers);
    } finally {
      setIsGeneratingImages(false);
      setActiveImageIds([]);
      setImageGenProgress({ current: 0, total: 0 });
    }
  };

  const handleGenerateSingleImage = async (q: ExamQuestion) => {
    if (activeImageIds.includes(q.id)) return;
    setActiveImageIds(prev => [...prev, q.id]);
    try {
      const promptToUse = getQuestionImagePrompt(q) || `Vietnamese grade ${config.grade} ${config.subject} exam illustration for question: ${q.content}. Clean flat educational cartoon on pure white background, no text, no watermark`;
      const imageUrl = await geminiService.generateImage(promptToUse);
      if (imageUrl) {
        setQuestions(prev => prev.map(item => item.id === q.id ? { ...item, image: imageUrl } : item));
      } else {
        alert('Không thể tạo hình ảnh cho câu này. Thầy/Cô vui lòng thử lại!');
      }
    } catch (err: any) {
      console.error('Lỗi vẽ ảnh đơn lẻ:', err);
      alert(`Lỗi vẽ ảnh AI: ${err?.message || 'Máy chủ ảnh đang bận, vui lòng thử lại!'}`);
    } finally {
      setActiveImageIds(prev => prev.filter(id => id !== q.id));
    }
  };

  const [showImportModal, setShowImportModal] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [savedExams, setSavedExams] = useState<SavedExam[]>([]);
  const [pendingImportFiles, setPendingImportFiles] = useState<Attachment[]>([]);
  const [isImporting, setIsImporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      if (!showImportModal) return;

      const items = event.clipboardData?.items;
      if (!items) return;

      for (let i = 0; i < items.length; i++) {
        if (items[i].type.indexOf('image') !== -1) {
          const file = items[i].getAsFile();
          if (file) {
            event.preventDefault();
            const reader = new FileReader();
            reader.onloadend = () => {
              const base64Data = (reader.result as string).split(',')[1];
              const newFile: Attachment = {
                type: 'image',
                name: `Pasted_Image_${Date.now()}.png`,
                data: base64Data,
                mimeType: file.type
              };
              setPendingImportFiles(prev => [...prev, newFile]);
            };
            reader.readAsDataURL(file);
          }
        }
      }
    };

    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, [showImportModal]);

  useEffect(() => {
    const saved = localStorage.getItem('edu_exam_history');
    if (saved) {
      setSavedExams(JSON.parse(saved));
    }
  }, [showImportModal]);

  useEffect(() => {
    const strands = SUBJECT_STRANDS[config.subject] || [];
    if (strands.length > 0) {
      const initial: StrandConfig = {};
      strands.forEach(s => {
        initial[s] = {
          'Nhận biết': { mcq: 0, essay: 0 },
          'Thông hiểu': { mcq: 0, essay: 0 },
          'Vận dụng': { mcq: 0, essay: 0 },
          'Vận dụng cao': { mcq: 0, essay: 0 }
        };
      });
      // Mặc định để trống để giáo viên tự nhập theo ý muốn
      setStrandMatrix(initial);
    }
  }, [config.subject]);

  const applyQuickSetup = (total: number) => {
    const strands = Object.keys(strandMatrix);
    if (strands.length === 0) return;

    const newMatrix = { ...strandMatrix };
    // Reset all
    strands.forEach(s => {
      COGNITIVE_LEVELS.forEach(l => {
        newMatrix[s][l] = { mcq: 0, essay: 0 };
      });
    });

    // Phân bổ đơn giản
    const perStrand = Math.floor(total / strands.length);
    strands.forEach((s, i) => {
      const count = i === strands.length - 1 ? total - (perStrand * (strands.length - 1)) : perStrand;
      newMatrix[s]['Nhận biết'].mcq = Math.floor(count * 0.4);
      newMatrix[s]['Thông hiểu'].mcq = Math.floor(count * 0.4);
      newMatrix[s]['Vận dụng'].mcq = count - (newMatrix[s]['Nhận biết'].mcq + newMatrix[s]['Thông hiểu'].mcq);
    });
    setStrandMatrix(newMatrix);
  };

  const handleExportJSON = () => {
    if (questions.length === 0) return;
    try {
      const payload = {
        header: examHeader,
        subject: config.subject,
        grade: config.grade,
        readingPassage,
        questions
      };
      const jsonStr = JSON.stringify(payload, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(examHeader || 'exam').replace(/[^a-z0-9\-_ ]/gi, '_')}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e: any) {
      alert('Lỗi khi xuất JSON: ' + (e.message || e));
    }
  };

  const handleExportDOCX = async () => {
    if (questions.length === 0) return;
    setExportProgress('Đang chuẩn bị nội dung file Word...');
    try {
      const worksheetPayload = {
        header: examHeader,
        subject: config.subject,
        grade: config.grade,
        readingPassage,
        questions,
        matrix: strandMatrix
      };

      await exportWorksheetToDocx(worksheetPayload, { skipImages: false });
      setExportProgress('Đã xuất file thành công!');
      setTimeout(() => setExportProgress(null), 3000);
    } catch (e: any) {
      const errorMsg = e?.message || String(e) || 'Lỗi không xác định';
      console.error('Lỗi khi xuất DOCX:', e);
      alert('Lỗi khi xuất DOCX: ' + errorMsg);
      setExportProgress(null);
      setTimeout(() => setExportProgress(null), 3000);
    }
  };

  const stats = useMemo(() => {
    let mcq = 0, essay = 0;
    const strandTotals: Record<string, number> = {};
    const levelTotals: Record<string, { mcq: number, essay: number }> = {};
    COGNITIVE_LEVELS.forEach(l => levelTotals[l] = { mcq: 0, essay: 0 });

    Object.entries(strandMatrix).forEach(([s, levels]) => {
      let st = 0;
      Object.entries(levels).forEach(([l, cfg]) => {
        mcq += cfg.mcq; essay += cfg.essay; st += cfg.mcq + cfg.essay;
        levelTotals[l].mcq += cfg.mcq; levelTotals[l].essay += cfg.essay;
      });
      strandTotals[s] = st;
    });
    return { mcq, essay, total: mcq + essay, strandTotals, levelTotals };
  }, [strandMatrix]);

  const updateCount = (strand: string, level: CognitiveLevel, type: 'mcq' | 'essay', delta: number) => {
    setStrandMatrix(prev => ({
      ...prev,
      [strand]: {
        ...prev[strand],
        [level]: { ...prev[strand][level], [type]: Math.max(0, prev[strand][level][type] + delta) }
      }
    }));
  };

  const handleSaveStrandName = () => {
    if (!editingStrand) return;
    const newName = tempStrandName.trim();

    if (newName && newName !== editingStrand) {
      setStrandMatrix(prev => {
        const newMatrix: StrandConfig = {};
        // Giữ nguyên thứ tự các mạch, chỉ đổi tên key
        Object.keys(prev).forEach(key => {
          if (key === editingStrand) {
            newMatrix[newName] = prev[key];
          } else {
            newMatrix[key] = prev[key];
          }
        });
        return newMatrix;
      });
    }
    setEditingStrand(null);
  };

  const loadReferenceFile = (file: File, requirePdf = false) => {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (requirePdf && !isPdf) {
      alert('Vui lòng chọn tệp đề mẫu định dạng PDF (.pdf)!');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      alert('Tệp quá lớn (tối đa 20MB). Vui lòng chọn tệp nhỏ hơn!');
      return;
    }

    const reader = new FileReader();
    reader.onloadend = () => {
      const resultStr = reader.result as string;
      const base64Data = resultStr?.includes(',') ? resultStr.split(',')[1] : resultStr;
      if (!base64Data) return;
      setReferenceFile({
        type: isPdf ? 'file' : (file.type.startsWith('image/') ? 'image' : 'file'),
        name: file.name,
        data: base64Data,
        mimeType: isPdf ? 'application/pdf' : (file.type || 'image/png')
      });
      setReferenceFileSize(file.size);
    };
    reader.readAsDataURL(file);
  };

  const handleReferenceFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) loadReferenceFile(file, false);
    if (referenceFileInputRef.current) referenceFileInputRef.current.value = '';
  };

  const handlePdfReferenceChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) loadReferenceFile(file, true);
    if (pdfReferenceInputRef.current) pdfReferenceInputRef.current.value = '';
  };

  const isPdfReference = Boolean(
    referenceFile &&
    (referenceFile.mimeType === 'application/pdf' || referenceFile.name.toLowerCase().endsWith('.pdf'))
  );

  const handleGenerate = async () => {
    if (stats.total === 0 && !referenceFile) {
      alert("Vui lòng thiết lập số lượng câu hỏi trong ma trận HOẶC tải lên đề mẫu PDF / ảnh mẫu.");
      return;
    }
    setIsGenerating(true);
    setGenerationStatus(isPdfReference ? 'Đang đọc tệp đề mẫu PDF...' : 'AI đang thiết kế đề thi...');

    const matrixReq = Object.entries(strandMatrix)
      .filter(([_, levels]) => Object.values(levels).some(l => l.mcq > 0 || l.essay > 0))
      .map(([s, levels]) => {
        const details = Object.entries(levels)
          .map(([l, c]) => (c.mcq > 0 || c.essay > 0) ? `${l} (${c.mcq} Trắc nghiệm, ${c.essay} Tự luận)` : null)
          .filter(x => x).join(', ');
        return `- Mạch [${s}]: ${details}`;
      }).join('\n');

    const pdfSampleInstruction = isPdfReference
      ? `
    TẠO ĐỀ MỚI CÙNG FORM ĐỀ MẪU PDF (${referenceFile?.name}):
    1. ĐÚNG MÔN & ĐÚNG SỐ CÂU (KHÔNG TÁCH CÂU):
       - Tự nhận diện đúng môn học từ đề mẫu (trả về "detectedSubject", "examHeader"), tuyệt đối không trộn môn khác.
       - Đề mẫu có N câu -> BẮT BUỘC trả về ĐÚNG N CÂU (KHÔNG tách 1 câu có 2 phép tính như "4+2=...  8-3=..." thành 2 câu riêng!). Giữ đúng loại Trắc nghiệm (có A/B/C) hoặc Tự luận ("options": []).
    2. BẮT BUỘC THAY ĐỔI 100% SỐ LIỆU, PHÉP TÍNH & NỘI DUNG — CẤM CHÉP SỐ CŨ:
       - ${pdfCloneMode === 'variant'
         ? 'ĐÚNG FORM ĐỀ GỐC, CHỈ ĐỔI SỐ: Giữ NGUYÊN 100% dạng bài, hình vẽ, số ý nhỏ và phạm vi số của đề gốc (ví dụ đề lớp 1 phạm vi 10 thì giữ kết quả trong phạm vi 10), CHỈ thay đổi các con số/phép tính/số lượng vật thành số MỚI khác đề gốc (vd "5 + 4" -> "6 + 3"; "8 .... 5" -> "7 .... 9"; tháp số đáy 1,1,1,1 -> đáy 2,1,2,1). CẤM giữ nguyên số cũ và CẤM làm mất hình vẽ của bất kỳ câu nào (như Câu 3 "Số?" có hình đếm đồ vật)!'
         : 'Giữ đúng cấu trúc và mức độ từng câu như đề mẫu, sáng tạo câu hỏi và nội dung MỚI 100%.'}
       - Ghi ĐẦY ĐỦ tất cả biểu thức/phép tính/ý nhỏ vào "content" (ví dụ Câu 2 Điền dấu phải ghi thẳng biểu thức "Điền dấu >, <, = vào chỗ chấm:\\n7 .... 9"; Câu Đúng/Sai ghi đầy đủ "Đúng ghi Đ, sai ghi S:\\n3 < 6 ☐     9 > 10 ☐"; Câu Tính có 2 phép tính ghi trên 2 dòng trong CÙNG 1 câu).
       - Không ghi lặp "Câu 1:", "Bài 1:" ở đầu "content" và không ghi lặp "A.", "B.", "C." trong "options".
       - Ô vuông trống điền Đ/S hoặc dấu: dùng trực tiếp ký tự ☐ (cấm dùng LaTeX $\\square$ hay [ ]).
    3. KIỂM TRA CHÍNH XÁC:
       - Câu NỐI: mọi phép tính cột trái PHẢI có đúng kết quả ở cột phải (đảo thứ tự, không lặp danh sách số trong "content"). TUYỆT ĐỐI KHÔNG dùng matching_columns cho câu trắc nghiệm điền dấu >, <, =!
       - Câu "Số?" có hình đếm đồ vật (như 2 hộp bút chì chỉ mũi tên xuống ô vuông): BẮT BUỘC là "Tự luận" ("options": []) và BẮT BUỘC có "visualSpec" loại "counting_groups" với "showArrowBoxes": true!
       - Câu "Viết phép tính thích hợp với hình vẽ": BẮT BUỘC dùng "groups" gồm ĐÚNG 2 NHÓM (ví dụ 4 con + 2 con) kèm "dividerStyle": "dashed_oval" hoặc "dashed_line" và "equationBoxes": ["","","","",""] để học sinh viết được phép cộng/trừ hoàn chỉnh (ví dụ 4 + 2 = 6).
       - Câu ĐỌC HIỂU / TIẾNG VIỆT: viết bài đọc MỚI ở "readingPassage" ĐẦU JSON trước "questions". Mọi câu hỏi đọc hiểu & Đúng/Sai (1 ý Đúng rõ + 1 ý Sai rõ kèm ☐) bám sát 100% bài đọc mới; câu điền vần dùng 2 từ tiếng Việt có nghĩa 100% (dấu chấm "......."); câu sắp xếp từ khớp 100% từng từ với "answer".
    4. HÌNH VẼ CHUẨN VECTOR BẰNG "visualSpec" (ƯU TIÊN SỐ 1 — chỉ điền cho câu thực sự có hình trong đề mẫu; câu chỉ có chữ để "image": "" và không điền visualSpec):
       - Đếm đồ vật điền số vào ô dưới mỗi hộp (như 2 hộp bút chì có mũi tên chỉ xuống ô vuông):
         "visualSpec": {"kind":"counting_groups","dividerStyle":"box","showArrowBoxes":true,"groups":[{"item":"pencil","count":7},{"item":"pencil","count":5}]}
       - Tranh viết phép tính (2 nhóm vật chia vạch/hình bầu dục + 5 ô trống phép tính):
         "visualSpec": {"kind":"counting_groups","dividerStyle":"dashed_oval","groups":[{"item":"frog","count":4},{"item":"frog","count":3}],"equationBoxes":["","","","",""]}
         (item hợp lệ: pencil, apple, pineapple, frog, bird, fish, flower, star, ball, carrot, candy, butterfly, duck, leaf, book, child, dot; equationBoxes luôn để 5 chuỗi rỗng ""!)
       - Dãy quy luật hình có dấu ? (BẮT BUỘC điền mảng "sequence"):
         "visualSpec": {"kind":"shape_sequence","sequence":[{"shape":"circle"},{"shape":"triangle"},{"shape":"square"},{"shape":"circle"},{"shape":"triangle"},{"shape":"square"},{"shape":"question"},{"shape":"triangle"},{"shape":"square"}]}
       - Nhận biết hình phẳng / khối 3D (Hình 1, Hình 2, Hình 3 hoặc A, B, C, D):
         "visualSpec": {"kind":"shape_gallery","galleryItems":[{"label":"A","shape":"cuboid"},{"label":"B","shape":"cube"}]}
         (shape hợp lệ: circle, triangle, square, rectangle, cube, cuboid, sphere, cylinder, star, diamond, question)
       - Lưới đếm hình vuông / chữ nhật / tam giác:
         "visualSpec": {"kind":"square_grid","gridRows":2,"gridCols":2,"gridDiagonals":false}
       - Tháp số (BẮT BUỘC điền mảng "pyramidRows" từ đỉnh xuống đáy, ô trống là "", ĐỔI số mới khác đề gốc):
         "visualSpec": {"kind":"number_pyramid","pyramidRows":[[""],["",""],["3","3",""],["2","1","2","1"]]}
       - Nối phép tính với kết quả (chỉ dùng cho câu Nối):
         "visualSpec": {"kind":"matching_columns","leftItems":["8 - 3","4 + 5"],"rightItems":["9","5"]}
       - Sắp xếp N số vào N ô tròn: {"kind":"number_circles","circleCount":5}
       - Khung ô ly tập viết Tiếng Việt: {"kind":"handwriting_grid","writingRows":2}
       - Toàn bộ đề và "explanation" viết 100% bằng TIẾNG VIỆT (trừ môn Tiếng Anh).`
      : (referenceFile
        ? `- LƯU Ý QUAN TRỌNG: Người dùng có cung cấp ảnh mẫu. Hãy tạo đề thi có CẤU TRÚC, DẠNG BÀI, HÌNH ẢNH và ĐỘ KHÓ tương tự ảnh mẫu, đúng môn học trong ảnh mẫu, nhưng nội dung câu hỏi phải MỚI HOÀN TOÀN.
    - Câu nào có hình học/sơ đồ: tạo mã <svg xmlns="http://www.w3.org/2000/svg" ...>...</svg> rõ nét vào trường "image".
    - Câu nào có tranh minh họa đồ vật/hoa quả/con vật/đếm số lượng: vẽ <svg> hoặc điền "imagePrompt" tiếng Anh khớp chính xác số lượng với đáp án.`
        : (autoGenerateImages
          ? `- HÌNH ẢNH MINH HỌA: Với các câu hình học/đếm hình, hãy vẽ mã <svg xmlns="http://www.w3.org/2000/svg" ...>...</svg> vào trường "image". Với các câu tiểu học cần tranh minh họa đồ vật/tình huống, hãy điền mô tả chi tiết bằng tiếng Anh vào trường "imagePrompt" để AI tự động vẽ tranh.`
          : ''));

    const prompt = `Bạn là chuyên gia khảo thí Việt Nam. Hãy soạn đề thi mới hoàn toàn:
    - Môn học gợi ý: ${isPdfReference ? `(Ưu tiên tự nhận diện đúng môn học từ tệp đề mẫu PDF; mặc định giao diện đang chọn ${config.subject})` : config.subject}, Lớp: ${config.grade}
    - Chủ đề/Nội dung: ${config.topic || (isPdfReference ? 'Bám sát đúng môn học, kiến thức và cấu trúc của đề mẫu PDF đính kèm' : 'Kiến thức tổng hợp')}
    ${pdfSampleInstruction}
    - MA TRẬN YÊU CẦU:
    ${matrixReq || (isPdfReference ? '(Giữ ĐÚNG tổng số câu và cấu trúc Trắc nghiệm / Tự luận như trong đề mẫu PDF đính kèm, không thêm bớt câu)' : '(Tự cân đối số lượng câu hỏi hợp lý theo ảnh mẫu hoặc chủ đề)')}
    
    LƯU Ý CHUNG:
    - Nếu đề có phần Đọc hiểu (Tiếng Việt / Tiếng Anh), văn bản đọc hiểu mới đặt DUY NHẤT vào trường "readingPassage", các câu hỏi đọc hiểu khai thác nội dung từ văn bản mới này.
    - Giải thích đáp án ("explanation") viết bằng Tiếng Việt rõ ràng, chính xác.`;

    try {
      const fileParts: FilePart[] = [];
      if (referenceFile) {
        if (isPdfReference && referenceFile.data) {
          try {
            const images = await convertPdfToImages(referenceFile.data, 10);
            if (images.length > 0) {
              setGenerationStatus(`Đang đọc đề mẫu PDF (${images.length} trang) và tạo đề mới cùng form...`);
              images.forEach((img: any) => {
                fileParts.push({ inlineData: img.inlineData });
              });
            } else {
              setGenerationStatus('Đang gửi tệp PDF mẫu cho AI tạo đề mới...');
              fileParts.push({ inlineData: { data: referenceFile.data, mimeType: 'application/pdf' } });
            }
          } catch (e) {
            console.warn("PDF convert failed, sending raw PDF", e);
            setGenerationStatus('Đang gửi tệp PDF mẫu cho AI tạo đề mới...');
            fileParts.push({ inlineData: { data: referenceFile.data!, mimeType: 'application/pdf' } });
          }
        } else if (referenceFile.data && referenceFile.mimeType) {
          setGenerationStatus('Đang đọc ảnh đề mẫu và tạo đề mới cùng form...');
          fileParts.push({
            inlineData: { data: referenceFile.data, mimeType: referenceFile.mimeType }
          });
        }
      }

      const result = await geminiService.generateExamQuestionsStructured(prompt, fileParts);

      // Kiểm tra xem result có lỗi không
      if (result && result.error) {
        alert(`⚠️ ${result.error}\n\nVui lòng thử lại hoặc điều chỉnh yêu cầu.`);
        return;
      }

      if (!result || !result.questions || !Array.isArray(result.questions)) {
        alert("⚠️ AI không trả về đúng định dạng câu hỏi.\n\nVui lòng thử lại. Nếu lỗi vẫn tiếp diễn, hãy thử:\n1. Giảm số lượng câu hỏi\n2. Đơn giản hóa chủ đề\n3. Kiểm tra kết nối mạng");
        return;
      }

      if (result.questions.length === 0) {
        alert("⚠️ AI không tạo được câu hỏi nào.\n\nGợi ý:\n1. Thử lại với chủ đề cụ thể hơn\n2. Giảm số lượng câu hỏi\n3. Kiểm tra ma trận đề có hợp lý không");
        return;
      }

      const formatted: ExamQuestion[] = result.questions.map((q: any, i: number) => {
        const rawType = String(q?.type ?? '').toLowerCase();
        const rawOptions = Array.isArray(q?.options)
          ? q.options
          : Array.isArray(q?.choices)
            ? q.choices
            : Array.isArray(q?.answers)
              ? q.answers
              : undefined;
        const isEssay =
          rawType.includes('tự luận') ||
          rawType.includes('tu luan') ||
          rawType === 'essay' ||
          (!rawOptions && rawType !== '' && !rawType.includes('trắc nghiệm') && !rawType.includes('trac nghiem') && !rawType.includes('mcq'));

        const normalizedOptions = (!isEssay && Array.isArray(rawOptions) && rawOptions.length > 0)
          ? rawOptions.map((opt: any) => {
              if (typeof opt === 'string' || typeof opt === 'number') {
                return { text: stripOptionPrefix(String(opt)), image: '' };
              }
              return {
                text: stripOptionPrefix(String(opt?.text ?? opt?.content ?? opt?.label ?? opt?.value ?? '')),
                image: String(opt?.image ?? '')
              };
            })
          : undefined;

        const rawContent = q?.content ?? q?.question ?? q?.text ?? q?.prompt ?? q?.cauHoi ?? q?.cau_hoi ?? '';
        let contentStr = stripQuestionPrefix(typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent ?? ''));

        const forceEssay = isInlineTrueFalseFill(contentStr);
        const finalIsEssay = isEssay || forceEssay;

        let cleanImg = '';
        let visualSpec = q?.visualSpec && typeof q.visualSpec === 'object' && q.visualSpec.kind
          ? q.visualSpec
          : undefined;

        // Chặn AI gắn nhầm hình nối cột (matching_columns) vào câu trắc nghiệm điền dấu >, <, =
        if (
          visualSpec &&
          visualSpec.kind === 'matching_columns' &&
          !finalIsEssay &&
          /(điền dấu|>|<|=)/i.test(contentStr) &&
          !/nối/i.test(contentStr)
        ) {
          const leftExpr = Array.isArray(visualSpec.leftItems) ? visualSpec.leftItems.join('     ').trim() : '';
          if (leftExpr && !contentStr.includes(leftExpr)) {
            contentStr = `${contentStr}\n${leftExpr}`;
          }
          visualSpec = undefined;
        }

        if (visualSpec) {
          try {
            const built = buildVisualSvgString(visualSpec, {
              forceBlankEquationBoxes: /(viết phép tính|phép tính thích hợp)/i.test(contentStr),
            });
            cleanImg = built.svg;
          } catch (svgErr) {
            console.warn('Lỗi dựng SVG từ visualSpec:', svgErr);
          }
        }
        if (!cleanImg && typeof q?.image === 'string') {
          cleanImg = sanitizeEquationBoxSvg(normalizeSvgString(q.image), contentStr);
        }

        return {
          id: 'gen-' + Date.now().toString() + i,
          type: finalIsEssay ? 'Tự luận' : 'Trắc nghiệm',
          level: q?.level || 'Thông hiểu',
          content: contentStr,
          image: cleanImg,
          imagePrompt: typeof q?.imagePrompt === 'string' ? q.imagePrompt : (typeof q?.image_prompt === 'string' ? q.image_prompt : ''),
          visualSpec,
          options: finalIsEssay ? undefined : normalizedOptions,
          answer: typeof q?.answer === 'string' ? q.answer : String(q?.answer?.text ?? q?.answer ?? ''),
          explanation: typeof q?.explanation === 'string' ? q.explanation : String(q?.explanation ?? ''),
        };
      });

      const validQuestions = formatted.filter(q => String(q.content || '').trim() !== '' || String(q.image || '').trim() !== '');

      if (validQuestions.length === 0) {
        alert("⚠️ Không có câu hỏi hợp lệ nào được tạo.\n\nVui lòng thử lại với yêu cầu khác.");
        return;
      }

      setQuestions(validQuestions);
      setReadingPassage(typeof result.readingPassage === 'string' ? result.readingPassage : '');

      // Tự động cập nhật đúng môn học nếu AI nhận diện từ tệp đề mẫu PDF
      let effectiveSubject = config.subject;
      const rawDetected = typeof result.detectedSubject === 'string' ? result.detectedSubject.trim() : '';
      if (rawDetected) {
        const matchedSubject = Object.keys(SUBJECT_STRANDS).find(
          s => s.toLowerCase() === rawDetected.toLowerCase() || rawDetected.toLowerCase().includes(s.toLowerCase())
        );
        if (matchedSubject) {
          effectiveSubject = matchedSubject;
          if (matchedSubject !== config.subject) {
            setConfig(prev => ({ ...prev, subject: matchedSubject }));
          }
        }
      }

      const suggestedHeader = typeof result.examHeader === 'string' && result.examHeader.trim()
        ? result.examHeader.trim()
        : (typeof result.header === 'string' && result.header.trim() ? result.header.trim() : '');
      if (suggestedHeader && (isPdfReference || !examHeader)) {
        setExamHeader(suggestedHeader);
      } else if (!examHeader || isPdfReference) {
        setExamHeader(`ĐỀ KIỂM TRA ĐỊNH KỲ - MÔN ${effectiveSubject.toUpperCase()} LỚP ${config.grade}\nThời gian làm bài: ${Math.max(validQuestions.length, stats.total) * 3} phút`);
      }
      setViewMode('config');

      if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        setTimeout(() => {
          document.getElementById('exam-questions-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 150);
      }

      // Hiển thị thông báo thành công
      if (stats.total > 0 && validQuestions.length < stats.total) {
        alert(`✅ Đã tạo ${validQuestions.length}/${stats.total} câu hỏi.\n\nMột số câu không hợp lệ đã được lọc bỏ.`);
      }

      // Tự động vẽ hình minh họa AI cho các câu có imagePrompt (tranh đếm đồ vật, hoa quả, tình huống...)
      if (autoGenerateImages) {
        const hasPendingAiImages = validQuestions.some(q => !isRenderableVisual(q.image) && getQuestionImagePrompt(q).length > 0);
        if (hasPendingAiImages) {
          setIsGenerating(false);
          setGenerationStatus('');
          generateExamImages(validQuestions, false);
        }
      }
    } catch (error: any) {
      console.error("Exam Generation Error:", error);
      const msg = error.message || 'Lỗi không xác định';
      if (msg.includes("429") || msg.toLowerCase().includes("quota") || msg.includes("resource_exhausted")) {
        alert("⚠️ Hết lượt sử dụng miễn phí (Quota Exceeded).\n\nVui lòng vào Cài đặt (🔑) để nhập API Key mới.");
        try { window.dispatchEvent(new Event('openApiSettings')); } catch { }
      } else if (msg.includes("API key") || msg.includes("400")) {
        alert(`⚠️ Lỗi API Key: ${msg}\n\nVui lòng kiểm tra lại Key trong Cài đặt.`);
        try { window.dispatchEvent(new Event('openApiSettings')); } catch { }
      } else if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
        alert("⚠️ Mô hình AI hiện tại không khả dụng (404). Hệ thống đã tự động đặt lại cấu hình. Vui lòng thử lại.");
        localStorage.removeItem('preferred_gemini_model');
        localStorage.removeItem('preferred_gemini_version');
      } else {
        alert(`Lỗi khi AI đang soạn đề: ${msg}. Thầy/Cô vui lòng thử lại nhé!`);
      }
    } finally {
      setIsGenerating(false);
      setGenerationStatus('');
    }
  };

  const handleFileImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    Array.from(files).forEach(file => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const base64Data = (reader.result as string).split(',')[1];
        const isPdf = file.type === 'application/pdf';
        const newFile: Attachment = {
          type: isPdf ? 'file' : 'image',
          name: file.name,
          data: base64Data,
          mimeType: file.type
        };
        setPendingImportFiles(prev => [...prev, newFile]);
        // Tự động bắt đầu bóc tách sau khi file được thêm (không hỏi người dùng)
        setTimeout(() => {
          if (!isImporting) {
            try {
              handleImportOldExam();
            } catch (err) {
              console.warn('Auto-import failed to start:', err);
            }
          }
        }, 600);
      };
      reader.readAsDataURL(file);
    });
  };

  const handleImportOldExam = async () => {
    if (pendingImportFiles.length === 0) return;
    setIsImporting(true);

    const prompt = `Bạn là chuyên gia số hóa đề thi đa phương thức. Hãy trích xuất TOÀN BỘ câu hỏi từ các tài liệu đính kèm.
    
    YÊU CẦU ĐẶC BIỆT VỀ HÌNH ẢNH (BẮT BUỘC):
    - Rất nhiều câu hỏi trong file này có hình ảnh minh họa hoặc quy luật hình ảnh.
    - Bạn PHẢI trích xuất nội dung hình ảnh đó vào trường "image".
    - Nếu là hình học đơn giản: Hãy trả về mã SVG (chỉ thẻ <svg>...</svg>).
    - Nếu là hình ảnh phức tạp hoặc tranh vẽ: Hãy mô tả chi tiết bằng lời trong ngoặc vuông, ví dụ: "[HÌNH ẢNH: Một chiếc cân đĩa, bên trái có 2 quả táo, bên phải có 1 quả cam...]".
    - TUYỆT ĐỐI KHÔNG ĐỂ TRỐNG trường "image" nếu câu hỏi gốc có hình.
    
    YÊU CẦU VỀ QUY LUẬT:
    - Với các câu hỏi tìm quy luật dãy số/hình: Hãy mô tả rõ quy luật đó trong nội dung câu hỏi hoặc trường "explanation".
    - Đảm bảo trích xuất CHÍNH XÁC và ĐẦY ĐỦ số lượng câu hỏi có trong tài liệu.
    
    QUAN TRỌNG: KHÔNG trả về các câu hỏi rỗng (không có nội dung và không có hình ảnh).
    YÊU CẦU ĐỊNH DẠNG JSON CHÍNH XÁC:
      {
        "questions": [
          {
            "type": "Trắc nghiệm",
            "content": "Câu hỏi...",
            "image": "URL hoặc SVG hoặc Mô tả",
            "options": [
              { "text": "Đáp án A", "image": "" },
              { "text": "Đáp án B", "image": "" }
            ],
            "answer": "Đáp án đúng",
            "explanation": "Giải thích",
            "page_index": 0
          }
        ]
      }`;

    try {
      const finalFileParts: FilePart[] = [];
      const pageImageUrls: string[] = [];

      for (const f of pendingImportFiles) {
        if (f.mimeType === 'application/pdf' && f.data) {
          const images = await convertPdfToImages(f.data);
          if (images.length > 0) {
            images.forEach((img: any) => {
              finalFileParts.push({ inlineData: img.inlineData });
              if (img.dataUrl) pageImageUrls.push(img.dataUrl);
            });
          } else {
            finalFileParts.push({ inlineData: { data: f.data, mimeType: f.mimeType! } });
          }
        } else if (f.data && f.mimeType) {
          finalFileParts.push({ inlineData: { data: f.data, mimeType: f.mimeType } });
          if (f.mimeType.startsWith('image/') && f.data.startsWith('data:')) {
            pageImageUrls.push(`data:${f.mimeType};base64,${f.data}`);
          }
        }
      }

      // Cập nhật prompt để yêu cầu AI trả về page_index
      // Chạy OCR trên các trang ảnh (nếu có) để giúp AI đọc chính xác hơn
      let ocrNotes = '';
      try {
        if (pageImageUrls.length > 0) {
          const ocrTexts = await ocrImages(pageImageUrls, 'vie+eng');
          ocrNotes = ocrTexts.map((t, i) => t ? `OCR_PAGE_${i}: ${t.replace(/\n/g, ' ')}\n` : '').join('\n');
        }
      } catch (err) {
        console.warn('OCR step failed, continuing without OCR notes', err);
      }

      const enhancedPrompt = prompt + "\n" + (ocrNotes ? `THÔNG TIN OCR:\n${ocrNotes}\n` : '') + "QUAN TRỌNG: Nếu câu hỏi nằm trên một trang cụ thể, hãy trả về thuộc tính 'page_index' (số thứ tự trang trong file, bắt đầu từ 0).";

      const extractQuestions = (result: any) => {
        if (result && Array.isArray(result.questions)) return result.questions;
        if (Array.isArray(result)) return result;
        if (result && typeof result === 'object') {
          const key = Object.keys(result).find(k => Array.isArray(result[k]) && result[k].length > 0);
          if (key) return result[key];
        }
        return [];
      };

      const runExtraction = async (filePartsToUse: FilePart[]) => {
        const result = await geminiService.generateExamQuestionsStructured(enhancedPrompt, filePartsToUse);
        return { result, rawQuestions: extractQuestions(result) };
      };

      let { result, rawQuestions } = await runExtraction(finalFileParts);

      // Hàm kiểm tra câu hỏi hợp lệ (có nội dung hoặc hình ảnh)
      const isValidRawQuestion = (q: any) => {
        const c = q.content || q.question || '';
        const i = q.image || '';
        return c.toString().trim().length > 0 || i.toString().trim().length > 0;
      };

      // Lọc sơ bộ kết quả từ AI để loại bỏ câu hỏi rỗng
      rawQuestions = rawQuestions.filter(isValidRawQuestion);

      // Fallback: Nếu không tìm thấy câu hỏi và file quá dài, thử lại với 10 trang đầu
      if (rawQuestions.length === 0 && finalFileParts.length > 10) {
        const fallbackParts = finalFileParts.slice(0, 10);
        const fallbackRun = await runExtraction(fallbackParts);
        result = fallbackRun.result;
        rawQuestions = fallbackRun.rawQuestions.filter(isValidRawQuestion);
      }

      if (rawQuestions.length === 0) {
        throw new Error("AI không tìm thấy câu hỏi nào. Vui lòng thử lại với file PDF ít trang hơn hoặc dùng công cụ Cắt PDF.");
      }

      const extractInlineImage = (text?: string) => {
        if (!text) return { text: '', image: '' };
        const svgMatch = text.match(/<svg[\s\S]*?<\/svg>/i);
        if (svgMatch) {
          return {
            text: text.replace(svgMatch[0], '').trim(),
            image: svgMatch[0]
          };
        }
        const bracketMatch = text.match(/\[(HÌNH ẢNH|HINH ANH|IMAGE|IMG|HÌNH)\s*:\s*([\s\S]*?)\]/i);
        if (bracketMatch) {
          return {
            text: text.replace(bracketMatch[0], '').trim(),
            image: bracketMatch[0]
          };
        }
        const inlineMatch = text.match(/(?:^|\n)\s*(HÌNH ẢNH|HINH ANH|IMAGE|IMG|HÌNH)\s*[:\-]\s*([^\n]+)/i);
        if (inlineMatch) {
          return {
            text: text.replace(inlineMatch[0], '').trim(),
            image: `[HÌNH ẢNH: ${inlineMatch[2].trim()}]`
          };
        }
        return { text, image: '' };
      };

      const shouldAttachImage = (text?: string) => {
        if (!text) return false;
        return /(hình|ảnh|image|img)/i.test(text);
      };

      let pageImageIndex = 0;

      const formatted: ExamQuestion[] = rawQuestions.map((q: any, i: number) => {
        const normalizedContent = extractInlineImage(q.content || q.question || '');

        // Chuẩn hóa dữ liệu options để đảm bảo cấu trúc {text, image}
        const normalizedOptions = (q.type === 'Trắc nghiệm' && Array.isArray(q.options))
          ? q.options.map((opt: any) => {
            if (typeof opt === 'string') {
              const normalizedOpt = extractInlineImage(opt);
              return { text: normalizedOpt.text, image: normalizedOpt.image };
            }
            // Đảm bảo object luôn có cả text và image
            const normalizedOpt = extractInlineImage(opt.text || '');
            return { text: normalizedOpt.text, image: opt.image || normalizedOpt.image || '' };
          })
          : undefined;

        let image = q.image || normalizedContent.image || '';

        // LOGIC GÁN ẢNH THÔNG MINH:
        // 1. Nếu AI trả về page_index, dùng chính xác ảnh trang đó
        if (typeof q.page_index === 'number' && pageImageUrls[q.page_index]) {
          image = pageImageUrls[q.page_index];
        }
        // 2. Fallback: Nếu câu hỏi có từ khóa "hình ảnh" mà chưa có ảnh, lấy ảnh theo thứ tự
        else if (!image && shouldAttachImage(normalizedContent.text) && pageImageUrls[pageImageIndex]) {
          image = pageImageUrls[pageImageIndex++];
        }

        // XÁC THỰC CÂU HỎI HỢP LỆ:
        // - Phải có nội dung text (không chỉ khoảng trắng)
        // - HOẶC có ảnh hợp lệ từ page_index
        // - KHÔNG chấp nhận câu chỉ có mô tả [HÌNH ẢNH: ...] mà không có nội dung thực
        const hasValidTextContent = normalizedContent.text && normalizedContent.text.trim().length > 3 && !normalizedContent.text.match(/^\[?HÌNH\s*ẢNH\]?\s*:/i);
        const hasValidImage = image && (image.startsWith('data:image') || image.startsWith('<svg'));
        const hasPageIndexWithImage = typeof q.page_index === 'number' && pageImageUrls[q.page_index];

        // Nếu không có nội dung hợp lệ và không có ảnh hợp lệ từ page_index, bỏ qua câu này
        if (!hasValidTextContent && !hasValidImage && !hasPageIndexWithImage) {
          return null; // Mark for filtering
        }

        return {
          id: 'imp-' + Date.now().toString() + i,
          type: q.type || 'Trắc nghiệm',
          level: q.level || 'Thông hiểu',
          content: normalizedContent.text,
          image: image,
          options: normalizedOptions,
          answer: q.answer || '',
          explanation: q.explanation || '',
        };
      }).filter((q): q is ExamQuestion => q !== null && (q.content.trim() !== '' || q.image.trim() !== '')); // Lọc lần cuối các câu hỏi rỗng

      if (formatted.length === 0) {
        throw new Error("Không tìm thấy câu hỏi hợp lệ nào sau khi xử lý.");
      }

      setQuestions(prev => [...prev, ...formatted]);
      if (result.readingPassage) setReadingPassage(result.readingPassage);
      setShowImportModal(false);
      setPendingImportFiles([]);
      alert(`Đã bóc tách thành công ${formatted.length} câu hỏi từ ${pendingImportFiles.length} trang tài liệu.`);
    } catch (error: any) {
      console.error(error);
      alert(`Lỗi bóc tách tài liệu: ${error.message}`);
    } finally {
      setIsImporting(false);
    }
  };

  const exportText = () => {
    if (questions.length === 0) return;
    let text = (examHeader || "ĐỀ THI") + "\n\n";

    if (readingPassage) {
      text += "PHẦN ĐỌC HIỂU VĂN BẢN\n";
      text += "---------------------------------\n";
      text += readingPassage + "\n";
      text += "---------------------------------\n\n";
    }

    const mcqs = questions.filter(q => q.type === 'Trắc nghiệm');
    const essays = questions.filter(q => q.type === 'Tự luận');

    if (mcqs.length > 0) {
      text += "I. PHẦN TRẮC NGHIỆM\n\n";
      mcqs.forEach((q, i) => {
        text += `Câu ${i + 1}: ${q.content}\n`;
        if (q.image) text += `[HÌNH ẢNH: ${q.image.substring(0, 100)}...]\n`;
        q.options?.forEach((o, j) => {
          const optText = stripOptionPrefix(typeof o === 'string' ? o : (o?.text || ''));
          text += `${String.fromCharCode(65 + j)}. ${optText}\n`;
        });
        text += "\n";
      });
    }
    if (essays.length > 0) {
      text += "II. PHẦN TỰ LUẬN\n\n";
      essays.forEach((q, i) => {
        text += `Câu ${mcqs.length + i + 1}: ${q.content}\n`;
        if (q.image) text += `[HÌNH ẢNH: ${q.image.substring(0, 100)}...]\n`;
        text += "\n";
      });
    }
    text += "---------------------------------------------------------------\nĐÁP ÁN VÀ HƯỚNG DẪN CHẤM\n\n";
    questions.forEach((q, i) => text += `Câu ${i + 1}: ${q.answer}\n${q.explanation ? `(Giải thích: ${q.explanation})\n` : ''}\n`);
    onExportToWorkspace(text);
  };

  const handleShuffleQuestions = () => {
    if (questions.length < 2) return;
    setQuestions(prev => {
      const shuffled = [...prev];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      return shuffled;
    });
    alert("Đã xáo trộn thứ tự các câu hỏi.");
  };

  const handleShuffleAnswers = () => {
    setQuestions(prev => {
      const newQuestions = prev.map(q => {
        if (q.type !== 'Trắc nghiệm' || !q.options || q.options.length < 2) {
          return q;
        }

        // Tách nhãn đáp án đúng
        const answerPrefixMatch = q.answer.match(/^[A-D][\.\:]\s*/);
        const correctAnswerText = answerPrefixMatch
          ? q.answer.substring(answerPrefixMatch[0].length).trim()
          : q.answer.trim();

        // Tìm đáp án nguyên bản
        const originalOption = q.options.find(opt => {
          const optText = typeof opt === 'string' ? opt : opt.text;
          return optText.trim() === correctAnswerText;
        });

        if (!originalOption) return q;

        const shuffledOptions = [...q.options];
        for (let i = shuffledOptions.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [shuffledOptions[i], shuffledOptions[j]] = [shuffledOptions[j], shuffledOptions[i]];
        }

        const newCorrectIndex = shuffledOptions.findIndex(opt => {
          const optText = typeof opt === 'string' ? opt : opt.text;
          const origText = typeof originalOption === 'string' ? originalOption : originalOption.text;
          return optText.trim() === origText.trim();
        });

        if (newCorrectIndex === -1) return q;

        const newAnswerLetter = String.fromCharCode('A'.charCodeAt(0) + newCorrectIndex);
        const finalOptText = typeof originalOption === 'string' ? originalOption : originalOption.text;
        const newAnswer = `${newAnswerLetter}. ${finalOptText}`;

        return { ...q, options: shuffledOptions, answer: newAnswer };
      });
      return newQuestions;
    });
    alert("Đã xáo trộn các đáp án trắc nghiệm.");
  };

  const handleSaveExam = () => {
    if (questions.length === 0) return;
    const examName = prompt("Nhập tên để lưu đề thi này:", examHeader.split('\n')[0] || `Đề thi ngày ${new Date().toLocaleDateString()}`);
    if (!examName) return;

    const newExam: SavedExam = {
      id: Date.now().toString(), name: examName, questions, readingPassage, examHeader, timestamp: new Date().toISOString(),
    };

    const updatedHistory = [newExam, ...savedExams.filter(e => e.id !== newExam.id)].slice(0, 20);
    setSavedExams(updatedHistory);
    localStorage.setItem('edu_exam_history', JSON.stringify(updatedHistory));
    alert("Đã lưu đề thi thành công!");
  };

  const handleLoadExam = (exam: SavedExam) => {
    if (questions.length > 0 && !window.confirm("Thao tác này sẽ thay thế đề thi hiện tại. Bạn có chắc chắn?")) return;
    setQuestions(exam.questions);
    setReadingPassage(exam.readingPassage);
    setExamHeader(exam.examHeader);
    setShowHistory(false);
  };

  const handleDeleteExam = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const updated = savedExams.filter(p => p.id !== id);
    setSavedExams(updated);
    localStorage.setItem('edu_exam_history', JSON.stringify(updated));
  };

  const handleCreateAssignment = () => {
    if (onCreateAssignment) {
      const title = examHeader.split('\n')[0] || `Bài kiểm tra ${config.subject}`;
      const newId = onCreateAssignment(title);
      setCreatedAssignmentId(newId);
    }
  };

  const removeQuestion = (id: string) => {
    setQuestions(prev => prev.filter(q => q.id !== id));
  };

  const addOption = (qId: string) => {
    setQuestions(prev => prev.map(q => {
      if (q.id === qId) {
        const newOpt = { text: '', image: '' };
        return { ...q, options: [...(q.options || []), newOpt] };
      }
      return q;
    }));
  };

  const removeOption = (qId: string, idx: number) => {
    setQuestions(prev => prev.map(q => {
      if (q.id === qId && q.options) {
        return { ...q, options: q.options.filter((_, i) => i !== idx) };
      }
      return q;
    }));
  };

  const addQuestion = () => {
    const newQ: ExamQuestion = {
      id: `manual-${Date.now()}`,
      type: 'Trắc nghiệm',
      level: 'Thông hiểu',
      content: 'Câu hỏi mới...',
      options: [
        { text: '', image: '' },
        { text: '', image: '' },
        { text: '', image: '' },
        { text: '', image: '' }
      ],
      answer: '',
      explanation: ''
    };
    setQuestions(prev => [...prev, newQ]);
  };

  const renderImage = (imageSrc?: string) => {
    if (!imageSrc) return null;
    const trimmedSrc = imageSrc.trim();
    if (trimmedSrc.startsWith('<svg')) {
      return (
        <div className="my-4 p-4 bg-white rounded-2xl border border-slate-100 flex justify-center shadow-inner" dangerouslySetInnerHTML={{ __html: trimmedSrc }} />
      );
    }
    // Hỗ trợ hiển thị ảnh từ URL hoặc Base64
    if (/^(http|https|data:image)/i.test(trimmedSrc)) {
      return (
        <div className="my-4 flex justify-center">
          <img src={trimmedSrc} alt="Minh họa" className="max-h-64 rounded-2xl border border-slate-200 shadow-sm object-contain" />
        </div>
      );
    }
    return (
      <div className="my-4 p-4 bg-indigo-50/50 rounded-2xl border border-indigo-100 flex items-start space-x-3">
        <i className="fas fa-image text-indigo-400 mt-1"></i>
        <p className="text-xs font-medium text-indigo-700 italic">{imageSrc}</p>
      </div>
    );
  };

  const handleShareLink = async (viewMode: 'link' | 'code' = 'link') => {
    if (questions.length === 0) return;

    // Kiem tra xem co anh Base64 hoac SVG
    const hasBase64Images = questions.some(q => q.image && q.image.startsWith('data:image'));
    const hasSvgImages = questions.some(q => q.image && q.image.startsWith('<'));
    const hasAnyImages = hasBase64Images || hasSvgImages;

    if (viewMode === 'link' && hasAnyImages) {
      const confirmMsg = "Canh bao: De thi co chua HINH ANH.\n\nLink se co gang nen de giu anh, nhung neu van qua dai, anh se bi bo.\n\nDe dam bao giu anh, hay dung 'Copy Ma De'.\n\nTiep tuc tao Link?";
      if (!window.confirm(confirmMsg)) return;
    }

    try {
      // 1. Toi uu hoa du lieu - LUON GIU ANH
      const prepareData = (stripImages: boolean = false) => {
        return {
          s: config.subject,
          g: config.grade,
          aid: createdAssignmentId,
          q: questions.map(q => {
            let explanation = q.explanation || '';
            let image = q.image || '';

            // Chi bo anh neu buoc phai
            if (stripImages) {
              image = '';
            }

            // Rut gon explanation
            if (explanation.length > 100) {
              explanation = explanation.substring(0, 97) + '...';
            }

            const item = [
              q.type === 'Trắc nghiệm' ? 1 : 0,
              q.content,
              q.options || [],
              q.answer,
              explanation,
              image
            ];

            while (item.length > 1 && (!item[item.length - 1] || (Array.isArray(item[item.length - 1]) && (item[item.length - 1] as any).length === 0))) {
              item.pop();
            }
            return item;
          })
        };
      };

      // 2. Encode Base64 AN TOÀN với xử lý ký tự đặc biệt
      const encodeData = async (data: any) => {
        try {
          // Stringify với replacer để xử lý ký tự đặc biệt
          const json = JSON.stringify(data, (key, value) => {
            // Giữ nguyên giá trị, nhưng đảm bảo không có ký tự điều khiển
            if (typeof value === 'string') {
              // Loại bỏ các ký tự điều khiển không hợp lệ (U+0000 đến U+001F trừ \n, \r, \t)
              return value.replace(/[\u0000-\u0008\u000B-\u000C\u000E-\u001F]/g, '');
            }
            return value;
          });

          // Kiểm tra JSON hợp lệ
          JSON.parse(json); // Validate trước khi encode

          // Sử dụng Blob + FileReader để encode Base64 nhanh và không bị lỗi stack overflow
          const blob = new Blob([json], { type: 'application/json' });
          return new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const base64 = (reader.result as string).split(',')[1];
              resolve(base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
            };
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
        } catch (error) {
          console.error("Encoding error:", error);
          throw new Error("Không thể mã hóa dữ liệu. Vui lòng kiểm tra nội dung câu hỏi.");
        }
      };

      // 3. Nén dữ liệu (Gzip Compression) - GIẢM 60-70% DUNG LƯỢNG
      const compressData = async (data: any): Promise<string | null> => {
        // @ts-ignore
        if (!window.CompressionStream) return null;
        try {
          const json = JSON.stringify(data);
          const stream = new Blob([json]).stream();
          // @ts-ignore
          const compressed = stream.pipeThrough(new CompressionStream('gzip'));
          const response = new Response(compressed);
          const blob = await response.blob();
          return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const base64 = (reader.result as string).split(',')[1];
              // URL Safe & Prefix v2_
              const urlSafe = base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
              resolve('v2_' + urlSafe);
            };
            reader.readAsDataURL(blob);
          });
        } catch (e) {
          console.error("Compression error:", e);
          return null;
        }
      };

      // Thu nén truoc, neu không ho tro thi dung cách cu
      // Luon thu giu anh, chi bo neu link qua dai
      let stripImages = false;
      let currentData = prepareData(false);
      let finalCode = await compressData(currentData) || await encodeData(currentData);

      if (viewMode === 'code') {
        await navigator.clipboard.writeText(finalCode);
        alert(`Đã sao chép MÃ ĐỀ THI (Bao gồm đầy đủ hình ảnh).\n\nHướng dẫn: Gửi mã này cho học sinh qua Zalo/Mess.`);
        return;
      }

      let url = '';
      try {
        const res = await fetch('/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ payload: finalCode }),
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.id) {
            url = `${window.location.origin}${window.location.pathname}?s=${encodeURIComponent(data.id)}`;
          }
        }
      } catch (e) {
        console.warn('[ExamCreator] Cloud short link fallback:', e);
      }

      if (!url) {
        url =
          finalCode.length <= 3800
            ? `${window.location.origin}${window.location.pathname}?exam=${finalCode}`
            : `${window.location.origin}${window.location.pathname}#exam=${finalCode}`;
      }

      let copied = false;
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = url;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          copied = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {
          copied = false;
        }
      }

      if (copied) {
        alert(`✅ Đã tạo & sao chép Link đề thi ĐẦY ĐỦ 100% HÌNH ẢNH!\n\n${url.length < 120 ? `Link rút gọn: ${url}\n\n` : ''}Gửi ngay cho học sinh để bắt đầu luyện tập.`);
      } else {
        window.prompt('✅ Đã tạo Link đề thi ĐẦY ĐỦ HÌNH ẢNH! Thầy/Cô nhấn Ctrl+C để sao chép Link bên dưới:', url);
      }
      return;

    } catch (e: any) {
      console.error("Link generation error:", e);
      alert(`❌ Lỗi tạo link: ${e.message || 'Không xác định'}\n\nThầy/Cô hãy thử:\n1. Rút ngắn nội dung câu hỏi\n2. Giảm số lượng câu hỏi\n3. Dùng "Copy Mã Đề" thay vì Link`);
    }
  };

  const updateQuestionField = (id: string, field: keyof ExamQuestion, value: any) => {
    setQuestions(prev => prev.map(q => q.id === id ? { ...q, [field]: value } : q));
  };

  const updateOption = (qId: string, optIdx: number, value: string, isImage: boolean = false) => {
    setQuestions(prev => prev.map(q => {
      if (q.id === qId && q.options) {
        const newOpts = [...q.options];
        const currentOpt = newOpts[optIdx];

        if (typeof currentOpt === 'string') {
          newOpts[optIdx] = isImage ? { text: currentOpt, image: value } : { text: value, image: '' };
        } else {
          newOpts[optIdx] = isImage ? { ...currentOpt, image: value } : { ...currentOpt, text: value };
        }

        return { ...q, options: newOpts };
      }
      return q;
    }));
  };

  return (
    <div className="flex flex-col lg:flex-row lg:h-full gap-4 sm:gap-6 animate-in fade-in duration-500 overflow-y-auto lg:overflow-hidden p-3 sm:p-0 relative">
      <div className="w-full lg:w-[400px] lg:flex-shrink-0 flex flex-col space-y-4 lg:overflow-y-auto custom-scrollbar pb-2 lg:pb-6 lg:pr-2">
        <div className="bg-white p-4 sm:p-6 rounded-3xl sm:rounded-[32px] border border-slate-200 shadow-sm space-y-5 sm:space-y-6">
          <div className="flex flex-col space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black uppercase tracking-widest text-slate-800">Ma trận & Cấu hình</h3>
              <div className="bg-emerald-50 px-3 py-1 rounded-full border border-emerald-100 flex items-center space-x-2">
                <span className="text-[10px] font-black text-emerald-600 uppercase">{stats.total} câu</span>
              </div>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[9px] font-black text-slate-400 uppercase tracking-wider mr-1">Chọn nhanh:</span>
              {[5, 10, 15].map(num => (
                <button
                  key={num}
                  type="button"
                  onClick={() => applyQuickSetup(num)}
                  className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-600 border border-indigo-100 text-[10px] font-black hover:bg-indigo-100 active:scale-95 transition-all"
                >
                  {num} câu
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <select value={config.subject} onChange={e => setConfig({ ...config, subject: e.target.value })} className="bg-slate-50 border border-slate-100 rounded-xl px-3 py-2.5 text-xs font-bold outline-none">
                {Object.keys(SUBJECT_STRANDS).map(sub => <option key={sub} value={sub}>{sub}</option>)}
              </select>
              <select value={config.grade} onChange={e => setConfig({ ...config, grade: e.target.value })} className="bg-slate-50 border border-slate-100 rounded-xl px-3 py-2.5 text-xs font-bold outline-none">
                {[1, 2, 3, 4, 5].map(g => <option key={g} value={g.toString()}>Lớp {g}</option>)}
              </select>
            </div>

            <div>
              <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-1">Chủ đề / Lời nhắc</label>
              <textarea
                value={config.topic}
                onChange={e => setConfig({ ...config, topic: e.target.value })}
                placeholder="Nhập chủ đề, nội dung chi tiết cần kiểm tra..."
                className="w-full mt-1 bg-slate-50 border border-slate-100 rounded-xl px-3 py-2 text-xs font-bold outline-none focus:ring-2 focus:ring-indigo-500 h-24 resize-none"
              />
              <div className="mt-3 p-3 bg-slate-50/80 rounded-2xl border border-slate-100 space-y-2.5">
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest flex items-center gap-1.5">
                  <i className="fas fa-file-pdf text-rose-500"></i>
                  <span>Tạo đề từ đề mẫu PDF / Ảnh mẫu</span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => pdfReferenceInputRef.current?.click()}
                    className={`flex-1 min-w-[130px] px-3 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider transition-all flex items-center justify-center border ${
                      isPdfReference
                        ? 'bg-rose-600 text-white border-rose-600 shadow-sm hover:bg-rose-700'
                        : 'bg-rose-50 border-rose-200 text-rose-600 hover:bg-rose-100'
                    }`}
                  >
                    <i className="fas fa-file-pdf mr-1.5"></i>
                    {isPdfReference ? 'Đổi đề mẫu PDF' : 'Chọn đề mẫu PDF'}
                  </button>
                  <button
                    type="button"
                    onClick={() => referenceFileInputRef.current?.click()}
                    className={`px-3 py-2 rounded-xl text-[10px] font-bold transition-all flex items-center justify-center border ${
                      referenceFile && !isPdfReference
                        ? 'bg-indigo-600 text-white border-indigo-600 hover:bg-indigo-700'
                        : 'bg-white border-indigo-200 text-indigo-600 hover:bg-indigo-50'
                    }`}
                  >
                    <i className="fas fa-image mr-1.5"></i>
                    {referenceFile && !isPdfReference ? 'Đổi ảnh' : 'Ảnh mẫu'}
                  </button>
                  <input ref={pdfReferenceInputRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={handlePdfReferenceChange} />
                  <input ref={referenceFileInputRef} type="file" accept="image/*,application/pdf" className="hidden" onChange={handleReferenceFileChange} />
                </div>

                {referenceFile && (
                  <div className={`p-2.5 rounded-xl border space-y-2 ${isPdfReference ? 'bg-rose-50/70 border-rose-200' : 'bg-indigo-50 border-indigo-100'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <i className={`fas ${isPdfReference ? 'fa-file-pdf text-rose-600' : 'fa-image text-indigo-600'} text-sm shrink-0`}></i>
                        <div className="min-w-0">
                          <div className={`text-[10px] font-black truncate ${isPdfReference ? 'text-rose-800' : 'text-indigo-800'}`}>{referenceFile.name}</div>
                          {referenceFileSize > 0 && (
                            <div className="text-[9px] text-slate-400 font-bold">
                              {referenceFileSize >= 1024 * 1024
                                ? `${(referenceFileSize / (1024 * 1024)).toFixed(2)} MB`
                                : `${(referenceFileSize / 1024).toFixed(1)} KB`}
                            </div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => { setReferenceFile(null); setReferenceFileSize(0); }}
                        className="text-rose-500 hover:text-rose-700 px-1.5 py-1 rounded-lg hover:bg-white/80 transition-all text-xs shrink-0"
                        title="Xóa tệp mẫu"
                      >
                        <i className="fas fa-times"></i>
                      </button>
                    </div>

                    {isPdfReference && (
                      <div className="pt-1 border-t border-rose-200/70 space-y-1.5">
                        <div className="text-[9px] font-black text-rose-700 uppercase tracking-wider">Chế độ tạo đề từ PDF:</div>
                        <div className="grid grid-cols-2 gap-1.5">
                          <button
                            type="button"
                            onClick={() => setPdfCloneMode('variant')}
                            className={`px-2 py-1.5 rounded-lg text-[9px] font-black transition-all border ${
                              pdfCloneMode === 'variant'
                                ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
                                : 'bg-white text-slate-600 border-rose-200 hover:bg-rose-50'
                            }`}
                          >
                            Đúng form, chỉ đổi số
                          </button>
                          <button
                            type="button"
                            onClick={() => setPdfCloneMode('similar')}
                            className={`px-2 py-1.5 rounded-lg text-[9px] font-black transition-all border ${
                              pdfCloneMode === 'similar'
                                ? 'bg-rose-600 text-white border-rose-600 shadow-sm'
                                : 'bg-white text-slate-600 border-rose-200 hover:bg-rose-50'
                            }`}
                          >
                            Đề mới tương tự
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <p className="text-[9px] text-slate-400 italic leading-relaxed">
                  {isPdfReference
                    ? 'AI sẽ đọc đề mẫu PDF (cấu trúc trắc nghiệm/tự luận, thang điểm, hình vẽ, bài đọc hiểu) để tạo đề mới hoàn toàn mà không cần nhập ma trận.'
                    : 'Tải đề mẫu PDF hoặc ảnh mẫu để AI tạo đề mới có cấu trúc và độ khó tương tự.'}
                </p>
              </div>
            </div>

            <div className="space-y-3 pt-2">
              {Object.entries(strandMatrix).map(([strand, levels]) => (
                <div key={strand} className="p-4 bg-slate-50 rounded-2xl border border-slate-100">
                  <div className="flex items-center justify-between mb-3">
                    {editingStrand === strand ? (
                      <input
                        autoFocus
                        type="text"
                        value={tempStrandName}
                        onChange={(e) => setTempStrandName(e.target.value)}
                        onBlur={handleSaveStrandName}
                        onKeyDown={(e) => e.key === 'Enter' && handleSaveStrandName()}
                        className="flex-1 bg-white border border-indigo-300 rounded-lg px-2 py-1 text-[10px] font-black text-indigo-700 uppercase tracking-widest outline-none focus:ring-2 focus:ring-indigo-200"
                      />
                    ) : (
                      <div className="flex items-center space-x-2 group cursor-pointer flex-1 min-w-0" onClick={() => { setEditingStrand(strand); setTempStrandName(strand); }} title="Nhấn để sửa tên mạch">
                        <h4 className="text-[10px] font-black text-indigo-600 uppercase tracking-widest truncate">{strand}</h4>
                        <i className="fas fa-pen text-[8px] text-slate-300 group-hover:text-indigo-400 transition-colors"></i>
                      </div>
                    )}
                    {!editingStrand && (
                      <button
                        onClick={() => { if (window.confirm(`Xóa mạch "${strand}" khỏi ma trận?`)) { const newM = { ...strandMatrix }; delete newM[strand]; setStrandMatrix(newM); } }}
                        className="ml-2 text-slate-300 hover:text-rose-500 transition-colors"
                        title="Xóa mạch này"
                      >
                        <i className="fas fa-times"></i>
                      </button>
                    )}
                  </div>
                  <div className="space-y-2">
                    {COGNITIVE_LEVELS.map(level => (
                      <div key={level} className="grid grid-cols-5 gap-2 items-center">
                        <span className="col-span-2 text-[9px] font-bold text-slate-500 uppercase">{level}</span>
                        <div className="col-span-3 flex items-center space-x-2">
                          <div className="flex-1 flex items-center justify-between bg-white px-2 py-1 rounded-lg border border-slate-100">
                            <button onClick={() => updateCount(strand, level, 'mcq', -1)} className="text-[8px] text-slate-300"><i className="fas fa-minus"></i></button>
                            <span className="text-[10px] font-black text-slate-700">{levels[level].mcq} <small className="text-[7px] text-slate-300">TN</small></span>
                            <button onClick={() => updateCount(strand, level, 'mcq', 1)} className="text-[8px] text-slate-300"><i className="fas fa-plus"></i></button>
                          </div>
                          <div className="flex-1 flex items-center justify-between bg-indigo-50 px-2 py-1 rounded-lg border border-indigo-100">
                            <button onClick={() => updateCount(strand, level, 'essay', -1)} className="text-[8px] text-indigo-300"><i className="fas fa-minus"></i></button>
                            <span className="text-[10px] font-black text-indigo-700">{levels[level].essay} <small className="text-[7px] text-indigo-300">TL</small></span>
                            <button onClick={() => updateCount(strand, level, 'essay', 1)} className="text-[8px] text-indigo-300"><i className="fas fa-plus"></i></button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between gap-3 p-3 bg-amber-50/70 rounded-2xl border border-amber-200/80">
              <div className="min-w-0">
                <div className="text-[10px] font-black text-amber-800 uppercase tracking-wider flex items-center gap-1.5">
                  <i className="fas fa-palette text-amber-600"></i>
                  <span>Tự động tạo hình ảnh như đề mẫu</span>
                </div>
                <p className="text-[9px] text-amber-700/80 mt-0.5 leading-snug">Tự vẽ hình học (SVG) & tranh minh họa AI cho các câu có hình.</p>
              </div>
              <button
                type="button"
                onClick={() => setAutoGenerateImages(prev => !prev)}
                className={`w-11 h-6 rounded-full transition-colors relative shrink-0 ${autoGenerateImages ? 'bg-emerald-500' : 'bg-slate-300'}`}
                title="Bật/tắt tự động tạo hình ảnh minh họa"
              >
                <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${autoGenerateImages ? 'left-[22px]' : 'left-0.5'}`} />
              </button>
            </div>

            <button onClick={handleGenerate} disabled={isGenerating || (stats.total === 0 && !referenceFile)} className={`w-full py-4 text-white rounded-2xl font-black text-[10px] uppercase shadow-xl transition-all active:scale-95 disabled:opacity-50 ${isPdfReference ? 'bg-rose-600 hover:bg-rose-700' : 'bg-indigo-600 hover:bg-indigo-700'}`}>
              {isGenerating ? <i className="fas fa-spinner fa-spin mr-2"></i> : <i className={`fas ${isPdfReference ? 'fa-file-pdf' : 'fa-wand-magic-sparkles'} mr-2`}></i>}
              {isGenerating ? (generationStatus || 'AI đang soạn đề...') : (isPdfReference ? 'Tạo đề mới từ PDF mẫu' : 'Bắt đầu tạo đề AI')}
            </button>
          </div>
        </div>
      </div>

      <div id="exam-questions-panel" className="w-full lg:flex-1 flex flex-col bg-white rounded-3xl sm:rounded-[40px] border border-slate-200 shadow-sm lg:overflow-hidden min-h-[420px] lg:min-h-0 shrink-0">
        <div className="px-4 sm:px-8 py-3 sm:py-4 border-b border-slate-100 flex flex-wrap gap-2 items-center justify-between bg-slate-50/50">
          <div className="flex space-x-2">
            <button onClick={() => setViewMode('config')} className={`px-3 sm:px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all ${viewMode === 'config' ? 'bg-indigo-600 text-white shadow-lg' : 'text-slate-400'}`}>Xem câu hỏi</button>
            <button onClick={() => setViewMode('matrix')} className={`px-3 sm:px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all ${viewMode === 'matrix' ? 'bg-indigo-600 text-white shadow-lg' : 'text-slate-400'}`}>Xem ma trận</button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {questions.length > 0 && (
              <>
                <button
                  onClick={() => generateExamImages(questions, !questions.some(q => !isRenderableVisual(q.image) && getQuestionImagePrompt(q).length > 0))}
                  disabled={isGeneratingImages}
                  className="px-4 py-2 bg-pink-50 text-pink-600 rounded-xl text-[10px] font-black uppercase border border-pink-200 hover:bg-pink-100 transition-all disabled:opacity-50"
                  title="Tự động vẽ tranh minh họa AI cho các câu hỏi cần hình"
                >
                  <i className={`fas ${isGeneratingImages ? 'fa-spinner fa-spin' : 'fa-palette'} mr-2`}></i>
                  {isGeneratingImages ? `Đang vẽ (${imageGenProgress.current}/${imageGenProgress.total})` : 'Vẽ ảnh AI'}
                </button>
                <button onClick={handleShuffleQuestions} className="px-4 py-2 bg-slate-50 text-slate-600 rounded-xl text-[10px] font-black uppercase border border-slate-200 hover:bg-slate-100 transition-all" title="Xáo trộn thứ tự các câu hỏi">
                  <i className="fas fa-random mr-2"></i>Xáo câu
                </button>
                <button onClick={handleShuffleAnswers} className="px-4 py-2 bg-slate-50 text-slate-600 rounded-xl text-[10px] font-black uppercase border border-slate-200 hover:bg-slate-100 transition-all" title="Xáo trộn thứ tự các đáp án trắc nghiệm">
                  <i className="fas fa-shuffle mr-2"></i>Xáo đáp án
                </button>
                <button onClick={handleSaveExam} className="px-4 py-2 bg-emerald-50 text-emerald-600 rounded-xl text-[10px] font-black uppercase border border-emerald-100 hover:bg-emerald-100 transition-all">
                  <i className="fas fa-save mr-2"></i>Lưu đề
                </button>
              </>
            )}
            {questions.length > 0 && (
              <>
                <div className="flex space-x-1">
                  <button onClick={() => handleShareLink('link')} className="px-4 py-2 bg-rose-50 text-rose-600 rounded-l-xl rounded-r-none text-[10px] font-black uppercase border border-rose-100 hover:bg-rose-100 transition-all border-r-0">
                    <i className="fas fa-share-nodes mr-2"></i>Chia sẻ Link
                  </button>
                  <button onClick={() => handleShareLink('code')} className="px-3 py-2 bg-rose-50 text-rose-600 rounded-r-xl rounded-l-none text-[10px] font-black uppercase border border-rose-100 hover:bg-rose-100 transition-all border-l-slate-200" title="Copy Mã Đề (Dùng khi Link bị lỗi)">
                    <i className="fas fa-code"></i>
                  </button>
                </div>
                {onCreateAssignment && (
                  <button onClick={handleCreateAssignment} className={`px-4 py-2 rounded-xl text-[10px] font-black uppercase border transition-all ${createdAssignmentId ? 'bg-emerald-50 text-emerald-600 border-emerald-100' : 'bg-purple-50 text-purple-600 border-purple-100 hover:bg-purple-100'}`} title="Tạo cột điểm trong Quản lý lớp để theo dõi kết quả">
                    <i className={`fas ${createdAssignmentId ? 'fa-check-circle' : 'fa-list-check'} mr-2`}></i>{createdAssignmentId ? 'Đã tạo' : 'Tạo bài tập'}
                  </button>
                )}
                {onStartPractice && (
                  <button onClick={() => onStartPractice(config.subject, config.grade, questions, createdAssignmentId)} className="px-4 py-2 bg-indigo-50 text-indigo-600 rounded-xl text-[10px] font-black uppercase border border-indigo-100 hover:bg-indigo-100 transition-all">
                    <i className="fas fa-play mr-2"></i>Luyện tập ngay
                  </button>
                )}
              </>
            )}
            <button onClick={() => setShowHistory(true)} className="px-4 py-2 bg-slate-50 text-slate-600 rounded-xl text-[10px] font-black uppercase border border-slate-200 hover:bg-slate-100 transition-all">
              <i className="fas fa-clock-rotate-left mr-2"></i>Đề đã lưu
            </button>
            <button onClick={() => pdfReferenceInputRef.current?.click()} className="px-4 py-2 bg-rose-50 text-rose-600 rounded-xl text-[10px] font-black uppercase border border-rose-200 hover:bg-rose-100 transition-all" title="Tải đề mẫu PDF để AI tạo đề mới tương tự">
              <i className="fas fa-file-pdf mr-2"></i>Tạo từ PDF mẫu
            </button>
            <button onClick={() => setShowImportModal(true)} className="px-4 py-2 bg-emerald-50 text-emerald-600 rounded-xl text-[10px] font-black uppercase border border-emerald-100 hover:bg-emerald-100 transition-all">
              <i className="fas fa-file-import mr-2"></i>Nhập đề cũ
            </button>
            {questions.length > 0 && (
              <button onClick={() => { if (window.confirm('Xóa toàn bộ câu hỏi?')) setQuestions([]); }} className="px-4 py-2 bg-slate-50 text-slate-500 rounded-xl text-[10px] font-black uppercase border border-slate-200 hover:bg-rose-50 hover:text-rose-500 hover:border-rose-200 transition-all">
                <i className="fas fa-trash-alt mr-2"></i>Xóa
              </button>
            )}
            {questions.length > 0 && (
              <div className="flex items-center space-x-2 border-l border-slate-200 pl-4 ml-2">
                <button onClick={handleExportJSON} className="px-4 py-2 bg-emerald-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg hover:bg-emerald-700 transition-all flex items-center">
                  <i className="fas fa-file-code mr-2"></i>JSON
                </button>
                <button onClick={handleExportDOCX} disabled={isGeneratingImages} className="px-4 py-2 bg-blue-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg hover:bg-blue-700 transition-all flex items-center disabled:opacity-50" title={isGeneratingImages ? 'Vui lòng chờ AI vẽ xong hình minh họa' : 'Xuất đề thi ra file Word (.docx)'}>
                  <i className={`fas ${isGeneratingImages ? 'fa-spinner fa-spin' : 'fa-file-word'} mr-2`}></i>{isGeneratingImages ? 'Đang vẽ ảnh...' : 'Word'}
                </button>
                <button onClick={exportText} className="px-4 py-2 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase shadow-lg hover:bg-indigo-700 transition-all flex items-center">
                  <i className="fas fa-file-lines mr-2"></i>Bản thảo
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="flex-1 lg:overflow-y-auto p-4 sm:p-8 custom-scrollbar">
          {isGenerating ? (
            <div className="min-h-[280px] h-full flex flex-col items-center justify-center space-y-4 animate-pulse">
              <div className={`w-16 h-16 rounded-full flex items-center justify-center text-2xl ${isPdfReference ? 'bg-rose-50 text-rose-600' : 'bg-indigo-50 text-indigo-600'}`}>
                <i className={`fas ${isPdfReference ? 'fa-file-pdf' : 'fa-brain'}`}></i>
              </div>
              <p className="text-sm font-black uppercase text-slate-400 tracking-widest text-center px-4">{generationStatus || 'AI đang thiết kế đề thi...'}</p>
            </div>
          ) : viewMode === 'matrix' ? (
            <div className="space-y-6 animate-in fade-in zoom-in-95 overflow-x-auto">
              <h4 className="text-center text-lg font-black uppercase tracking-widest text-slate-800">Ma trận đặc tả chi tiết</h4>
              <table className="w-full min-w-[560px] border-collapse border border-slate-200 text-[11px] font-bold">
                <thead>
                  <tr className="bg-slate-900 text-white">
                    <th className="border border-slate-700 p-3 text-left">Nội dung / Mạch</th>
                    {COGNITIVE_LEVELS.map(l => <th key={l} colSpan={2} className="border border-slate-700 p-2">{l}</th>)}
                    <th className="border border-slate-700 p-2">Tổng</th>
                  </tr>
                  <tr className="bg-slate-800 text-white/70">
                    <th></th>
                    {COGNITIVE_LEVELS.map(l => <React.Fragment key={l}><th>TN</th><th>TL</th></React.Fragment>)}
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(strandMatrix).map(([s, levels]) => (
                    <tr key={s} className="hover:bg-indigo-50">
                      <td className="border border-slate-200 p-3">{s}</td>
                      {COGNITIVE_LEVELS.map(l => (
                        <React.Fragment key={l}>
                          <td className="border border-slate-200 p-3 text-center text-indigo-600">{levels[l].mcq || '-'}</td>
                          <td className="border border-slate-200 p-3 text-center text-rose-600">{levels[l].essay || '-'}</td>
                        </React.Fragment>
                      ))}
                      <td className="border border-slate-200 p-3 text-center bg-slate-50 font-black">{stats.strandTotals[s]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="space-y-6">
              {questions.length > 0 && (
                <div className="p-4 sm:p-6 bg-slate-50 border border-slate-200 rounded-2xl sm:rounded-[32px] animate-in fade-in slide-in-from-top-4 duration-500">
                  <h5 className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2">Tiêu đề đề thi</h5>
                  <textarea
                    value={examHeader}
                    onChange={(e) => setExamHeader(e.target.value)}
                    className="w-full bg-white border border-slate-200 rounded-xl p-4 text-sm font-bold text-slate-800 focus:ring-2 focus:ring-indigo-500 outline-none resize-none"
                    rows={3}
                    placeholder="Nhập tiêu đề đề thi..."
                  />
                </div>
              )}
              {readingPassage && (
                <div className="p-4 sm:p-8 bg-amber-50/30 border border-amber-100 rounded-2xl sm:rounded-[32px] animate-in fade-in slide-in-from-top-4 duration-500">
                  <h5 className="text-[10px] font-black text-amber-600 uppercase tracking-widest mb-4 flex items-center">
                    <i className="fas fa-book-open mr-2"></i> Văn bản đọc hiểu (Có thể chỉnh sửa)
                  </h5>
                  <textarea
                    value={readingPassage}
                    onChange={(e) => setReadingPassage(e.target.value)}
                    className="w-full bg-transparent border-none focus:ring-0 text-[15px] leading-relaxed text-slate-700 font-medium italic min-h-[150px] resize-none"
                  />
                </div>
              )}
              {questions.length > 0 ? (
                <>
                  {isGeneratingImages && (
                    <div className="mb-4 p-4 bg-pink-50 border border-pink-200 rounded-2xl space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-black text-pink-700 flex items-center gap-2">
                          <i className="fas fa-palette animate-bounce"></i>
                          <span>AI đang vẽ hình minh họa cho đề thi ({imageGenProgress.current}/{imageGenProgress.total} ảnh)...</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => { stopImageGenRef.current = true; }}
                          className="px-3 py-1 bg-rose-500 text-white rounded-lg text-[10px] font-black uppercase hover:bg-rose-600 transition-all"
                        >
                          Dừng vẽ
                        </button>
                      </div>
                      <div className="h-2 bg-pink-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-pink-500 to-rose-500 transition-all duration-300"
                          style={{ width: `${imageGenProgress.total > 0 ? Math.round((imageGenProgress.current / imageGenProgress.total) * 100) : 0}%` }}
                        />
                      </div>
                    </div>
                  )}
                  {questions.map((q, idx) => (
                    <div key={q.id} className={`p-4 sm:p-6 border rounded-2xl sm:rounded-[32px] transition-all flex items-start space-x-3 sm:space-x-5 ${q.type === 'Tự luận' ? 'bg-indigo-50 border-indigo-100' : 'bg-slate-50 border-slate-100'} hover:bg-white hover:shadow-xl animate-in slide-in-from-bottom-4 duration-300 relative group`}>
                      <div className="absolute top-4 right-4 sm:top-6 sm:right-6 flex space-x-1 sm:space-x-2 opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-all">
                        <button onClick={() => setEditingId(editingId === q.id ? null : q.id)} className={`w-8 h-8 flex items-center justify-center rounded-full transition-all ${editingId === q.id ? 'bg-indigo-600 text-white shadow-lg' : 'text-slate-300 hover:text-indigo-500 hover:bg-indigo-50'}`}>
                          <i className={`fas ${editingId === q.id ? 'fa-check' : 'fa-pen'}`}></i>
                        </button>
                        <button onClick={() => removeQuestion(q.id)} className="w-8 h-8 flex items-center justify-center rounded-full text-slate-300 hover:text-rose-500 hover:bg-rose-50 transition-all"><i className="fas fa-trash-alt"></i></button>
                      </div>
                      <div className={`w-10 h-10 rounded-2xl flex items-center justify-center font-black shrink-0 ${q.type === 'Tự luận' ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-100' : 'bg-white text-indigo-600 shadow-sm'}`}>{idx + 1}</div>
                      <div className="flex-1 min-w-0 space-y-4">
                        <div className="flex flex-wrap items-center gap-2 pr-16 sm:pr-0">
                          <select
                            value={q.type}
                            onChange={(e) => updateQuestionField(q.id, 'type', e.target.value)}
                            className="text-[9px] font-black px-2 py-1 rounded-lg border border-slate-200 uppercase bg-white outline-none"
                          >
                            <option value="Trắc nghiệm">Trắc nghiệm</option>
                            <option value="Tự luận">Tự luận</option>
                          </select>
                          <select
                            value={q.level}
                            onChange={(e) => updateQuestionField(q.id, 'level', e.target.value)}
                            className="text-[9px] font-black text-slate-500 uppercase tracking-widest bg-white border border-slate-100 px-2 py-1 rounded-lg outline-none"
                          >
                            {COGNITIVE_LEVELS.map(l => <option key={l} value={l}>{l}</option>)}
                          </select>
                          <button
                            type="button"
                            onClick={() => handleSpeakExamQuestion(q, idx)}
                            className={`px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm active:scale-95 ${
                              speakingQuestionId === q.id
                                ? 'bg-rose-500 text-white animate-pulse'
                                : 'bg-amber-100 text-amber-700 hover:bg-amber-200 border border-amber-200'
                            }`}
                            title="AI đọc to câu hỏi và các phương án trả lời cho học sinh"
                          >
                            <i className={`fas ${speakingQuestionId === q.id ? 'fa-stop-circle' : 'fa-volume-high'}`}></i>
                            <span>{speakingQuestionId === q.id ? 'Dừng đọc' : 'AI Đọc câu hỏi'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleGenerateSingleImage(q)}
                            disabled={activeImageIds.includes(q.id)}
                            className="px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm active:scale-95 bg-pink-50 text-pink-700 hover:bg-pink-100 border border-pink-200 disabled:opacity-50"
                            title="AI vẽ hoặc vẽ lại hình minh họa cho câu hỏi này"
                          >
                            <i className={`fas ${activeImageIds.includes(q.id) ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}`}></i>
                            <span>{activeImageIds.includes(q.id) ? 'Đang vẽ...' : (isRenderableVisual(q.image) ? 'Vẽ lại ảnh' : 'Vẽ ảnh AI')}</span>
                          </button>
                        </div>

                        <textarea
                          value={q.content}
                          onChange={(e) => updateQuestionField(q.id, 'content', e.target.value)}
                          className={`w-full bg-transparent border-none focus:ring-0 text-[15px] font-bold text-slate-800 leading-relaxed resize-none p-0 transition-all ${editingId === q.id ? 'bg-white p-3 rounded-xl border border-indigo-200 shadow-sm focus:ring-2 focus:ring-indigo-500' : ''}`}
                          rows={editingId === q.id ? 4 : Math.max(2, Math.ceil((q.content || '').length / 45))}
                          placeholder="Nhập nội dung câu hỏi..."
                        />

                        {editingId === q.id && (
                          <div className="animate-in fade-in slide-in-from-top-2">
                            <div className="flex justify-between items-center mb-1">
                              <label className="text-[10px] font-bold text-slate-400 uppercase">Hình ảnh minh họa</label>
                              {q.image && <button onClick={() => updateQuestionField(q.id, 'image', '')} className="text-[9px] text-rose-500 hover:underline">Xóa ảnh</button>}
                            </div>
                            <div className="flex gap-2">
                              <input
                                value={q.image || ''}
                                onChange={(e) => updateQuestionField(q.id, 'image', e.target.value)}
                                className="flex-1 bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-indigo-500"
                                placeholder="Dán URL/SVG hoặc tải ảnh..."
                              />
                              <label className="px-4 py-2 bg-indigo-50 text-indigo-600 rounded-xl cursor-pointer hover:bg-indigo-100 transition-all border border-indigo-100 flex items-center justify-center shrink-0" title="Tải ảnh từ máy tính">
                                <i className="fas fa-upload mr-2"></i>Tải ảnh
                                <input
                                  type="file"
                                  accept="image/*"
                                  className="hidden"
                                  onChange={(e) => {
                                    const file = e.target.files?.[0];
                                    if (file) {
                                      const reader = new FileReader();
                                      reader.onloadend = () => updateQuestionField(q.id, 'image', reader.result as string);
                                      reader.readAsDataURL(file);
                                    }
                                  }}
                                />
                              </label>
                            </div>
                            <p className="text-[9px] text-slate-400 mt-1 italic">Mẹo: Dùng công cụ chụp màn hình (Snipping Tool) cắt ảnh câu hỏi rồi tải lên đây.</p>
                          </div>
                        )}

                        {activeImageIds.includes(q.id) ? (
                          <div className="my-4 p-6 bg-pink-50/70 rounded-2xl border-2 border-dashed border-pink-200 flex flex-col items-center justify-center gap-2 animate-pulse">
                            <i className="fas fa-palette text-2xl text-pink-500"></i>
                            <span className="text-xs font-bold text-pink-700">AI đang vẽ hình minh họa cho câu {idx + 1}...</span>
                          </div>
                        ) : (
                          renderImage(q.image)
                        )}

                        {q.options && q.options.length > 0 && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            {q.options.map((opt, i) => {
                              const rawOptText = typeof opt === 'string' ? opt : opt.text;
                              const optText = editingId === q.id ? rawOptText : stripOptionPrefix(rawOptText);
                              const optImg = typeof opt === 'string' ? '' : opt.image;
                              return (
                                <div key={i} className={`p-4 rounded-3xl border bg-white border-slate-100 flex flex-col space-y-3 transition-all ${editingId === q.id ? 'border-indigo-200 shadow-md ring-1 ring-indigo-50' : ''}`}>
                                  <div className="flex items-center space-x-3">
                                    <span className="w-8 h-8 rounded-xl bg-slate-100 flex items-center justify-center text-[10px] font-black shrink-0">{['A', 'B', 'C', 'D', 'E', 'F'][i]}</span>
                                    <input
                                      value={optText}
                                      onChange={(e) => updateOption(q.id, i, e.target.value)}
                                      className="flex-1 border-none focus:ring-0 p-0 text-[14px] font-bold text-slate-700 bg-transparent"
                                      placeholder={`Nội dung lựa chọn ${i + 1}`}
                                    />
                                  </div>

                                  {editingId === q.id && (
                                    <div className="pt-2 border-t border-slate-50 flex flex-col space-y-2">
                                      <div className="flex justify-between items-center">
                                        <p className="text-[9px] font-black text-slate-400 uppercase tracking-widest">Hình ảnh đáp án</p>
                                        {optImg && <button onClick={() => updateOption(q.id, i, '', true)} className="text-[8px] text-rose-500 hover:underline">Xóa</button>}
                                      </div>
                                      <div className="flex gap-2">
                                        <input
                                          value={optImg}
                                          onChange={(e) => updateOption(q.id, i, e.target.value, true)}
                                          className="flex-1 bg-slate-50 border-none rounded-xl px-3 py-2 text-[10px] outline-none focus:ring-2 focus:ring-indigo-100"
                                          placeholder="URL/SVG..."
                                        />
                                        <label className="px-3 py-2 bg-slate-100 text-slate-600 rounded-xl cursor-pointer hover:bg-slate-200 transition-all flex items-center justify-center shrink-0" title="Tải ảnh">
                                          <i className="fas fa-upload text-xs"></i>
                                          <input
                                            type="file"
                                            accept="image/*"
                                            className="hidden"
                                            onChange={(e) => {
                                              const file = e.target.files?.[0];
                                              if (file) {
                                                const reader = new FileReader();
                                                reader.onloadend = () => updateOption(q.id, i, reader.result as string, true);
                                                reader.readAsDataURL(file);
                                              }
                                            }}
                                          />
                                        </label>
                                      </div>
                                    </div>
                                  )}

                                  {optImg && (
                                    <div className="mt-1">
                                      {renderImage(optImg)}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        <div className={`p-4 rounded-2xl border ${q.type === 'Tự luận' ? 'bg-indigo-100/50 border-indigo-100' : 'bg-emerald-50 border-emerald-100'}`}>
                          <div className="flex flex-col space-y-2">
                            <div>
                              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">{q.type === 'Tự luận' ? 'Hướng dẫn trả lời / Thang điểm' : 'Đáp án đúng'}</p>
                              <input
                                value={q.answer}
                                onChange={(e) => updateQuestionField(q.id, 'answer', e.target.value)}
                                className="w-full bg-transparent border-none focus:ring-0 text-[13px] font-bold text-slate-700 p-0 placeholder-slate-300"
                                placeholder="Nhập đáp án..."
                              />
                            </div>
                            {(q.explanation !== undefined || editingId === q.id) && (
                              <div className="pt-2 border-t border-slate-200/50">
                                <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Giải thích chi tiết</p>
                                <textarea
                                  value={q.explanation || ''}
                                  onChange={(e) => updateQuestionField(q.id, 'explanation', e.target.value)}
                                  className="w-full bg-transparent border-none focus:ring-0 text-[12px] text-slate-500 resize-none p-0 placeholder-slate-300"
                                  placeholder="Nhập giải thích..."
                                  rows={editingId === q.id ? 2 : 1}
                                />
                              </div>
                            )}
                          </div>
                        </div>

                        {editingId === q.id && q.type === 'Trắc nghiệm' && (
                          <div className="flex items-center gap-2 animate-in fade-in">
                            <button onClick={() => addOption(q.id)} className="px-3 py-1.5 bg-indigo-50 text-indigo-600 rounded-lg text-[10px] font-bold hover:bg-indigo-100 transition-all">
                              <i className="fas fa-plus mr-1"></i>Thêm lựa chọn
                            </button>
                            {q.options && q.options.length > 0 && (
                              <button onClick={() => removeOption(q.id, q.options!.length - 1)} className="px-3 py-1.5 bg-rose-50 text-rose-600 rounded-lg text-[10px] font-bold hover:bg-rose-100 transition-all">
                                <i className="fas fa-minus mr-1"></i>Xóa lựa chọn cuối
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                  <button onClick={addQuestion} className="w-full py-4 border-2 border-dashed border-indigo-200 rounded-[32px] text-indigo-500 font-black uppercase tracking-widest hover:bg-indigo-50 hover:border-indigo-300 transition-all">
                    <i className="fas fa-plus-circle mr-2"></i>Thêm câu hỏi thủ công
                  </button>
                </>
              ) : (
                <div className="h-[400px] flex flex-col items-center justify-center text-center">
                  <i className="fas fa-magic text-6xl text-slate-200 mb-6"></i>
                  <p className="text-sm font-black uppercase tracking-[0.25em] text-slate-300 max-w-md">Thiết lập ma trận, tải đề mẫu PDF hoặc nhập đề cũ để bắt đầu</p>
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                    <button type="button" onClick={() => pdfReferenceInputRef.current?.click()} className="px-4 py-2.5 bg-rose-50 text-rose-600 border border-rose-200 rounded-xl text-xs font-black hover:bg-rose-100 transition-all flex items-center gap-2">
                      <i className="fas fa-file-pdf"></i>
                      <span>Tạo đề từ đề mẫu PDF</span>
                    </button>
                    <button type="button" onClick={addQuestion} className="px-4 py-2.5 bg-slate-100 text-slate-600 rounded-xl text-xs font-bold hover:bg-slate-200 transition-all">
                      Hoặc tạo thủ công
                    </button>
                  </div>
                </div>
              )
              }
            </div >
          )}
        </div >
      </div >

      {showImportModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => !isImporting && setShowImportModal(false)}></div>
          <div className="bg-white w-full max-w-2xl rounded-[40px] shadow-2xl relative z-10 overflow-hidden animate-in zoom-in-95 duration-300 flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between mb-8 p-8 pb-0 shrink-0">
              <div>
                <h3 className="text-lg font-black uppercase tracking-widest text-slate-800">Số hóa đề thi cũ</h3>
                <p className="text-[10px] text-slate-400 font-bold uppercase mt-1">Bóc tách câu hỏi và hình ảnh từ ảnh/PDF</p>
              </div>
              <button onClick={() => setShowImportModal(false)} className="text-slate-300 hover:text-slate-600 transition-colors"><i className="fas fa-times-circle text-2xl"></i></button>
            </div>
            <div className="space-y-6 overflow-y-auto p-8 pt-0">
              <div className="space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div onClick={() => importFileInputRef.current?.click()} className={`w-full aspect-video bg-slate-50 border-4 border-dashed border-slate-100 rounded-[32px] flex flex-col items-center justify-center cursor-pointer hover:bg-slate-100 transition-all overflow-hidden relative group ${isImporting ? 'pointer-events-none opacity-50' : ''}`}>
                    {pendingImportFiles.length > 0 ? (
                      <div className="grid grid-cols-2 gap-2 p-4 w-full h-full overflow-y-auto custom-scrollbar">
                        {pendingImportFiles.map((file, idx) => (
                          <div key={idx} className="relative aspect-video rounded-xl overflow-hidden border border-slate-200 bg-white">
                            {file.mimeType === 'application/pdf' ? (
                              <div className="flex flex-col items-center justify-center h-full">
                                <i className="fas fa-file-pdf text-2xl text-rose-500 mb-1"></i>
                                <span className="text-[8px] font-bold text-slate-500 truncate w-full px-2 text-center">{file.name}</span>
                              </div>
                            ) : (
                              <img src={`data:${file.mimeType};base64,${file.data}`} className="w-full h-full object-cover" />
                            )}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setPendingImportFiles(prev => prev.filter((_, i) => i !== idx));
                              }}
                              className="absolute top-1 right-1 bg-rose-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] shadow-md hover:bg-rose-600"
                            >
                              <i className="fas fa-times"></i>
                            </button>
                          </div>
                        ))}
                        <div className="aspect-video rounded-xl border-2 border-dashed border-slate-200 flex flex-col items-center justify-center text-slate-300 hover:text-indigo-400 hover:border-indigo-200 transition-all">
                          <i className="fas fa-plus text-xl"></i>
                          <span className="text-[8px] font-black uppercase mt-1">Thêm trang</span>
                        </div>
                      </div>
                    ) : (
                      <>
                        <i className="fas fa-cloud-arrow-up text-4xl text-slate-200 mb-2"></i>
                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest text-center px-4">Chọn hoặc Dán nhiều ảnh/PDF đề thi</p>
                      </>
                    )}
                  </div>

                  <div className="flex flex-col space-y-3">
                    <div className="flex-1 bg-slate-50 border-2 border-slate-100 rounded-[32px] p-4 flex flex-col relative focus-within:border-indigo-400 focus-within:bg-white transition-all">
                      <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2"><i className="fas fa-code mr-1"></i> Dán Mã Đề (Nếu có)</p>
                      <textarea
                        id="paste-code-input"
                        placeholder="Dán mã đề thi vào đây..."
                        className="flex-1 w-full bg-transparent border-none focus:ring-0 text-[11px] font-mono resize-none"
                        onChange={(e) => {
                          // Tự động nhận diện và tải đề khi dán mã
                          const input = e.target.value.trim();
                          if (input.length > 20) {
                            try {
                              // 1. Tách lấy mã nếu người dùng dán cả link
                              let code = input;
                              if (input.includes('exam=')) {
                                code = input.split('exam=')[1].split('&')[0];
                              }

                              // 2. Làm sạch mã Base64 (URL-safe -> Standard)
                              let cleanBase64 = code.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');

                              // Thêm padding nếu cần
                              while (cleanBase64.length % 4 !== 0) {
                                cleanBase64 += '=';
                              }

                              // 3. Decode an toàn với TextDecoder
                              let json: any;
                              try {
                                // Phương pháp mới: TextDecoder
                                const binaryString = atob(cleanBase64);
                                const bytes = new Uint8Array(binaryString.length);
                                for (let i = 0; i < binaryString.length; i++) {
                                  bytes[i] = binaryString.charCodeAt(i);
                                }
                                const decoder = new TextDecoder('utf-8');
                                const jsonString = decoder.decode(bytes);
                                json = JSON.parse(jsonString);
                              } catch (e) {
                                // Fallback: phương pháp cũ
                                const decoded = decodeURIComponent(escape(atob(cleanBase64)));
                                json = JSON.parse(decoded);
                              }

                              if (json && (json.q || json.questions || json.s)) {
                                if (confirm("✅ Phát hiện dữ liệu đề thi hợp lệ! Bạn có muốn nhập ngay không?")) {
                                  let loadedQuestions: ExamQuestion[] = [];
                                  if (json.q && Array.isArray(json.q)) {
                                    // Chuyển đổi từ định dạng rút gọn
                                    loadedQuestions = json.q.map((item: any, idx: number) => ({
                                      id: `imp-code-${Date.now()}-${idx}`,
                                      type: item[0] === 1 ? 'Trắc nghiệm' : 'Tự luận',
                                      content: item[1] || '',
                                      options: item[2] || [],
                                      answer: item[3] || '',
                                      explanation: item[4] || '',
                                      image: item[5] || '',
                                      level: 'Thông hiểu'
                                    }));
                                  } else {
                                    loadedQuestions = json.questions || [];
                                  }

                                  if (loadedQuestions.length > 0) {
                                    setQuestions(prev => [...prev, ...loadedQuestions]);
                                    if (json.s || json.subject) setConfig(prev => ({ ...prev, subject: json.s || json.subject, grade: json.g || json.grade || prev.grade }));
                                    setShowImportModal(false);
                                    alert(`Đã nhập thành công ${loadedQuestions.length} câu hỏi.`);
                                    e.target.value = "";
                                  }
                                }
                              }
                            } catch (err) {
                              // Bỏ qua nếu đang gõ dở hoặc không phải mã đề
                            }
                          }
                        }}
                      />
                    </div>
                  </div>
                </div>

                <input ref={importFileInputRef} type="file" multiple className="hidden" accept="image/*,application/pdf" onChange={handleFileImport} />
                <button onClick={handleImportOldExam} disabled={isImporting || pendingImportFiles.length === 0} className="w-full py-5 bg-indigo-600 text-white rounded-2xl font-black text-[10px] uppercase tracking-widest shadow-xl shadow-indigo-100 hover:bg-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center">
                  {isImporting ? <><i className="fas fa-spinner fa-spin mr-3"></i><span>AI đang bóc tách nội dung ({pendingImportFiles.length} trang)...</span></> : <><i className="fas fa-wand-magic mr-3"></i><span>Bắt đầu bóc tách (Từ {pendingImportFiles.length} File)</span></>}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {exportProgress && (
        <div className="fixed bottom-10 left-1/2 -translate-x-1/2 z-[200] animate-in fade-in slide-in-from-bottom-4">
          <div className="bg-slate-900 text-white px-6 py-3 rounded-2xl shadow-2xl flex items-center space-x-3 border border-slate-700/50 backdrop-blur-md">
            {exportProgress.includes('Thành công') ? (
              <i className="fas fa-check-circle text-emerald-400"></i>
            ) : (
              <i className="fas fa-spinner fa-spin text-indigo-400"></i>
            )}
            <span className="text-[11px] font-black uppercase tracking-widest">{exportProgress}</span>
          </div>
        </div>
      )}

      {showHistory && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => setShowHistory(false)}></div>
          <div className="bg-white w-full max-w-2xl rounded-[40px] shadow-2xl relative z-10 animate-in zoom-in-95 duration-300 flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between mb-6 shrink-0 p-8 pb-4">
              <h3 className="text-lg font-black uppercase tracking-widest text-slate-800">Lịch sử đề đã lưu</h3>
              <button onClick={() => setShowHistory(false)} className="text-slate-300 hover:text-slate-600 transition-colors"><i className="fas fa-times-circle text-2xl"></i></button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-3 px-8 pb-8 custom-scrollbar">
              {savedExams.length > 0 ? (
                savedExams.map(exam => (
                  <div key={exam.id} onClick={() => handleLoadExam(exam)} className="p-4 bg-slate-50 rounded-2xl border border-slate-100 cursor-pointer hover:bg-indigo-50 hover:border-indigo-200 transition-all group relative">
                    <div className="font-bold text-sm text-slate-800 line-clamp-1 mb-1">{exam.name}</div>
                    <div className="flex justify-between items-center">
                      <span className="text-[10px] text-slate-400 font-medium uppercase">{exam.questions.length} câu hỏi</span>
                      <span className="text-[10px] text-slate-400">{new Date(exam.timestamp).toLocaleString('vi-VN')}</span>
                    </div>
                    <div className="absolute top-3 right-3 flex items-center space-x-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          exportWorksheetToDocx({
                            header: exam.examHeader || exam.name,
                            subject: config.subject,
                            grade: config.grade,
                            readingPassage: exam.readingPassage,
                            questions: exam.questions
                          }, { skipImages: false }).catch((err: any) => {
                            const errorMsg = err?.message || String(err) || 'Lỗi không xác định';
                            console.error('Lỗi xuất exam:', err);
                            alert('Lỗi khi xuất Word: ' + errorMsg);
                          });
                        }}
                        className="w-7 h-7 flex items-center justify-center text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-full"
                        title="Xuất Word trực tiếp"
                      >
                        <i className="fas fa-file-word text-xs"></i>
                      </button>
                      <button onClick={(e) => handleDeleteExam(exam.id, e)} className="w-7 h-7 flex items-center justify-center text-slate-300 hover:text-rose-500 rounded-full hover:bg-rose-50">
                        <i className="fas fa-trash-alt text-xs"></i>
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <p className="text-sm text-slate-400 text-center py-10">Chưa có đề thi nào được lưu.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div >
  );
};

export default ExamCreator;
