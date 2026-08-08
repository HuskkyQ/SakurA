import type { Api, Model } from "@earendil-works/pi-ai";

/** The small session surface Sakura needs for an explicit model switch. */
export interface SakuraModelSession {
  readonly model: Model<Api> | undefined;
  setModel(model: Model<Api>): Promise<void>;
}

export interface SakuraModelOption {
  value: string;
  label: string;
  provider: string;
  id: string;
}

export function modelReference(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function formatSakuraModelOption(
  model: Pick<Model<Api>, "provider" | "id" | "name">,
  providerName = model.provider,
): string {
  return `${providerName.trim() || model.provider} / ${model.name.trim() || model.id}`;
}

export function listSakuraModelOptions(
  models: readonly Model<Api>[],
  getProviderName: (provider: string) => string = (provider) => provider,
): SakuraModelOption[] {
  const unique = new Map<string, Model<Api>>();
  for (const model of models) unique.set(modelReference(model), model);

  const options = [...unique.values()]
    .sort((left, right) => modelReference(left).localeCompare(modelReference(right)))
    .map((model) => ({
      value: modelReference(model),
      label: formatSakuraModelOption(model, getProviderName(model.provider)),
      provider: model.provider,
      id: model.id,
    }));
  const labelCounts = new Map<string, number>();
  for (const option of options) labelCounts.set(option.label, (labelCounts.get(option.label) ?? 0) + 1);
  return options.map((option) =>
    (labelCounts.get(option.label) ?? 0) > 1
      ? { ...option, label: `${option.label} [${option.value}]` }
      : option,
  );
}

/**
 * Resolve the references accepted by `/sakura-model`:
 * `provider/model`, a unique model id, or a unique display name.
 */
export function findSakuraModel(
  models: readonly Model<Api>[],
  reference: string,
): Model<Api> | undefined {
  const normalized = reference.trim();
  if (!normalized) return undefined;

  const canonical = models.filter((model) => modelReference(model) === normalized);
  if (canonical.length === 1) return canonical[0];
  if (canonical.length > 1) return undefined;

  const lower = normalized.toLocaleLowerCase();
  const matches = models.filter((model) =>
    model.id.toLocaleLowerCase() === lower || model.name.toLocaleLowerCase() === lower,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export async function selectSakuraModel(
  session: SakuraModelSession,
  models: readonly Model<Api>[],
  reference: string,
): Promise<Model<Api>> {
  const normalized = reference.trim();
  if (!normalized) throw new Error("Sakura model reference is required");

  const exact = models.filter((model) => modelReference(model) === normalized);
  const lower = normalized.toLocaleLowerCase();
  const matches = exact.length > 0
    ? exact
    : models.filter((model) =>
      model.id.toLocaleLowerCase() === lower || model.name.toLocaleLowerCase() === lower,
    );
  if (matches.length === 0) throw new Error(`Sakura model not found: ${normalized}`);
  if (matches.length > 1) throw new Error(`Sakura model reference is ambiguous: ${normalized}`);

  const selected = matches[0];
  if (!selected) throw new Error(`Sakura model not found: ${normalized}`);
  await session.setModel(selected);
  return selected;
}
