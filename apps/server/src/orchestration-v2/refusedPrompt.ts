export function isRefusedPromptNotice(item: {
  readonly type: string;
  readonly message?: string;
}): boolean {
  if (item.type !== "system_notice" || item.message === undefined) return false;
  const [heading, marker] = item.message.split(/\r?\n/u, 2);
  return (
    heading === "UserPromptSubmit operation blocked by hook:" &&
    marker === "[uit-held:v1] This message was not sent."
  );
}
