export type FeatureName =
  | "CASE_WORKFLOW"
  | "SUPPLIER_RFQ"
  | "GMAIL_INBOX_SYNC"
  | "RFQ_CLASSIFICATION";
/**
 * Kill switch to short-circuit all AI calls (OpenAI).
 * When set, RFQ classification and chat should bypass LLM and route to manual.
 */
export function isAiDisabled() {
  const override = (globalThis as any).__aiKillSwitch;
  if (typeof override === "boolean") return override;
  const raw = process.env.DISABLE_AI;
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function envFlag(name: string, defaultValue: boolean) {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return defaultValue;
}

export function isFeatureEnabled(feature: FeatureName) {
  const overrides = (globalThis as any).__featureOverrides as Partial<Record<FeatureName, boolean>> | undefined;
  const override = overrides?.[feature];
  if (typeof override === "boolean") return override;
  switch (feature) {
    case "CASE_WORKFLOW":
      return envFlag("FEATURE_CASE_WORKFLOW", false);
    case "SUPPLIER_RFQ":
      return envFlag("FEATURE_SUPPLIER_RFQ", false);
    case "GMAIL_INBOX_SYNC":
      // Default off for safety; explicitly enable per environment.
      return envFlag("FEATURE_GMAIL_INBOX_SYNC", false);
    case "RFQ_CLASSIFICATION":
      // Default off for safety; explicitly enable per environment.
      return envFlag("FEATURE_RFQ_CLASSIFICATION", false);
    default: {
      const _exhaustive: never = feature;
      return _exhaustive;
    }
  }
}
