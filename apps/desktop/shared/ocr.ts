import type { OCRImage, OCRResult } from "@tau/plugins";
export type OCRPerformance = "auto" | "eco" | "balanced" | "fast";
export interface OCRPreferences {
  provider: string;
  performance: OCRPerformance;
  quality: "standard" | "high";
}
export interface OCRBatch {
  session: string;
  job: string;
  id: string;
  provider: string;
  images: OCRImage[];
}
export interface OCRReply {
  id: string;
  results?: OCRResult[];
  error?: string;
}
