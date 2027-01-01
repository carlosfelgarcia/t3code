import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_CONTEXT_BUDGET_TOKENS,
  MIN_CONTEXT_BUDGET_TOKENS,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ContextBudgetRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const locale = useFormattingLocale();
  const budget = useClientSettings((settings) => settings.contextBudgetTokens);
  const defaultBudget = DEFAULT_UNIFIED_SETTINGS.contextBudgetTokens;
  return (
    <SettingsRow
      {...searchableSetting("context-budget")}
      description={gt`How many tokens fill the context bar in thread details. Models with a smaller context window use that instead.`}
      resetAction={
        budget !== defaultBudget ? (
          <SettingResetButton
            ariaLabel={gt`Reset context budget to default`}
            onClick={() => void updateClientSettings({ contextBudgetTokens: defaultBudget })}
          />
        ) : null
      }
      control={
        <NumberField
          value={budget}
          min={MIN_CONTEXT_BUDGET_TOKENS}
          max={MAX_CONTEXT_BUDGET_TOKENS}
          step={50_000}
          locale={locale}
          size="sm"
          className="w-full sm:w-40"
          onValueCommitted={(next) => {
            if (next !== null && next !== budget)
              void updateClientSettings({ contextBudgetTokens: Math.round(next) });
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Decrease context budget`} />
            <NumberFieldInput
              aria-label={gt`Context budget in tokens`}
              onKeyDown={commitNumberFieldOnEnter}
            />
            <NumberFieldIncrement aria-label={gt`Increase context budget`} />
          </NumberFieldGroup>
        </NumberField>
      }
    />
  );
}
