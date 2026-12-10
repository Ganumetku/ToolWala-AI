import fs from 'fs';
import path from 'path';
import bundledTools from '@/data/dynamic_tools.json';
import bundledBlogs from '@/data/dynamic_blogs.json';
import bundledLeads from '@/data/dynamic_leads.json';
import bundledSettings from '@/data/dynamic_settings.json';
import bundledToolTranslations from '@/data/tool_translations.json';

const DATA_DIR = path.join(process.cwd(), 'src/data');

function getFilePath(filename: string): string {
  // Reads must not throw on Cloudflare Workers. The project directory is not
  // writable there, and mkdirSync rejects when src/data is absent from the bundle.
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch {
    // Fall through. readJSON returns its default when the file cannot be opened.
  }
  return path.join(DATA_DIR, filename);
}

function readJSON<T>(filename: string, defaultValue: T): T {
  const filePath = getFilePath(filename);
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(data) as T;
    }
    fs.writeFileSync(filePath, JSON.stringify(defaultValue, null, 2), 'utf-8');
  } catch {
    // On read-only or bundled runtimes (e.g. Cloudflare Workers), fall back to the bundled JSON imports.
  }
  return Array.isArray(defaultValue) ? ([...defaultValue] as unknown as T) : defaultValue;
}

function writeJSON<T>(filename: string, data: T): void {
  const filePath = getFilePath(filename);
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    console.error(`Error writing json file ${filename}:`, err);
  }
}

// Interfaces matching Prisma schema structures
export interface LocalTool {
  id: string;
  slug: string;
  title: string;
  description: string;
  longDesc?: string | null;
  categoryName: string;
  categorySlug: string;
  isPopular: boolean;
  isFeatured: boolean;
  isTrending: boolean;
  published: boolean;
  isPublished?: boolean;
  publishDate?: string | null;
  status?: 'draft' | 'scheduled' | 'published' | 'archived';
  icon?: string | null;
  thumbnail?: string | null;
  apiType?: string; // openai, gemini, claude, custom
  apiTypeId?: string | null;
  promptTemplate?: string | null;
  ctaButtonText: string;
  toolType: string;
  inputs: LocalToolInput[];
  faqs: LocalToolFaq[];
  articles: LocalToolArticle[];
  seoMetadata?: LocalSeoMetadata | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocalToolInput {
  id: string;
  name: string;
  label: string;
  placeholder?: string | null;
  type: string;
  required: boolean;
  defaultValue?: string | null;
  options?: string | null;
  helperText?: string | null;
  order: number;
}

export interface LocalToolFaq {
  id: string;
  question: string;
  answer: string;
  order: number;
}

export interface LocalToolArticle {
  id: string;
  title: string;
  content: string;
}

export interface LocalToolTranslation {
  id: string;
  toolSlug: string;
  locale: string;
  title: string;
  description: string;
  faq: { question: string; answer: string }[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocalSeoMetadata {
  title?: string | null;
  description?: string | null;
  keywords?: string | null;
}

export interface LocalBlogPost {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  content: string;
  thumbnail: string;
  category: string;
  tags: string[];
  featured: boolean;
  trending?: boolean;
  status: 'draft' | 'published';
  publishedAt: string;
  createdAt: string;
  updatedAt: string;
  author: {
    name: string;
    avatar?: string;
    role?: string;
  };
  seoMetadata?: LocalSeoMetadata | null;
  faqs?: { id: string; question: string; answer: string; order: number }[];
  relatedToolSlugs?: string[];
  viewCount?: number;
  readingTime: string;
}

export interface LocalContactLead {
  id: string;
  name: string;
  email: string;
  message: string;
  status: string; // new, pending, resolved
  notes?: string | null;
  createdAt: string;
}

export interface LocalUser {
  id: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface LocalMedia {
  id: string;
  filename: string;
  url: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export interface LocalApiConfig {
  id: string;
  name: string;
  provider: string; // openai, gemini, claude, custom
  apiKey: string;
  baseUrl?: string | null;
  defaultModel?: string | null;
  createdAt: string;
}

export interface LocalGlobalSetting {
  id: string;
  key: string;
  value: string;
  createdAt: string;
}

export const jsonDb = {
  getTools: () => readJSON<LocalTool[]>('dynamic_tools.json', bundledTools as unknown as LocalTool[]),
  saveTools: (tools: LocalTool[]) => writeJSON('dynamic_tools.json', tools),

  getBlogs: () => readJSON<LocalBlogPost[]>('dynamic_blogs.json', bundledBlogs as unknown as LocalBlogPost[]),
  saveBlogs: (blogs: LocalBlogPost[]) => writeJSON('dynamic_blogs.json', blogs),

  getLeads: () => readJSON<LocalContactLead[]>('dynamic_leads.json', bundledLeads as unknown as LocalContactLead[]),
  saveLeads: (leads: LocalContactLead[]) => writeJSON('dynamic_leads.json', leads),

  getUsers: () => readJSON<LocalUser[]>('dynamic_users.json', [
    { id: 'u1', email: 'user@example.com', role: 'user', status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    { id: 'u2', email: 'pro_user@example.com', role: 'premium', status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  ]),
  saveUsers: (users: LocalUser[]) => writeJSON('dynamic_users.json', users),

  getMedia: () => readJSON<LocalMedia[]>('dynamic_media.json', []),
  saveMedia: (media: LocalMedia[]) => writeJSON('dynamic_media.json', media),

  getApiConfigs: () => readJSON<LocalApiConfig[]>('dynamic_api_configs.json', [
    { id: 'default-openai', name: 'OpenAI GPT-4o', provider: 'openai', apiKey: 'sk-mock-key-value', defaultModel: 'gpt-4o', createdAt: new Date().toISOString() }
  ]),
  saveApiConfigs: (configs: LocalApiConfig[]) => writeJSON('dynamic_api_configs.json', configs),

  getSettings: () => readJSON<LocalGlobalSetting[]>('dynamic_settings.json', bundledSettings as unknown as LocalGlobalSetting[]),
  saveSettings: (settings: LocalGlobalSetting[]) => writeJSON('dynamic_settings.json', settings),

  getToolTranslations: () => readJSON<LocalToolTranslation[]>('tool_translations.json', bundledToolTranslations as unknown as LocalToolTranslation[]),
  saveToolTranslations: (translations: LocalToolTranslation[]) => writeJSON('tool_translations.json', translations)
};
