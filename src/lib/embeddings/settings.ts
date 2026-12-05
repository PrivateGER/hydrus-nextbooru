import { DEFAULT_BASE_URL, isCustomEndpointUrl, normalizeBaseUrl } from "@/lib/openrouter/base-url";
import { prisma } from "@/lib/db";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_IMAGE_MAX_RESOLUTION,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_VIDEO_ENABLED,
  DEFAULT_EMBEDDING_VIDEO_METHOD,
  EMBEDDING_DIMENSION_OPTIONS,
  EMBEDDING_VIDEO_METHODS,
  EMBEDDING_RESOLUTION_OPTIONS,
  SETTINGS_KEYS,
  type OpenRouterSettings,
  type VideoEmbeddingMethod,
} from "@/lib/openrouter/types";
import { maskApiKey, updateSettings } from "@/lib/openrouter/settings";

const MAX_EMBEDDING_BASE_URL_LENGTH = 2048;

export interface EmbeddingSettings {
  apiKey: string | null;
  apiKeyConfigured: boolean;
  apiKeyRequired: boolean;
  maskedApiKey: string | null;
  baseUrl: string;
  model: string;
  dimensions: number;
  imageMaxResolution: number;
  videoEnabled: boolean;
  videoMethod: VideoEmbeddingMethod;
}

/**
 * Images use imageMaxResolution; videos use the fixed 480px key.
 * videoEnabled gates computation only, never retrieval of existing vectors.
 */
export interface EmbeddingConfig {
  baseUrl: string;
  model: string;
  dimensions: number;
  imageMaxResolution: number;
  videoEnabled: boolean;
  /**
   * How NEW video embeddings are built. Computation-only like videoEnabled:
   * rows of both methods share the config key and stay searchable. Optional
   * so callers that only read vectors need not supply it.
   */
  videoMethod?: VideoEmbeddingMethod;
}

export function isVideoEmbeddingMethod(value: unknown): value is VideoEmbeddingMethod {
  return typeof value === "string" && (EMBEDDING_VIDEO_METHODS as readonly string[]).includes(value);
}

export function isSupportedEmbeddingDimensions(value: number): value is typeof EMBEDDING_DIMENSION_OPTIONS[number] {
  return (EMBEDDING_DIMENSION_OPTIONS as readonly number[]).includes(value);
}

export function isSupportedEmbeddingResolution(value: number): value is typeof EMBEDDING_RESOLUTION_OPTIONS[number] {
  return (EMBEDDING_RESOLUTION_OPTIONS as readonly number[]).includes(value);
}

export function normalizeEmbeddingBaseUrl(baseUrl: string | null | undefined): string {
  const trimmed = baseUrl?.trim();
  return normalizeBaseUrl(trimmed ? trimmed : DEFAULT_BASE_URL);
}

export function isEmbeddingApiKeyRequired(baseUrl: string | null | undefined): boolean {
  return !isCustomEndpointUrl(normalizeEmbeddingBaseUrl(baseUrl));
}

export function isEmbeddingProviderConfigured(settings: Pick<EmbeddingSettings, "apiKey" | "baseUrl">): boolean {
  return Boolean(settings.apiKey) || !isEmbeddingApiKeyRequired(settings.baseUrl);
}

export function toEmbeddingConfig(
  settings: Pick<EmbeddingSettings, "baseUrl" | "model" | "dimensions" | "imageMaxResolution" | "videoEnabled">
    & Partial<Pick<EmbeddingSettings, "videoMethod">>
): EmbeddingConfig {
  return {
    baseUrl: normalizeEmbeddingBaseUrl(settings.baseUrl),
    model: settings.model,
    dimensions: settings.dimensions,
    imageMaxResolution: settings.imageMaxResolution,
    videoEnabled: settings.videoEnabled,
    videoMethod: settings.videoMethod ?? DEFAULT_EMBEDDING_VIDEO_METHOD,
  };
}

function parseIntegerSetting(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBooleanSetting(value: string | null, fallback: boolean): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

export async function getEmbeddingSettings(): Promise<EmbeddingSettings> {
  const rows = await prisma.settings.findMany({
    where: {
      key: {
        in: [
          SETTINGS_KEYS.API_KEY,
          SETTINGS_KEYS.BASE_URL,
          SETTINGS_KEYS.EMBEDDING_MODEL,
          SETTINGS_KEYS.EMBEDDING_DIMENSIONS,
          SETTINGS_KEYS.EMBEDDING_IMAGE_MAX_RESOLUTION,
          SETTINGS_KEYS.EMBEDDING_VIDEO_ENABLED,
          SETTINGS_KEYS.EMBEDDING_VIDEO_METHOD,
        ],
      },
    },
  });

  const settings = new Map(rows.map((row) => [row.key, row.value]));

  const apiKey = settings.get(SETTINGS_KEYS.API_KEY) || null;
  const baseUrl = normalizeEmbeddingBaseUrl(settings.get(SETTINGS_KEYS.BASE_URL) || DEFAULT_BASE_URL);
  const dimensions = parseIntegerSetting(settings.get(SETTINGS_KEYS.EMBEDDING_DIMENSIONS) || null, DEFAULT_EMBEDDING_DIMENSIONS);
  const imageMaxResolution = parseIntegerSetting(
    settings.get(SETTINGS_KEYS.EMBEDDING_IMAGE_MAX_RESOLUTION) || null,
    DEFAULT_EMBEDDING_IMAGE_MAX_RESOLUTION
  );

  const safeDimensions = isSupportedEmbeddingDimensions(dimensions)
    ? dimensions
    : DEFAULT_EMBEDDING_DIMENSIONS;
  const safeResolution = isSupportedEmbeddingResolution(imageMaxResolution)
    ? imageMaxResolution
    : DEFAULT_EMBEDDING_IMAGE_MAX_RESOLUTION;

  return {
    apiKey,
    apiKeyConfigured: Boolean(apiKey),
    apiKeyRequired: isEmbeddingApiKeyRequired(baseUrl),
    maskedApiKey: apiKey ? maskApiKey(apiKey) : null,
    baseUrl,
    model: settings.get(SETTINGS_KEYS.EMBEDDING_MODEL) || DEFAULT_EMBEDDING_MODEL,
    dimensions: safeDimensions,
    imageMaxResolution: safeResolution,
    videoEnabled: parseBooleanSetting(settings.get(SETTINGS_KEYS.EMBEDDING_VIDEO_ENABLED) || null, DEFAULT_EMBEDDING_VIDEO_ENABLED),
    videoMethod: parseVideoMethodSetting(settings.get(SETTINGS_KEYS.EMBEDDING_VIDEO_METHOD) ?? null),
  };
}

function parseVideoMethodSetting(value: string | null): VideoEmbeddingMethod {
  return isVideoEmbeddingMethod(value) ? value : DEFAULT_EMBEDDING_VIDEO_METHOD;
}

export async function getEmbeddingOpenRouterSettings(): Promise<OpenRouterSettings & EmbeddingConfig> {
  const settings = await getEmbeddingSettings();

  return {
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
    model: settings.model,
    targetLang: null,
    dimensions: settings.dimensions,
    imageMaxResolution: settings.imageMaxResolution,
    videoEnabled: settings.videoEnabled,
    videoMethod: settings.videoMethod,
  };
}

export async function updateEmbeddingSettings(input: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  dimensions?: number;
  imageMaxResolution?: number;
  videoEnabled?: boolean;
  videoMethod?: string;
}): Promise<void> {
  const settings: Partial<Record<string, string>> = {};

  if (input.apiKey !== undefined) {
    const apiKey = input.apiKey.trim();
    if (apiKey) {
      settings[SETTINGS_KEYS.API_KEY] = apiKey;
    }
  }

  if (input.baseUrl !== undefined) {
    const baseUrl = normalizeEmbeddingBaseUrl(input.baseUrl);
    if (baseUrl.length > MAX_EMBEDDING_BASE_URL_LENGTH) {
      throw new Error(`Embedding base URL must be ${MAX_EMBEDDING_BASE_URL_LENGTH} characters or fewer`);
    }
    settings[SETTINGS_KEYS.BASE_URL] = baseUrl;
  }

  if (input.model !== undefined) {
    const model = input.model.trim();
    if (!model) {
      throw new Error("Embedding model is required");
    }
    settings[SETTINGS_KEYS.EMBEDDING_MODEL] = model;
  }

  if (input.dimensions !== undefined) {
    if (!isSupportedEmbeddingDimensions(input.dimensions)) {
      throw new Error(`Embedding dimensions must be one of: ${EMBEDDING_DIMENSION_OPTIONS.join(", ")}`);
    }
    settings[SETTINGS_KEYS.EMBEDDING_DIMENSIONS] = String(input.dimensions);
  }

  if (input.imageMaxResolution !== undefined) {
    if (!isSupportedEmbeddingResolution(input.imageMaxResolution)) {
      throw new Error(`Image resolution must be one of: ${EMBEDDING_RESOLUTION_OPTIONS.join(", ")}`);
    }
    settings[SETTINGS_KEYS.EMBEDDING_IMAGE_MAX_RESOLUTION] = String(input.imageMaxResolution);
  }

  if (input.videoEnabled !== undefined) {
    settings[SETTINGS_KEYS.EMBEDDING_VIDEO_ENABLED] = String(input.videoEnabled);
  }

  if (input.videoMethod !== undefined) {
    if (!isVideoEmbeddingMethod(input.videoMethod)) {
      throw new Error(`Video embedding method must be one of: ${EMBEDDING_VIDEO_METHODS.join(", ")}`);
    }
    settings[SETTINGS_KEYS.EMBEDDING_VIDEO_METHOD] = input.videoMethod;
  }

  await updateSettings(settings);
}
