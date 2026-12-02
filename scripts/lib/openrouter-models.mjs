// OpenRouter public model catalog (unauthenticated, credit-free). The gate uses
// it as a cheap preflight so a withdrawn model surfaces as an actionable
// gate-model-unavailable failure instead of a silent HTTP 400 loop.
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export async function listedOpenRouterModels({ fetchImpl = fetch, url = OPENROUTER_MODELS_URL, timeoutMs = 15_000 } = {}) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw Object.assign(new Error(`openrouter model catalog http ${response.status}`), { code: 'OpenRouterCatalogError' });
  const body = await response.json();
  const ids = (body?.data ?? []).map((entry) => entry?.id).filter((id) => typeof id === 'string');
  if (!ids.length) throw Object.assign(new Error('openrouter model catalog returned no models'), { code: 'OpenRouterCatalogError' });
  return new Set(ids);
}
