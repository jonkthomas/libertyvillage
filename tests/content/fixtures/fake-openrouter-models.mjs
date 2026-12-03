// Stand-in for scripts/lib/openrouter-models.mjs in tests: review-agent's real
// gate preflight reads this, so gate tests stay offline and deterministic.
// Control the catalog with globalThis.__lvFakeOpenRouterModels (array of ids,
// default = every configured gate model listed; null = catalog unreachable).
import { GATE_MODELS } from '../../../scripts/automation/constants.mjs';

export const OPENROUTER_MODELS_URL = 'https://openrouter.fake.invalid/api/v1/models';

export async function listedOpenRouterModels() {
  const fake = globalThis.__lvFakeOpenRouterModels;
  if (fake === null) throw new Error('fake openrouter catalog unreachable');
  return new Set(fake ?? GATE_MODELS);
}
