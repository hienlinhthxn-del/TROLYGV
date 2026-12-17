
export type Role = 'user' | 'assistant';

export interface GroundingSource {
  title: string;
  uri: string;
}

export interface Attachment {
  type: 'image' | 'file' | 'link';
  name: string;
  url?: string;
  data?: string; // base64 for images
  mimeType?: string;
}

export interface Message {
  id: string;
  role: Role;
  content: string;
  timestamp: Date;
  isThinking?: boolean;
  isStreaming?: boolean;
  sources?: GroundingSource[];
  attachments?: Attachment[];
}

export interface TeacherPersona {
  id: string;
  name: string;
  description: string;
  icon: string;
  instruction: string;
}

// Exam Types
export type CognitiveLevel = 'Nhận biết' | 'Thông hiểu' | 'Vận dụng' | 'Vận dụng cao';

export interface ExamOption {
  text: string;
  image?: string;
}

export type VisualItemType =
  | 'pencil'
  | 'apple'
  | 'pineapple'
  | 'frog'
  | 'bird'
  | 'fish'
  | 'flower'
  | 'star'
  | 'ball'
  | 'carrot'
  | 'candy'
  | 'butterfly'
  | 'duck'
  | 'leaf'
  | 'book'
  | 'child'
  | 'dot';

export type VisualShapeType =
  | 'circle'
  | 'triangle'
  | 'square'
  | 'rectangle'
  | 'cube'
  | 'cuboid'
  | 'sphere'
  | 'cylinder'
  | 'star'
  | 'diamond'
  | 'question';

export interface QuestionVisualSpec {
  kind:
    | 'counting_groups'
    | 'shape_sequence'
    | 'shape_gallery'
    | 'square_grid'
    | 'number_pyramid'
    | 'matching_columns'
    | 'handwriting_grid'
    | 'clock_face'
    | 'number_circles'
    | 'custom_geometry';
  caption?: string;
  groups?: Array<{
    item: VisualItemType;
    count: number;
    label?: string;
    color?: string;
    motion?: 'static' | 'flying_away' | 'coming';
  }>;
  dividerStyle?: 'box' | 'dashed_oval' | 'dashed_line' | 'scene';
  showArrowBoxes?: boolean;
  equationBoxes?: string[];
  sequence?: Array<{
    shape: VisualShapeType;
    color?: string;
    label?: string;
  }>;
  optionShapes?: Array<{
    label: string;
    shape: VisualShapeType;
    color?: string;
  }>;
  galleryItems?: Array<{
    label: string;
    shape: VisualShapeType;
    color?: string;
  }>;
  gridRows?: number;
  gridCols?: number;
  gridDiagonals?: boolean;
  pyramidRows?: string[][];
  leftTitle?: string;
  rightTitle?: string;
  leftItems?: string[];
  rightItems?: string[];
  writingRows?: number;
  clockHour?: number;
  clockMinute?: number;
  circleCount?: number;
  geometryWidth?: number;
  geometryHeight?: number;
  geometryShapes?: Array<{
    type: 'line' | 'rect' | 'circle' | 'polygon' | 'text';
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    cx?: number;
    cy?: number;
    r?: number;
    points?: string;
    text?: string;
    fill?: string;
    stroke?: string;
    dashed?: boolean;
  }>;
}

export interface ExamQuestion {
  id: string;
  type: 'Trắc nghiệm' | 'Tự luận';
  level: CognitiveLevel;
  strand?: string;
  content: string;
  options?: (string | ExamOption)[]; // Support both old and new formats
  answer: string;
  explanation?: string;
  image?: string;
  imagePrompt?: string;
  visualSpec?: QuestionVisualSpec;
}


export interface ExamPaper {
  title: string;
  subject: string;
  grade: string;
  duration: number;
  questions: ExamQuestion[];
}

// Class Management Types
export interface Student {
  id: string;
  name: string;
  code: string;
  gender: 'Nam' | 'Nữ';
  dob?: string;
}

export interface Grade {
  studentId: string;
  score: string;
  feedback: string;
}

export interface SubmissionFile {
  name: string;
  size: string;
  type: string;
}

export interface SubmissionDetail {
  studentId: string;
  submittedAt: string;
  files: SubmissionFile[];
}

export interface Assignment {
  id: string;
  title: string;
  dueDate: string;
  status: 'Đang mở' | 'Đã đóng';
  submissions: string[];
  submissionDetails?: SubmissionDetail[];
  grades: Grade[];
}

export interface AttendanceRecord {
  date: string;
  present: string[];
  absent: string[];
}

export interface DailyLogEntry {
  studentId: string;
  comment: string;
  type: 'praise' | 'mistake';
}

export interface DailyLog {
  date: string;
  entries: DailyLogEntry[];
}

export interface PeriodicEvaluation {
  subject?: string;
  score?: string;
  feedback?: string;
  competencies?: Record<number, string>;
  qualities?: Record<number, string>;
  compComment?: string;
  specComment?: string;
  qualComment?: string;
}

export interface Classroom {
  id: string;
  name: string;
  students: Student[];
  assignments: Assignment[];
  attendance: AttendanceRecord[];
  dailyLogs?: DailyLog[];
  periodicEvaluations?: Record<string, Record<string, PeriodicEvaluation>>;
}

// Cloud Storage Types
export interface CloudDocument {
  id: string;
  name: string;
  content: string;
  updatedAt: string;
  size: string;
  isEncrypted?: boolean;
}

export type ViewType = 'chat' | 'classroom' | 'workspace' | 'exam' | 'worksheet' | 'cloud' | 'utility' | 'security' | 'practice';
