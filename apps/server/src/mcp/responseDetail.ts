const DETAIL_REFUSAL =
  /^Invalid parameters for tool 't3_(?:thread_read|thread_list|project_list)': Unknown arguments? (?:"[^"]+", )*"detail"(?:, "[^"]+")*\. Accepted arguments: /;

export const refusesResponseDetail = (message: string) => DETAIL_REFUSAL.test(message);
