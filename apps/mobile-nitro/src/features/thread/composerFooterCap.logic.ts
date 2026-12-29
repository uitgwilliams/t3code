export function computeComposerFooterCap(input: {
  readonly isAndroid: boolean;
  readonly screenHeight: number;
  readonly childApprovalCount: number;
}) {
  if (!input.isAndroid || input.childApprovalCount < 2) return undefined;
  // HybridKeyboardInsetView.isRiding requires more than 48 dp of clearance after pixel rounding.
  const cap = input.screenHeight - 48 - 2;
  return cap > 0 ? cap : undefined;
}
