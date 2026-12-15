// ============================================
// Resume Data Types (CAR + ELITE frameworks)
// ============================================

export type EliteCategory = 'experience' | 'leadership' | 'impact' | 'transformation' | 'excellence';

export interface Achievement {
  id: string;
  challenge: BilingualText;
  action: BilingualText;
  result: BilingualText;
  eliteCategory?: EliteCategory;
}

export interface BilingualText {
  en: string;
  de: string;
}

export interface PersonalInfo {
  name: string;
  title: BilingualText;
  email?: string;
  phone: string;
  location: BilingualText;
  linkedin?: string;
  github?: string;
  website?: string;
  photo?: string; // file path from uploads
}

export interface ExperienceEntry {
  id: string;
  company: string;
  role: BilingualText;
  description?: BilingualText;
  period: BilingualText;
  location: BilingualText;
  achievements: Achievement[];
}

export interface EducationEntry {
  id: string;
  institution: string;
  degree: BilingualText;
  period: BilingualText;
  details?: BilingualText;
}

export interface SkillCategory {
  id: string;
  category: BilingualText;
  items: BilingualText[];
}

export interface CertificationEntry {
  id: string;
  name: string;
  issuer: string;
  date: BilingualText;
  url?: string;
}

export interface LanguageEntry {
  id: string;
  language: BilingualText;
  level: BilingualText;
}

export interface ProjectEntry {
  id: string;
  name: BilingualText;
  company?: string;
  description: BilingualText;
  technologies: string[];
  link?: string;
  period?: BilingualText;
  achievements: Achievement[];
  /** Client logo (upload path). Clients with a logo appear in the About page banner. */
  clientLogo?: string;
  /** Client website; makes the client's logo in the About page banner a link. */
  clientWebsite?: string;
}

export interface ProductEntry {
  id: string;
  name: string;
  description: BilingualText;
  role: BilingualText;
  highlights: BilingualText[];
  link?: string;
}

export interface ReferenceEntry {
  id: string;
  name: string;
  title: BilingualText;
  company: string;
  contact?: string;
}

export interface ResumeData {
  personal: PersonalInfo;
  summary: BilingualText;
  experience: ExperienceEntry[];
  education: EducationEntry[];
  skills: SkillCategory[];
  certifications: CertificationEntry[];
  languages: LanguageEntry[];
  projects: ProjectEntry[];
  products: ProductEntry[];
  references: ReferenceEntry[];
}

// ============================================
// Theme Types
// ============================================

export interface ThemeColors {
  primary: string;
  secondary: string;
  accent: string;
  text: string;
  background: string;
  heading: string;
  skillTagBg?: string;
  skillTagText?: string;
  techTagBg?: string;
  techTagText?: string;
}

export interface ThemeFonts {
  heading: string;
  body: string;
  size: 'small' | 'medium' | 'large';
}

export type LayoutStyle = 'single-column' | 'two-column' | 'sidebar';
export type HeaderStyle = 'full-width' | 'compact' | 'centered';

export type ResumeSection =
  | 'personal'
  | 'summary'
  | 'experience'
  | 'education'
  | 'skills'
  | 'certifications'
  | 'languages'
  | 'projects'
  | 'products'
  | 'references';

export interface PageMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ThemeLayout {
  style: LayoutStyle;
  headerStyle: HeaderStyle;
  sectionOrder: ResumeSection[];
  showPhoto: boolean;
  pageMargins: PageMargins;
}

export interface ResumeTheme {
  name: string;
  companyName?: string;
  companyEmail?: string;
  companyWebsite?: string;
  logo?: string; // file path from uploads
  colors: ThemeColors;
  fonts: ThemeFonts;
  layout: ThemeLayout;
}

// ============================================
// Settings Types
// ============================================

export type AuthProvider = 'entra-id' | 'zitadel' | 'authentik' | 'generic-oidc';

export interface AuthSettings {
  enabled: boolean;
  provider: AuthProvider;
  clientId: string;
  authority: string;
  redirectUri: string;
  scopes: string[];
  adminRoleClaim?: string;
  adminRoleValue?: string;
  /** The server signs people in and keeps them in an HttpOnly cookie session (no token in the browser). */
  sessionAuth?: boolean;
}

export interface TranslationSettings {
  deeplApiKey: string;
}

export type AiProvider = 'openai' | 'grok' | 'google';

export interface AiSettings {
  provider: AiProvider;
  apiKey: string;
  model: string;
}

export interface CarReviewResult {
  scores: { challenge: number; action: number; result: number };
  issues: string[];
  suggestions: { challenge: string; action: string; result: string };
  overallFeedback: string;
}

export type StorageProviderType = 'local' | 's3' | 'sharepoint';

export interface S3StorageSettings {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  endpoint: string;
}

export interface SharePointStorageSettings {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  siteUrl: string;
  driveName: string;
  folderPath: string;
}

export interface StorageSettings {
  provider: StorageProviderType;
  s3: S3StorageSettings;
  sharepoint: SharePointStorageSettings;
}

export interface AppSettings {
  auth: AuthSettings;
  translation: TranslationSettings;
  ai: AiSettings;
  storage: StorageSettings;
}

// ============================================
// API Response Types
// ============================================

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface ThemeListItem {
  name: string;
  filename: string;
}

// ============================================
// Resolved (single-language) types for display
// ============================================

export type Language = 'en' | 'de';

export interface ResolvedPersonalInfo {
  name: string;
  title: string;
  email?: string;
  phone: string;
  location: string;
  linkedin?: string;
  github?: string;
  website?: string;
  photo?: string;
}

export interface ResolvedAchievement {
  id: string;
  challenge: string;
  action: string;
  result: string;
  eliteCategory?: EliteCategory;
}

export interface ResolvedExperience {
  id: string;
  company: string;
  role: string;
  description?: string;
  period: string;
  location: string;
  achievements: ResolvedAchievement[];
}

export interface ResolvedEducation {
  id: string;
  institution: string;
  degree: string;
  period: string;
  details?: string;
}

export interface ResolvedSkillCategory {
  id: string;
  category: string;
  items: string[];
}

export interface ResolvedLanguageEntry {
  id: string;
  language: string;
  level: string;
}

export interface ResolvedProjectAchievement {
  id: string;
  challenge: string;
  action: string;
  result: string;
  eliteCategory?: EliteCategory;
}

export interface ResolvedProject {
  id: string;
  name: string;
  company?: string;
  description: string;
  technologies: string[];
  link?: string;
  period?: string;
  achievements: ResolvedProjectAchievement[];
  clientLogo?: string;
  clientWebsite?: string;
}

export interface ResolvedProduct {
  id: string;
  name: string;
  description: string;
  role: string;
  highlights: string[];
  link?: string;
}

export interface ResolvedCertificationEntry {
  id: string;
  name: string;
  issuer: string;
  date: string;
  url?: string;
}

export interface ResolvedReference {
  id: string;
  name: string;
  title: string;
  company: string;
  contact?: string;
}

export interface ResolvedResume {
  personal: ResolvedPersonalInfo;
  summary: string;
  experience: ResolvedExperience[];
  education: ResolvedEducation[];
  skills: ResolvedSkillCategory[];
  certifications: ResolvedCertificationEntry[];
  languages: ResolvedLanguageEntry[];
  projects: ResolvedProject[];
  products: ResolvedProduct[];
  references: ResolvedReference[];
}
